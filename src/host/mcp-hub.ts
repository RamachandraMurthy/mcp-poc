// The chatbot's MCP CLIENT side.
// Reads mcp-servers.json, launches each server, collects all their tools,
// and routes a tool call to whichever server owns that tool.
//
// Protocol (2026-07-28), with the client SDK (@modelcontextprotocol/client):
//   • versionNegotiation "auto": connect() first probes with `server/discover`.
//     A 2026-07-28 server answers → modern era (stateless, no initialize, every request
//     carries version + capabilities in _meta). A 2025 server doesn't → the client falls
//     back to the classic `initialize` handshake. One client, both kinds of server.
//   • we tap each transport and keep the first messages we sent, so the inspector can
//     show you the difference on the wire.

//
// Elicitation (the host side):
//   • we declare `elicitation: { form: {} }` so servers know they may ask the user questions
//   • when a tools/call comes back `input_required`, the SDK calls our `elicitation/create`
//     handler, which hands the form to the browser (onElicit) and waits for the user
//   • the SDK then RETRIES the call with `inputResponses` + the echoed `requestState`
//   • we record every round (request → response) per tool call, so the inspector can show it
//
// Tasks (the host side), with @modelcontextprotocol/ext-tasks:
//   • if a server advertises io.modelcontextprotocol/tasks, its tool calls go through a task
//     SESSION from ext-tasks. The session adds the extension to each request's capabilities and
//     accepts either answer: a normal result, or `resultType: "task"`.
//   • the core client SDK rejects resultType "task" (it only knows complete / input_required),
//     so the session needs a raw path to the server: `rawDispatch` writes JSON-RPC straight onto
//     the stdio transport, and we pick the responses off before the SDK sees them
//   • a task call returns at once. A background driver polls tasks/get, routes questions
//     (input_required) to onElicit and answers with tasks/update, and reports every change via onTask.
//
// Skills (the host side), with SkillsClient from @modelcontextprotocol/client/ext/skills:
//   • at connect, skills/list gives each skill's name, description and file list (sizes + sha256 digests)
//   • readSkill() fetches one file (resources/read skill://…) only when Claude asks for it, and the
//     SkillsClient checks it against the listing: listed, right size, right digest, same frontmatter

import { readFile } from "node:fs/promises";
import { Client, type CallToolResult, type ElicitRequest, type ElicitResult, type Tool } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  createTaskSessionFromClient,
  resultFromTaskOutcome,
  DispatchError,
  type ApplicationInputRequest,
  type JsonRpcResponse,
  type ResolvedInputExchangeContext,
  type TaskEnabledSession,
  type TaskState,
  type TaskView,
  type ToolExecution,
} from "@modelcontextprotocol/ext-tasks/client";
import { SkillsClient, SkillVerificationError, type Skill } from "@modelcontextprotocol/client/ext/skills";
import { getToolUiResourceUri, isToolVisibilityAppOnly, isToolVisibilityModelOnly } from "@modelcontextprotocol/ext-apps/app-bridge";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

// What this host can do. On the legacy era this goes out once in `initialize`;
// on the modern era the SDK attaches it to EVERY request.
const CLIENT_CAPABILITIES = {
  extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } }, // MCP Apps
  elicitation: { form: {} }, // Elicitation: we can show the user a form (no URL mode)
};
const CLIENT_INFO = { name: "coffee-chatbot", version: "2.1.0" };
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const RAW_TIMEOUT_MS = 60_000;

/** Elicitation: one form a server wants the user to fill in */
export interface ElicitationAsk {
  server: string;
  tool: string;
  key: string | null; // the inputRequests key, when we can tell
  message: string;
  requestedSchema: unknown;
  taskId?: string; // Tasks: asked by a running task (input_required → tasks/update), not by a tool call
}

/** Tasks: one line of a task's wire log, for the inspector. Repeated polls collapse into one line. */
export interface TaskWireEntry {
  dir: "host → server" | "server → host" | "you → host";
  method: string; // tools/call, tasks/get, tasks/update, tasks/cancel, or the answer's action
  status?: string; // the task status (or resultType) the response carried
  detail?: string; // statusMessage, the question key, or the answer
  count: number; // how many identical polls this line stands for
}

