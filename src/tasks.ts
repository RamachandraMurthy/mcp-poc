// STEP 6 — Tasks (server side): a small, reusable runtime for the MCP Tasks extension
// (io.modelcontextprotocol/tasks, 2026-07-28 generation).
//
// The extension isn't in the core server SDK. The SDK gives us the pieces (a tool may return
// any `resultType`, and custom methods via setRequestHandler); this file adds the rest:
//
//   • startTask(work)  → the tool returns { resultType: "task", taskId, status, … } at once,
//                         while `work` keeps running in the background
//   • tasks/get        → the task's current state; `result` once completed
//   • tasks/update     → answers to questions the task asked (input_required)
//   • tasks/cancel     → asks the work to stop (cooperative, via an AbortSignal)
//
// Inside `work` you get: progress(message), ask(key, question) and sleep(ms).
// Tasks live in memory, in this process. A real server would keep them in a shared store
// (Redis, a database) so any instance behind a load balancer can answer tasks/get.

import { randomBytes } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";
const TERMINAL: TaskStatus[] = ["completed", "failed", "cancelled"];

/** A form question (elicitation) asked from inside a running task */
export interface TaskQuestion {
  message: string;
  requestedSchema: Record<string, unknown>;
}

/** The user's answer, exactly as the host sent it in tasks/update */
export interface TaskAnswer {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

/** What the background work can do */
export interface TaskWork {
  readonly taskId: string;
  readonly signal: AbortSignal; // aborted when the client calls tasks/cancel
  /** Set the human-readable statusMessage the host shows */
  progress(message: string): void;
  /** Pause in input_required until the host answers with tasks/update. Keys must be unique per task. */
  ask(key: string, question: TaskQuestion): Promise<TaskAnswer>;
  /** Wait, but wake up (and throw) if the task is cancelled */
  sleep(ms: number): Promise<void>;
}

interface TaskRecord {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  result?: CallToolResult;
  error?: { code: number; message: string };
  inputRequests: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  waiting: Map<string, (answer: TaskAnswer) => void>;
  usedKeys: Set<string>;
  abort: AbortController;
}

const isTerminal = (s: TaskStatus) => TERMINAL.includes(s);
const now = () => new Date().toISOString();
const log = (taskId: string, text: string) => console.error(`⏳ task ${taskId.slice(0, 6)}… ${text}`);

/** Did the host declare the tasks extension on THIS request? (2026-07-28: capabilities ride on every request) */
export function clientSupportsTasks(ctx: ServerContext): boolean {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const caps = envelope[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return caps?.extensions?.[TASKS_EXTENSION] != null;
}

class CancelledError extends Error {
  constructor() {
    super("Task cancelled");
  }
}

export class TaskStore {
  private tasks = new Map<string, TaskRecord>();
  private expired = new Set<string>(); // so tasks/get can say "expired" rather than "not found"

  constructor(private readonly options: { ttlMs: number; pollIntervalMs: number }) {}

  /** The server-capability fragment to advertise in server/discover */
  static readonly capability = { extensions: { [TASKS_EXTENSION]: {} } };

  /**
   * Start background work and return the tool's task result. The record is stored BEFORE we
   * return, so the host's first tasks/get always finds it (the spec requires that).
   */
  start(firstMessage: string, work: (t: TaskWork) => Promise<CallToolResult>): CallToolResult {
    this.sweep();
    const stamp = now();
    const record: TaskRecord = {
      taskId: randomBytes(16).toString("base64url"), // 128 random bits: the id doubles as a bearer token
      status: "working",
      statusMessage: firstMessage,
      createdAt: stamp,
      lastUpdatedAt: stamp,
      ttlMs: this.options.ttlMs,
      pollIntervalMs: this.options.pollIntervalMs,
      inputRequests: {},
      waiting: new Map(),
      usedKeys: new Set(),
      abort: new AbortController(),
    };
    this.tasks.set(record.taskId, record);
    log(record.taskId, `created · ${firstMessage}`);

    const set = (patch: Partial<TaskRecord>) => {
      if (isTerminal(record.status)) return; // a cancelled task stays cancelled
      Object.assign(record, patch, { lastUpdatedAt: now() });
    };
    const throwIfCancelled = () => {
      if (record.abort.signal.aborted) throw new CancelledError();
    };

    const api: TaskWork = {
      taskId: record.taskId,
      signal: record.abort.signal,
      progress: (message) => {
        throwIfCancelled();
        set({ statusMessage: message });
        log(record.taskId, message);
      },
      ask: (key, question) => {
        throwIfCancelled();
        if (record.usedKeys.has(key)) throw new Error(`Input key '${key}' was already used in this task`);
        record.usedKeys.add(key);
        record.inputRequests[key] = { method: "elicitation/create", params: { mode: "form", ...question } };
        set({ status: "input_required" });
        log(record.taskId, `input_required · ${key}`);
        return new Promise<TaskAnswer>((resolve, reject) => {
          record.waiting.set(key, resolve);
          record.abort.signal.addEventListener("abort", () => reject(new CancelledError()), { once: true });
        });
      },
      sleep: (ms) =>
        new Promise<void>((resolve, reject) => {
          if (record.abort.signal.aborted) return reject(new CancelledError());
          const timer = setTimeout(resolve, ms);
          record.abort.signal.addEventListener("abort", () => (clearTimeout(timer), reject(new CancelledError())), { once: true });
        }),
    };

    // Run the work in the background (from the next tick, so this call returns first);
    // its outcome becomes the task's terminal state
    const run = () => new Promise<void>((r) => setTimeout(r, 0)).then(() => work(api));
    void run().then(
      (result) => {
        set({ status: "completed", result, inputRequests: {} });
        log(record.taskId, result.isError ? "completed (tool error)" : "completed");
      },
      (err: unknown) => {
        if (err instanceof CancelledError || record.status === "cancelled") return;
        // "failed" is for JSON-RPC-level errors only. An ordinary failure of the tool is
        // still a *completed* task whose result has isError: true (same as a normal tools/call).
        if (err instanceof ProtocolError) set({ status: "failed", error: { code: err.code, message: err.message }, statusMessage: err.message });
        else set({ status: "completed", result: { isError: true, content: [{ type: "text", text: `Task failed: ${(err as Error).message}` }] } });
        log(record.taskId, `ended with error · ${(err as Error).message}`);
      },
    );

    const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = record;
    // A CreateTaskResult. The SDK passes a handler's own resultType through for tools/call.
    return { resultType: "task", taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } as unknown as CallToolResult;
  }

  /** Register tasks/get, tasks/update and tasks/cancel on a server */
  attach(server: McpServer): void {
    const TaskIdParams = z.object({ taskId: z.string() }).passthrough();

    server.server.setRequestHandler("tasks/get", { params: TaskIdParams }, async (params, ctx) => {
      this.requireCapability(ctx);
      return this.detailed(this.find(params.taskId)) as never;
    });

    server.server.setRequestHandler("tasks/update", { params: TaskIdParams }, async (params, ctx) => {
      this.requireCapability(ctx);
      const record = this.find(params.taskId);
      // Gotcha: the SDK lifts `inputResponses` out of params (it's the MRTR field), so read it from ctx
      const responses = (ctx.mcpReq.inputResponses ?? (params as { inputResponses?: Record<string, unknown> }).inputResponses ?? {}) as Record<string, TaskAnswer>;
      for (const [key, answer] of Object.entries(responses)) {
        const resolve = record.waiting.get(key);
        if (!resolve) continue; // not outstanding (already answered, or never asked): ignore
        record.waiting.delete(key);
        delete record.inputRequests[key];
        log(record.taskId, `answer for ${key}: ${answer?.action}`);
        resolve(answer);
      }
      if (record.status === "input_required" && record.waiting.size === 0) {
        Object.assign(record, { status: "working", lastUpdatedAt: now() });
      }
      return {} as never;
    });

    server.server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async (params, ctx) => {
      this.requireCapability(ctx);
      const record = this.find(params.taskId);
      if (!isTerminal(record.status)) {
        record.abort.abort();
        Object.assign(record, { status: "cancelled", statusMessage: "Cancelled at the customer's request", inputRequests: {}, lastUpdatedAt: now() });
        record.waiting.clear();
        log(record.taskId, "cancelled");
      }
      return {} as never;
    });
  }

  /** A task's state in the shape tasks/get returns (fields depend on the status) */
  private detailed(r: TaskRecord): Record<string, unknown> {
    const base = {
      taskId: r.taskId,
      status: r.status,
      ...(r.statusMessage ? { statusMessage: r.statusMessage } : {}),
      createdAt: r.createdAt,
      lastUpdatedAt: r.lastUpdatedAt,
      ttlMs: r.ttlMs,
      pollIntervalMs: r.pollIntervalMs,
    };
    switch (r.status) {
      case "input_required":
        return { ...base, inputRequests: r.inputRequests }; // every outstanding question, on every poll
      case "completed":
        return { ...base, result: { resultType: "complete", ...r.result } }; // the original tools/call result
      case "failed":
        return { ...base, error: r.error };
      default:
        return base;
    }
  }

  private find(taskId: string): TaskRecord {
    this.sweep();
    const record = this.tasks.get(taskId);
    if (record) return record;
    const why = this.expired.has(taskId) ? "Task has expired" : "Task not found";
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Failed to retrieve task: ${why}`);
  }

  /** Every task method requires the client to have declared the extension on that request */
  private requireCapability(ctx: ServerContext): void {
    if (clientSupportsTasks(ctx)) return;
    throw new MissingRequiredClientCapabilityError(
      { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
      "This request needs the io.modelcontextprotocol/tasks extension",
    );
  }

  /** Forget tasks whose time-to-live has run out (ttlMs counts from createdAt) */
  private sweep(): void {
    const t = Date.now();
    for (const [id, r] of this.tasks) {
      if (t - Date.parse(r.createdAt) > r.ttlMs) {
        r.abort.abort();
        this.tasks.delete(id);
        this.expired.add(id);
      }
    }
  }
}