/** Tasks: everything the host knows about one task — sent to the browser on every change */
export interface HubTask {
  taskId: string;
  server: string;
  tool: string;
  input: unknown;
  status: TaskState;
  statusMessage?: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  startedAt: number;
  endedAt?: number;
  steps: { message: string; at: number }[]; // each distinct statusMessage, in order
  wire: TaskWireEntry[];
  polls: number;
  resultText?: string; // completed: the result's text (what Claude will be told)
  result?: CallToolResult; // completed: the full tools/call result
  error?: string; // failed
}

/** Skills: one skill as the host lists it (from skills/list) */
export interface HubSkill {
  server: string;
  name: string;
  description: string;
  uri: string; // its SKILL.md
  files: { path: string; uri: string; size: number; digest: string }[]; // path is relative to the skill's folder
}

/** Skills: one file read on demand, after verification */
export interface SkillFileRead {
  server: string;
  skill: string;
  path: string;
  uri: string;
  size: number;
  digest: string;
  verified: boolean;
  text: string; // the whole file as sent
  body: string; // for SKILL.md: the markdown after the frontmatter; otherwise the same as text
  files: string[]; // every file of this skill (so the model knows what else it can read)
}

const TERMINAL: TaskState[] = ["completed", "failed", "cancelled"];
export const isTaskDone = (t: HubTask) => t.endedAt != null;

/** Elicitation: one round of a multi round-trip tools/call, as seen on the wire */
export interface WireRound {
  sent: { id: unknown; arguments: unknown; inputResponses?: unknown; requestState?: string };
  received?: { resultType: string; inputRequests?: unknown; requestState?: string; isError?: boolean };
  answered?: { key: string | null; action: ElicitResult["action"]; content?: unknown }; // what the user answered
}

interface CallContext {
  server: string;
  tool: string;
  rounds: WireRound[];
  pendingKeys: string[]; // inputRequests keys from the latest input_required, in order
}

const shorten = (s: unknown) => (typeof s === "string" && s.length > 48 ? `${s.slice(0, 24)}…${s.slice(-12)}` : (s as string | undefined));

export interface UiResource {
  html: string;
  csp?: { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[]; baseUriDomains?: string[] };
  prefersBorder?: boolean;
}

interface ServerConfig {
  command: string;
  args?: string[];
}

export interface HubTool {
  server: string; // which MCP server owns it
  tool: Tool; // the tool definition exactly as the server described it
}

export interface ToolCallOutcome {
  text: string; // text content joined together (what Claude will see)
  isError: boolean;
  raw: CallToolResult | null; // full MCP result (incl. structuredContent) — what an MCP App receives
  rounds?: WireRound[]; // Elicitation: present when the call took more than one round (input_required)
  task?: HubTask; // Tasks: the call became a task — `text` is then written by the host, not the server
}

const textOfResult = (result: CallToolResult) =>
  (result.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => (c as { text: string }).text)
    .join("\n");

/** Results that came through the raw path still carry the wire-only resultType */
function liftResult(result: unknown): CallToolResult {
  const { resultType: _wireOnly, ...rest } = result as CallToolResult & { resultType?: string };
  return rest as CallToolResult;
}

/** Protocol: what we learned about each server's protocol when we connected */
export interface ServerProtocolInfo {
  server: string;
  era: "modern" | "legacy" | "unknown";
  protocolVersion: string | null;
  serverInfo: { name: string; version: string } | null;
  opening: string[]; // the first JSON-RPC methods we sent on the session's pipe
  sampleRequest: unknown; // our first tools/list request, exactly as sent
  tasks?: boolean; // Tasks: the server supports the tasks extension (its calls go through a task session)
  skills?: number; // Skills: how many skills skills/list returned
}

const OPENING_LIMIT = 6;

export class McpHub {
  private clients = new Map<string, Client>();
  private tools = new Map<string, HubTool>(); // tool name -> owner
  private protocol = new Map<string, ServerProtocolInfo>();
  // Elicitation: the tool call currently running on each server. The SDK runs MRTR retries from the
  // transport's message callback (outside our async context), so we track this explicitly.
  // Our calls to one server run one at a time, which keeps this simple.
  private active = new Map<string, CallContext>();
  private inFlight = new Map<string, CallContext>(); // `${server}:${jsonrpc id}` → call, to match responses
  // Tasks: task sessions (one per tasks-capable server), raw requests in flight, and the tasks we follow
  private sessions = new Map<string, TaskEnabledSession<CallContext | undefined>>();
  private rawPending = new Map<string, { request: { method: string; params?: Record<string, unknown> }; resolve: (r: JsonRpcResponse) => void }>();
  private rawSeq = 0;
  private tasks = new Map<string, HubTask>();
  private executions = new Map<string, ToolExecution<unknown, CallContext | undefined>>();
  // Skills: one SkillsClient per server, and every skill we know by name
  private skillClients = new Map<string, SkillsClient>();
  private skills = new Map<string, { entry: Skill; skill: HubSkill }>();

  /**
   * Elicitation: how the host asks the user. The chatbot sets this to "send the form to the
   * browser and wait for the answer". Without it, every question is cancelled.
   */
  onElicit: (ask: ElicitationAsk) => Promise<ElicitResult> = async () => ({ action: "cancel" });

  /** Tasks: called whenever a task we follow changes (status, statusMessage, wire log, outcome) */
  onTask: (task: HubTask) => void = () => {};

  async connectAll(configPath: string): Promise<void> {
    const config: Record<string, ServerConfig> = JSON.parse(await readFile(configPath, "utf8"));

    for (const [name, cfg] of Object.entries(config)) {
      const client = new Client(CLIENT_INFO, { capabilities: CLIENT_CAPABILITIES, versionNegotiation: { mode: "auto" } });

      // Elicitation: a server asked the user something. On 2026-07-28 the SDK calls this for each
      // elicitation inside an `input_required` result, then retries the original call itself.
      client.setRequestHandler("elicitation/create", async (request: ElicitRequest) => {
        const call = this.active.get(name);
        const params = request.params as { message: string; requestedSchema?: unknown; mode?: string };
        if (params.mode === "url") return { action: "decline" }; // we only declared form mode
        const key = call?.pendingKeys.shift() ?? null;
        const result = await this.onElicit({
          server: name,
          tool: call?.tool ?? "?",
          key,
          message: params.message,
          requestedSchema: params.requestedSchema,
        });
        const last = call?.rounds.at(-1);
        if (last) last.answered = { key, action: result.action, content: result.content };
        return result;
      });

      const transport = new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [] });
      const info: ServerProtocolInfo = { server: name, era: "unknown", protocolVersion: null, serverInfo: null, opening: [], sampleRequest: null };
      this.tapOutgoing(transport, info, name);

      await client.connect(transport);
      this.tapIncoming(transport, name);
      this.clients.set(name, client);

      // tools/list — ask the server what it can do
      const { tools } = await client.listTools();

      info.era = client.getProtocolEra() ?? "unknown";
      info.protocolVersion = client.getNegotiatedProtocolVersion() ?? null;
      const sv = client.getServerVersion();
      info.serverInfo = sv ? { name: sv.name, version: sv.version } : null;
      this.protocol.set(name, info);

      // Tasks: the server advertised the tasks extension in server/discover → use a task session
      const ext = (client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined)?.extensions;
      if (info.era === "modern" && ext?.[TASKS_EXTENSION] != null) {
        this.sessions.set(name, this.openTaskSession(name, client, transport, info.protocolVersion!));
        info.tasks = true;
      }

      // Skills: if the server publishes skills, fetch the catalog now. Only this small listing is
      // kept; skill files are read later, one at a time, when the model asks for them.
      const skillsClient = new SkillsClient(client);
      if (skillsClient.supported) {
        const { skills } = await skillsClient.list();
        this.skillClients.set(name, skillsClient);
        for (const entry of skills) this.addSkill(name, entry);
        info.skills = skills.length;
      }

      for (const tool of tools) {
        if (this.tools.has(tool.name)) {
          console.warn(`⚠ tool '${tool.name}' from '${name}' clashes with '${this.tools.get(tool.name)!.server}', skipping`);
          continue;
        }
        this.tools.set(tool.name, { server: name, tool });
      }
      console.log(
        `🔌 connected MCP server '${name}' · era: ${info.era} (${info.protocolVersion ?? "?"}) · opened with: ${info.opening.join(" → ")}\n` +
          `   tools: ${tools.map((t) => t.name).join(", ")}`,
      );
    }
  }

  /** Wrap transport.send: record the opening messages, and  each tools/call round */
  private tapOutgoing(transport: StdioClientTransport, info: ServerProtocolInfo, server: string): void {
    const send = transport.send.bind(transport);
    transport.send = (message: Parameters<typeof send>[0]) => {
      const m = message as { method?: string; id?: unknown; params?: Record<string, unknown> };
      if (m.method && info.opening.length < OPENING_LIMIT) info.opening.push(m.method);
      if (m.method === "tools/list" && !info.sampleRequest) info.sampleRequest = message;

      const call = this.active.get(server);
      if (m.method === "tools/call" && call && m.id != null) {
        const p = m.params ?? {};
        call.rounds.push({
          sent: {
            id: m.id,
            arguments: p.arguments,
            ...(p.inputResponses ? { inputResponses: p.inputResponses } : {}),
            ...(typeof p.requestState === "string" ? { requestState: shorten(p.requestState) } : {}),
          },
        });
        this.inFlight.set(`${server}:${String(m.id)}`, call);
      }
      return send(message);
    };
  }

  /** Elicitation: watch responses to our tools/call requests, to see `input_required` rounds */
  private tapIncoming(transport: StdioClientTransport, server: string): void {
    const onmessage = transport.onmessage;
    transport.onmessage = (message: Parameters<NonNullable<typeof onmessage>>[0]) => {
      const m = message as { id?: unknown; result?: Record<string, unknown>; error?: unknown };
      const key = `${server}:${String(m.id)}`;
      const call = m.id != null ? this.inFlight.get(key) : undefined;
      if (call && (m.result || m.error)) {
        this.inFlight.delete(key);
        const round = call.rounds.find((r) => r.sent.id === m.id);
        const r = m.result ?? {};
        const resultType = m.error ? "error" : String(r.resultType ?? "complete");
        if (round) {
          round.received = {
            resultType,
            ...(r.inputRequests ? { inputRequests: r.inputRequests } : {}),
            ...(typeof r.requestState === "string" ? { requestState: shorten(r.requestState) } : {}),
            ...(r.isError ? { isError: true } : {}),
          };
        }
        if (resultType === "input_required") call.pendingKeys = Object.keys((r.inputRequests as object) ?? {});
      }
      // Tasks: a response to one of OUR raw requests — hand it to the task session, not the SDK
      const raw = m.id != null ? this.rawPending.get(key) : undefined;
      if (raw && (m.result || m.error)) {
        this.rawPending.delete(key);
        const response: JsonRpcResponse = m.error
          ? { kind: "error", error: m.error as Extract<JsonRpcResponse, { kind: "error" }>["error"] }
          : { kind: "result", result: m.result as Extract<JsonRpcResponse, { kind: "result" }>["result"] };
        this.recordTaskWire(server, raw.request, response);
        raw.resolve(response);
        return;
      }
      onmessage?.(message);
    };
  }

  // ── Tasks: Tasks ────────────────────────────────────────────────

  /**
   * A task session from ext-tasks, wired to this server. `rawDispatch` is the "host-owned request
   * coordinator" the package asks for: it frames nothing itself (the session already added the
   * protocol version, client info and capabilities + tasks extension to _meta), it just gives the
   * request an id, writes it to the pipe, and resolves when the matching response comes back.
   */
  private openTaskSession(server: string, client: Client, transport: StdioClientTransport, protocolVersion: string) {
    const rawDispatch = (request: unknown, options?: { signal?: AbortSignal; context?: { requestTimeoutMs?: number } }) =>
      new Promise<JsonRpcResponse>((resolve, reject) => {
        const id = `host-${++this.rawSeq}`;
        const key = `${server}:${id}`;
        const req = request as { method: string; params?: Record<string, unknown> };
        const fail = (err: Error) => {
          if (!this.rawPending.delete(key)) return;
          clearTimeout(timer);
          reject(err);
        };
        const timer = setTimeout(() => fail(new DispatchError(`${req.method} timed out`, true)), options?.context?.requestTimeoutMs ?? RAW_TIMEOUT_MS);
        options?.signal?.addEventListener("abort", () => fail(new DispatchError(`${req.method} aborted`, false)), { once: true });
        this.rawPending.set(key, { request: req, resolve: (r) => (clearTimeout(timer), resolve(r)) });
        transport.send({ jsonrpc: "2.0", id, ...req } as Parameters<typeof transport.send>[0]).catch((err: Error) => fail(new DispatchError(err.message, true)));
      });

    return createTaskSessionFromClient<CallContext | undefined>(client, {
      endpointId: `coffee-chatbot/${server}`,
      rawDispatch: rawDispatch as never,
      v2RequestFraming: { protocolVersion, clientInfo: CLIENT_INFO, clientCapabilities: CLIENT_CAPABILITIES },
      // Every question a server asks through the session lands here: either MRTR input on a
      // tools/call ("request-retry", as in Elicitation) or a running task's input_required ("task-update").
      onInputRequest: (async (request: ApplicationInputRequest, ctx: ResolvedInputExchangeContext<CallContext | undefined>) => {
        if (request.kind !== "elicitation") throw new Error(`This host can't answer ${request.kind} requests`);
        const params = request.params as { message?: string; requestedSchema?: unknown; mode?: string };
        if (params.mode === "url") return { action: "decline" }; // we only declared form mode
        const task = ctx.taskId ? this.tasks.get(ctx.taskId) : undefined;
        const call = ctx.applicationContext;
        const askKey = ctx.inputId ?? call?.pendingKeys.shift() ?? null;
        const result = await this.onElicit({
          server,
          tool: task?.tool ?? call?.tool ?? "?",
          key: askKey,
          message: params.message ?? "",
          requestedSchema: params.requestedSchema,
          ...(task ? { taskId: task.taskId } : {}),
        });
        if (task) {
          task.wire.push({ dir: "you → host", method: result.action, detail: result.content ? JSON.stringify(result.content) : undefined, count: 1 });
          this.onTask(task);
        } else {
          const last = call?.rounds.at(-1);
          if (last) last.answered = { key: askKey, action: result.action, content: result.content };
        }
        return result;
      }) as never,
      onError: (err) => console.error(`⚠ task session (${server}):`, err.message),
    });
  }

  /** Keep a compact wire log per task: what we sent, what came back */
  private recordTaskWire(server: string, request: { method: string; params?: Record<string, unknown> }, response: JsonRpcResponse): void {
    const result = response.kind === "result" ? (response.result as Record<string, unknown>) : undefined;
    const error = response.kind === "error" ? response.error : undefined;

    // The tools/call that created a task: start following it
    if (request.method === "tools/call" && result?.resultType === "task") {
      const taskId = String(result.taskId);
      const task: HubTask = {
        taskId,
        server,
        tool: String(request.params?.name ?? "?"),
        input: request.params?.arguments ?? {},
        status: result.status as TaskState,
        statusMessage: result.statusMessage as string | undefined,
        ttlMs: (result.ttlMs as number | null) ?? null,
        pollIntervalMs: result.pollIntervalMs as number | undefined,
        startedAt: Date.now(),
        steps: result.statusMessage ? [{ message: String(result.statusMessage), at: Date.now() }] : [],
        wire: [
          { dir: "host → server", method: "tools/call", detail: String(request.params?.name ?? ""), count: 1 },
          { dir: "server → host", method: "result", status: "task", detail: `taskId ${taskId.slice(0, 8)}… · ${result.status}`, count: 1 },
        ],
        polls: 0,
      };
      this.tasks.set(taskId, task);
      return;
    }

    const taskId = request.params?.taskId;
    const task = typeof taskId === "string" ? this.tasks.get(taskId) : undefined;
    if (!task || !request.method.startsWith("tasks/")) return;

    const status = error ? `error ${error.code}` : request.method === "tasks/get" ? String(result?.status) : "ok";
    const detail =
      error?.message ??
      (result?.status === "input_required"
        ? `asks ${Object.keys((result.inputRequests as object) ?? {}).map((k) => `“${k}”`).join(", ")}`
        : request.method === "tasks/update"
          ? Object.keys((request.params?.inputResponses as object) ?? {}).join(", ")
          : (result?.statusMessage as string | undefined));
    if (request.method === "tasks/get") task.polls++;

    const last = task.wire.at(-1);
    if (request.method === "tasks/get" && last?.method === "tasks/get" && last.status === status && last.detail === detail) {
      last.count++; // same answer as the previous poll: collapse
    } else {
      task.wire.push({ dir: "host → server", method: request.method, status, detail, count: 1 });
    }
    this.onTask(task);
  }

  /** What the task session told us: status changes, then the outcome */
  private applyView(task: HubTask, view: TaskView): void {
    // A terminal status is applied by drive(), together with the result, so "done" always comes with its outcome
    if (!TERMINAL.includes(view.status)) task.status = view.status;
    task.ttlMs = view.retentionMs;
    task.pollIntervalMs = view.suggestedPollIntervalMs;
    if (view.statusMessage && view.statusMessage !== task.statusMessage) {
      task.statusMessage = view.statusMessage;
      task.steps.push({ message: view.statusMessage, at: Date.now() });
    }
    this.onTask(task);
  }

  /** Follow a task in the background until it ends. The session polls; we just listen. */
  private drive(task: HubTask, execution: ToolExecution<unknown, CallContext | undefined>): void {
    this.executions.set(task.taskId, execution);
    void execution
      .settle({ onEvent: (ev) => (ev.type === "task" ? this.applyView(task, ev.task) : undefined) })
      .then(({ outcome }) => {
        task.status = outcome.status;
        if (outcome.status === "completed") {
          task.result = liftResult(outcome.result);
          task.resultText = textOfResult(task.result);
        }
        if (outcome.status === "failed") task.error = outcome.error.message;
      })
      .catch((err: Error) => {
        // Lost track of it (server gone, task expired…) — show that rather than "working" forever
        task.status = "failed";
        task.error = err.message;
      })
      .finally(() => {
        task.endedAt = Date.now();
        this.executions.delete(task.taskId);
        this.onTask(task);
      });
  }

  /** What Claude is told when a call becomes a task — there's no server text for this, the host writes it */
  private describeTaskForModel(task: HubTask): string {
    return (
      `This started a background task (id ${task.taskId}). Current status: ${task.status}` +
      `${task.statusMessage ? ` — “${task.statusMessage}”` : ""}. ` +
      `The customer can watch its progress live in the chat, and cancel it there. ` +
      `Don't call tools to check on it: you'll get a <task_update> with the outcome when it ends.`
    );
  }

  /** Tasks: ask the server to stop a task (tasks/cancel). Cooperative: the outcome arrives via onTask. */
  async cancelTask(taskId: string): Promise<boolean> {
    const execution = this.executions.get(taskId);
    const task = this.tasks.get(taskId);
    if (!execution || !task) return false;
    await execution.cancel();
    return true;
  }

  // ── Skills ───────────────────────────────────────────────────────

  private addSkill(server: string, entry: Skill): void {
    const name = String(entry.frontmatter.name);
    if (this.skills.has(name)) {
      console.warn(`⚠ skill '${name}' from '${server}' clashes with one from '${this.skills.get(name)!.skill.server}', skipping`);
      return;
    }
    const root = entry.uri.slice(0, entry.uri.lastIndexOf("/") + 1); // skill://allergen-guide/
    const files = entry.resources === "dynamic" ? [] : entry.resources.map((r) => ({ path: r.uri.slice(root.length), uri: r.uri, size: r.size, digest: r.digest }));
    this.skills.set(name, { entry, skill: { server, name, description: String(entry.frontmatter.description ?? ""), uri: entry.uri, files } });
  }

  listSkills(): HubSkill[] {
    return [...this.skills.values()].map((s) => s.skill);
  }

  /**
   * Read one file of a skill (default: its SKILL.md) with resources/read, verified against the listing.
   * Throws for an unknown skill, an unlisted file, or a file whose size / digest / frontmatter don't match.
   */
  async readSkill(name: string, path = "SKILL.md"): Promise<SkillFileRead> {
    const known = this.skills.get(name);
    if (!known) throw new Error(`No skill named '${name}'. Available: ${[...this.skills.keys()].join(", ") || "none"}`);
    const { entry, skill } = known;
    const listed = skill.files.find((f) => f.path === path);
    try {
      const file = await this.skillClients.get(skill.server)!.read(entry, path);
      const text = file.text ?? new TextDecoder().decode(file.bytes);
      return {
        server: skill.server,
        skill: name,
        path,
        uri: file.uri,
        size: file.bytes.length,
        digest: listed?.digest ?? "",
        verified: file.verified,
        text,
        body: file.body ?? text,
        files: skill.files.map((f) => f.path),
      };
    } catch (err) {
      if (err instanceof SkillVerificationError) {
        const why = { unlisted: "isn't listed in the skill", size: "has the wrong size", digest: "doesn't match its sha256 digest", frontmatter: "has different frontmatter" }[err.reason];
        throw new Error(`Refused ${path} of skill '${name}': the file ${why}. Files: ${skill.files.map((f) => f.path).join(", ")}`);
      }
      throw err;
    }
  }

  listTasks(): HubTask[] {
    return [...this.tasks.values()];
  }

  /** New chat: stop everything that's still running and forget the rest */
  async resetTasks(): Promise<void> {
    await Promise.all([...this.executions.keys()].map((id) => this.cancelTask(id).catch(() => false)));
    this.tasks.clear();
  }

  listTools(): HubTool[] {
    return [...this.tools.values()];
  }

  protocolInfo(): ServerProtocolInfo[] {
    return [...this.protocol.values()];
  }

  serverFor(toolName: string): string | undefined {
    return this.tools.get(toolName)?.server;
  }

  /** MCP Apps: the ui:// resource a tool wants rendered with its result, if any */
  uiResourceUriFor(toolName: string): string | undefined {
    const owner = this.tools.get(toolName);
    return owner ? getToolUiResourceUri(owner.tool) : undefined;
  }

  /** MCP Apps: tools marked visibility ["app"] are for the UI only — never shown to the model */
  isAppOnly(toolName: string): boolean {
    const owner = this.tools.get(toolName);
    return owner ? isToolVisibilityAppOnly(owner.tool) : false;
  }

  /** MCP Apps: tools marked visibility ["model"] are for the model only — apps may not call them */
  isModelOnly(toolName: string): boolean {
    const owner = this.tools.get(toolName);
    return owner ? isToolVisibilityModelOnly(owner.tool) : false;
  }

  /** MCP Apps: fetch a ui:// resource (resources/read) from the server that owns it */
  async readUiResource(server: string, uri: string): Promise<UiResource> {
    const client = this.clients.get(server);
    if (!client) throw new Error(`Unknown server '${server}'`);
    const { contents } = await client.readResource({ uri });
    const item = contents.find((c) => c.uri === uri) ?? contents[0];
    if (!item || !("text" in item)) throw new Error(`Resource ${uri} has no HTML text`);
    const ui = (item._meta as { ui?: Omit<UiResource, "html"> } | undefined)?.ui;
    return { html: item.text, csp: ui?.csp, prefersBorder: ui?.prefersBorder };
  }

  // tools/call — run a tool on the server that owns it
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
    const owner = this.tools.get(name);
    if (!owner) return { text: `Unknown tool '${name}'`, isError: true, raw: null };

    // Elicitation: mark this call active, so the elicitation handler and the wire taps
    // know which tool call (and which round) they belong to.
    const call: CallContext = { server: owner.server, tool: name, rounds: [], pendingKeys: [] };
    const rounds = () => (call.rounds.length > 1 ? { rounds: call.rounds } : {});
    this.active.set(owner.server, call);
    let result: CallToolResult;
    try {
      const session = this.sessions.get(owner.server);
      if (session) {
        // Tasks: through the task session. It handles MRTR rounds itself (our onInputRequest).
        // Each round is its own request, so the per-request timeout doesn't count time spent on a form.
        const execution = await session.callTool(name, args as never, { applicationContext: call, requestTimeoutMs: RAW_TIMEOUT_MS });
        if (execution.kind === "task") {
          const task = this.tasks.get(execution.handle.taskId)!;
          this.drive(task, execution);
          return { text: this.describeTaskForModel(task), isError: false, raw: null, task, ...rounds() };
        }
        result = liftResult(resultFromTaskOutcome(await execution.result()));
      } else {
        // A generous timeout: between rounds we may be waiting on a human filling in a form.
        // (Each round is its own request on the wire, so nothing is held open on the server meanwhile.)
        result = (await this.clients.get(owner.server)!.callTool({ name, arguments: args }, { timeout: 10 * 60_000 })) as CallToolResult;
      }
    } finally {
      if (this.active.get(owner.server) === call) this.active.delete(owner.server);
    }
    return { text: textOfResult(result), isError: Boolean(result.isError), raw: result, ...rounds() };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.close().catch(() => {})));
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}
