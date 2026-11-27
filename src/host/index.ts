// The CHATBOT — our own MCP host.
//   Browser  ⇄  this Express server  ⇄  Claude API
//                       ⇅
//                 MCP servers (via McpHub)
//
// The key job here is the "tool loop": Claude asks for a tool, we run it on
// the MCP server, hand the result back to Claude, repeat until Claude answers.
// Everything a host has to decide for each feature lives in this file:
//
// MCP APPS — if a tool declares a ui:// resource, the browser also gets the full tool result
//   and renders the server's UI in a sandboxed iframe (see public/app.js).
// ELICITATION — a server's question is pushed to the browser; the user's answer goes back to the
//   server. Claude never sees the form, only the tool's final result.
// TASKS — a tool call may come back as a TASK. Claude's turn doesn't wait: Claude is told a task
//   started, the browser gets live updates, and the outcome reaches Claude as a <task_update>
//   with the customer's next message.
// SKILLS — Claude's system prompt lists only each skill's name and description. Two host tools,
//   load_skill and read_skill_file, fetch a skill's files from its server when Claude decides it
//   needs them ("progressive disclosure").

import express from "express";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { build } from "esbuild";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { randomUUID } from "node:crypto";
import type { Response } from "express";
import { McpHub, isTaskDone, type ElicitationAsk, type HubTask, type SkillFileRead, type WireRound } from "./mcp-hub.js";
import type { ElicitResult } from "@modelcontextprotocol/client";

const PORT = Number(process.env.PORT ?? 3000);
// Haiku: fast and low-cost, plenty for a barista chatbot with a handful of tools
const MODEL = "claude-haiku-5-5";
const MAX_TOOL_ROUNDS = 10; // safety valve so a confused loop can't run forever
const CONFIG = process.argv[2] ?? "mcp-servers.json"; // another config file can be passed on the command line
const here = path.dirname(fileURLToPath(import.meta.url));

const BASE_PROMPT = `You are the friendly barista assistant for "MCP Beans" coffee shop.
Help customers browse the menu and place orders using the tools you have.
Always use the tools for menu items, prices and the order — never invent items or prices.
Keep replies short and warm, and speak only to the customer: don't narrate your own reasoning
or tool choices (no "Size not specified, so…"). Your replies are rendered as Markdown: use a table when listing
menu items or an order, and bold for totals. Don't show internal item ids to the customer.
Some tools show the customer an interactive view. When a tool result says its content is
already displayed, don't repeat it — just add a short, helpful line.
A customer message may start with <app_context> blocks: the current state reported by an
interactive app they are using (for example, items they added to the order by clicking).
Treat it as up-to-date fact; the customer didn't type it, so don't quote it back verbatim.
Some tools ask the customer directly with a form (for example which milk they want, or the
checkout confirmation). Don't ask those questions yourself first: call the tool, and the tool
result tells you what the customer chose — or that they declined, which you should respect.
Some tools start a background task instead of answering right away (checkout, catering orders):
the tool result says so. The customer watches it live in a progress card, which also has a Cancel
button. Don't call tools to check on a task and don't say it's done until you're told. When a task
ends, a <task_update> block arrives at the start of a later customer message with the outcome:
mention it briefly and warmly. You can't cancel a task yourself; point the customer to the Cancel button.`;

// ── 1. Connect to MCP servers ──────────────────────────────────────
const hub = new McpHub();

// ── Elicitation — forms go to the browser, answers come back ──────
// A server's question is pushed to the browser over Server-Sent Events (/api/events).
// The user's answer arrives at POST /api/elicitation/:id and resolves the waiting promise;
// the MCP SDK then retries the tool call with it. Claude never sees the form or the answer —
// only the tool's final result.
const ELICITATION_TIMEOUT_MS = 5 * 60_000;
const eventClients = new Set<Response>();
const pendingAsks = new Map<string, { resolve: (r: ElicitResult) => void; timer: NodeJS.Timeout; ask: ElicitationAsk }>();

function broadcast(event: Record<string, unknown>): void {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of eventClients) res.write(line);
}

function settleAsk(id: string, result: ElicitResult, reason: "answered" | "timeout" | "reset"): boolean {
  const pending = pendingAsks.get(id);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingAsks.delete(id);
  pending.resolve(result);
  broadcast({ type: "elicitation_closed", id, action: result.action, reason });
  return true;
}

hub.onElicit = (ask) =>
  new Promise<ElicitResult>((resolve) => {
    if (eventClients.size === 0) return resolve({ action: "cancel" }); // nobody to ask
    const id = randomUUID();
    const timer = setTimeout(() => settleAsk(id, { action: "cancel" }, "timeout"), ELICITATION_TIMEOUT_MS);
    pendingAsks.set(id, { resolve, timer, ask });
    broadcast({ type: "elicitation", id, ...ask, expiresInMs: ELICITATION_TIMEOUT_MS });
  });

// ── Tasks — live updates to the browser, outcomes to Claude ───────
// Every change to a task the hub follows goes to the browser. When one ends, we queue its outcome
// for Claude: the HOST decides how a background result reaches the model (here: with the next message).
const taskUpdatesForClaude = new Map<string, HubTask>(); // ended, not yet told to Claude
const reported = new Set<string>();

function taskOutcomeText(t: HubTask): string {
  const body =
    t.status === "completed" ? (t.resultText ?? "(no text)")
    : t.status === "cancelled" ? `The customer cancelled this task. Last progress: “${t.statusMessage ?? "?"}”.`
    : `The task failed: ${t.error ?? "unknown error"}.`;
  return `<task_update tool="${t.tool}" taskId="${t.taskId}" status="${t.status}">\n${body}\n</task_update>`;
}

hub.onTask = (task) => {
  broadcast({ type: "task", task });
  if (isTaskDone(task) && !reported.has(task.taskId)) {
    reported.add(task.taskId);
    taskUpdatesForClaude.set(task.taskId, task);
    broadcast({ type: "task_queued_for_claude", taskIds: [...taskUpdatesForClaude.keys()] });
  }
};

await hub.connectAll(path.resolve(CONFIG));

// ── 2. Turn MCP tool definitions into Claude tool definitions ──────
// They line up almost 1:1 — MCP's inputSchema is already JSON Schema.
// Tools with visibility ["app"] exist only for UIs to call, so Claude never sees them.
const claudeTools: Anthropic.Beta.BetaTool[] = hub
  .listTools()
  .filter(({ tool }) => !hub.isAppOnly(tool.name))
  .map(({ tool }) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
  }));

// ── Skills — the catalog goes in the prompt, the files stay on the server ──
// How a host exposes skills to its model is the host's choice. Here: names + descriptions in the
// system prompt, and two host tools (not MCP tools) that read a skill's files when Claude wants them.
const skills = hub.listSkills();
const SKILL_TOOLS = new Set(["load_skill", "read_skill_file"]);
if (skills.length) {
  const names = skills.map((s) => s.name);
  claudeTools.push(
    {
      name: "load_skill",
      description:
        "Load a skill: a playbook the coffee shop publishes for a specific kind of request. Returns its SKILL.md. " +
        "Call this before handling a request that matches a skill's description in <available_skills>, then follow it.",
      input_schema: { type: "object", properties: { name: { type: "string", enum: names } }, required: ["name"] },
    },
    {
      name: "read_skill_file",
      description: "Read a supporting file of a skill you loaded, when its SKILL.md tells you to (for example references/allergens.md).",
      input_schema: {
        type: "object",
        properties: { name: { type: "string", enum: names }, path: { type: "string", description: "Path inside the skill, e.g. references/allergens.md" } },
        required: ["name", "path"],
      },
    },
  );
}
const skillCatalog = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
const SYSTEM_PROMPT = skills.length
  ? `${BASE_PROMPT}

The shop's MCP server publishes skills: playbooks for particular kinds of request. Only their names
and descriptions are listed here. When a request matches a skill, call load_skill first and follow
what it says; read its extra files with read_skill_file when it tells you to. Don't mention skills,
playbooks or tools to the customer.
<available_skills>
${skillCatalog}
</available_skills>`
  : BASE_PROMPT;

/** Run one of our two skill tools: a resources/read on the server that owns the skill */
async function runSkillTool(name: string, input: Record<string, unknown>): Promise<{ text: string; isError: boolean; skill?: SkillFileRead }> {
  try {
    const file = await hub.readSkill(String(input.name ?? ""), name === "load_skill" ? "SKILL.md" : String(input.path ?? ""));
    const others = file.files.filter((f) => f !== "SKILL.md");
    const text =
      name === "load_skill"
        ? `Skill "${file.skill}" (from ${file.server}).${others.length ? ` Its other files, for read_skill_file: ${others.join(", ")}.` : ""}\n\n${file.body}`
        : file.text;
    return { text, isError: false, skill: file };
  } catch (err) {
    return { text: (err as Error).message, isError: true };
  }
}

// ── MCP Apps host bridge for the browser (bundled once at startup) ─
const hostBridgeJs = (
  await build({
    entryPoints: [path.join(here, "host-bridge.ts")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    minify: true,
    legalComments: "none",
  })
).outputFiles[0].text;

// ── 3. Conversation state (one user, in memory — fine for a demo) ───
// We keep Claude's full responses here (including thinking blocks) and
// send them back unchanged each turn, as the API expects.
let history: Anthropic.Beta.BetaMessageParam[] = [];

// Credentials: the SDK looks for them itself, in this order: ANTHROPIC_API_KEY,
// ANTHROPIC_AUTH_TOKEN, then the login saved by `ant auth login`. The login is
// the recommended way: no long-lived key sits on disk next to the code.
function credentialSource(): string | null {
  if (process.env.ANTHROPIC_API_KEY) return "API key from environment";
  if (process.env.ANTHROPIC_AUTH_TOKEN) return "auth token from environment";
  if (process.env.ANTHROPIC_FEDERATION_RULE_ID) return "workload identity federation";
  const configDir =
    process.env.ANTHROPIC_CONFIG_DIR ??
    (process.platform === "win32"
      ? path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "Anthropic")
      : path.join(os.homedir(), ".config", "anthropic"));
  const credsDir = path.join(configDir, "credentials");
  const loggedIn = fs.existsSync(credsDir) && fs.readdirSync(credsDir).some((f) => f.endsWith(".json"));
  return loggedIn ? "ant auth login" : null;
}
const credentials = credentialSource();
const hasApiKey = credentials !== null; // field name kept for the browser UI: "has credentials"
const anthropic = hasApiKey ? new Anthropic() : null;
const LOGIN_HINT = "Run `ant auth login` in a terminal, then restart.";

// What we report back to the browser so you can SEE what happened
type TraceEvent =
  | {
      type: "tool_call";
      server: string;
      name: string;
      input: unknown;
      result: string; // the text Claude saw
      isError: boolean;
      ms: number;
      ui?: { resourceUri: string }; // MCP Apps: render this UI with the result
      mcpResult?: CallToolResult; // MCP Apps: the full result the UI receives (incl. structuredContent)
      rounds?: WireRound[]; // Elicitation: multi round-trip — each request/response, and what the user answered
      task?: HubTask; // Tasks: the call became a background task
      skill?: SkillFileRead; // Skills: a host skill tool read this file from the server
    }
  | { type: "assistant_text"; text: string };

// Per-turn numbers for the "under the hood" panel
interface TurnStats {
  claudeCalls: number; // how many round trips to the Claude API this turn took
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

// MCP Apps: context an app shared via ui/update-model-context. The browser holds the
// latest one per app and sends it along with the next user message.
interface AppContext {
  source: string; // e.g. "coffee-shop · get_menu"
  text: string;
}

/** Tasks: a task outcome that rode along with this turn's user message */
interface TaskUpdateSent {
  taskId: string;
  tool: string;
  status: string;
  text: string;
}

async function runTurn(userText: string, appContext: AppContext[] = []): Promise<{ events: TraceEvent[]; stats: TurnStats; taskUpdates: TaskUpdateSent[] }> {
  if (!anthropic) throw new Error(`Not signed in to Anthropic. ${LOGIN_HINT}`);
  // Tasks: tasks that ended since the last message — Claude hears about them now
  const ended = [...taskUpdatesForClaude.values()];
  taskUpdatesForClaude.clear();
  const taskUpdates = ended.map((t) => ({ taskId: t.taskId, tool: t.tool, status: t.status, text: taskOutcomeText(t) }));
  const preface = [
    ...taskUpdates.map((u) => ({ type: "text" as const, text: u.text })),
    ...appContext.map((c) => ({ type: "text" as const, text: `<app_context source="${c.source}">\n${c.text}\n</app_context>` })),
  ];
  history.push({ role: "user", content: preface.length ? [...preface, { type: "text" as const, text: userText }] : userText });
  if (ended.length) broadcast({ type: "task_queued_for_claude", taskIds: [] });

  const trace: TraceEvent[] = [];
  const stats: TurnStats = { claudeCalls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
  const started = Date.now();
  const done = () => ({ events: trace, stats: { ...stats, ms: Date.now() - started }, taskUpdates });

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      tools: claudeTools,
      messages: history,
      output_config: { effort: "low" }, // simple chat → low effort keeps it fast
      // Haiku has no server-side fallback: a declined request is handled below
      // (stop_reason "refusal").
    });

    stats.claudeCalls++;
    stats.inputTokens += response.usage.input_tokens;
    stats.outputTokens += response.usage.output_tokens;

    // Append Claude's turn exactly as returned
    history.push({ role: "assistant", content: response.content });

    for (const block of response.content) {
      if (block.type === "text" && block.text.trim()) trace.push({ type: "assistant_text", text: block.text });
    }

    if (response.stop_reason === "refusal") {
      trace.push({ type: "assistant_text", text: "Sorry, I can't help with that one." });
      return done();
    }
    if (response.stop_reason !== "tool_use") return done(); // Claude is done

    // Claude asked for one or more tools → run each on its MCP server
    const toolResults: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      const started = Date.now();
      const input = (block.input ?? {}) as Record<string, unknown>;

      // Skills: our own tools — they read a skill file from the server that publishes it
      if (SKILL_TOOLS.has(block.name)) {
        const out = await runSkillTool(block.name, input);
        trace.push({
          type: "tool_call",
          server: out.skill?.server ?? "host",
          name: block.name,
          input,
          result: out.text,
          isError: out.isError,
          ms: Date.now() - started,
          ...(out.skill ? { skill: out.skill } : {}),
        });
        toolResults.push({ type: "tool_result", tool_use_id: block.id, content: out.text, is_error: out.isError });
        continue;
      }

      let outcome;
      try {
        outcome = await hub.callTool(block.name, input);
      } catch (err) {
        outcome = { text: `Tool failed: ${(err as Error).message}`, isError: true, raw: null };
      }
      const resourceUri = hub.uiResourceUriFor(block.name);
      trace.push({
        type: "tool_call",
        server: hub.serverFor(block.name) ?? "?",
        name: block.name,
        input,
        result: outcome.text,
        isError: outcome.isError,
        ms: Date.now() - started,
        ...(resourceUri && outcome.raw ? { ui: { resourceUri }, mcpResult: outcome.raw } : {}),
        ...("rounds" in outcome && outcome.rounds ? { rounds: outcome.rounds } : {}),
        ...("task" in outcome && outcome.task ? { task: outcome.task } : {}),
      });
      toolResults.push({ type: "tool_result", tool_use_id: block.id, content: outcome.text, is_error: outcome.isError });
    }
    // All results go back in ONE user message
    history.push({ role: "user", content: toolResults });
  }

  trace.push({ type: "assistant_text", text: "(Stopped: too many tool rounds.)" });
  return done();
}

// ── 4. HTTP endpoints for the browser ──────────────────────────────
const app = express();
app.use(express.json());
app.use(express.static(path.join(here, "public")));
// Browser builds of the Markdown renderer + HTML sanitizer, served locally (no CDN)
app.use("/vendor/marked", express.static(path.resolve("node_modules/marked/lib")));
app.use("/vendor/dompurify", express.static(path.resolve("node_modules/dompurify/dist")));
app.get("/vendor/app-bridge.js", (_req, res) => res.type("text/javascript").send(hostBridgeJs));

app.get("/api/status", (_req, res) => {
  res.json({
    model: MODEL,
    hasApiKey,
    config: CONFIG,
    servers: hub.protocolInfo(), // Protocol: protocol era + opening messages per server
    tools: hub.listTools().map(({ server, tool }) => ({
      server,
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ui: hub.uiResourceUriFor(tool.name) ?? null,
      appOnly: hub.isAppOnly(tool.name),
    })),
    // Skills: the catalog, and what it costs in the prompt vs. loading everything up front
    // (≈ 4 characters per token — a rough guide, not a tokenizer)
    skills: {
      list: skills,
      promptTokens: Math.round(skillCatalog.length / 4),
      allFilesTokens: Math.round(skills.reduce((n, s) => n + s.files.reduce((m, f) => m + f.size, 0), 0) / 4),
    },
  });
});

// MCP Apps: the browser asks for a tool's UI resource; we read it from the MCP server.
app.get("/api/ui-resource", async (req, res) => {
  const server = String(req.query.server ?? "");
  const uri = String(req.query.uri ?? "");
  if (!uri.startsWith("ui://")) return res.status(400).json({ error: "Not a ui:// resource" });
  try {
    res.json(await hub.readUiResource(server, uri));
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

app.post("/api/chat", async (req, res) => {
  const text = String(req.body?.message ?? "").trim();
  if (!text) return res.status(400).json({ error: "Empty message" });
  const appContext: AppContext[] = Array.isArray(req.body?.appContext)
    ? req.body.appContext
        .filter((c: unknown): c is AppContext => typeof (c as AppContext)?.text === "string")
        .map((c: AppContext) => ({ source: String(c.source ?? "app").slice(0, 100), text: c.text.slice(0, 4000) }))
    : [];
  try {
    res.json(await runTurn(text, appContext));
  } catch (err) {
    // Roll back the dangling user message so the history stays valid
    if (history.at(-1)?.role === "user") history.pop();
    const message =
      err instanceof Anthropic.AuthenticationError
        ? credentials === "ant auth login"
          ? `Your Anthropic login has expired or was revoked. ${LOGIN_HINT}`
          : "Your Anthropic credentials were rejected. Check the key, or remove it and use `ant auth login`."
        : err instanceof Anthropic.RateLimitError
          ? "Rate limited — wait a moment and try again."
          : err instanceof Anthropic.APIError
            ? `Claude API error ${err.status}: ${err.message}`
            : (err as Error).message;
    console.error("chat error:", err);
    res.status(500).json({ error: message });
  }
});

// MCP Apps: an app (inside its iframe) asked to call a tool — ui → AppBridge.oncalltool → here.
// The host is the gatekeeper: an app may only call tools on the server that provided it,
// and never tools marked model-only. Claude is NOT involved in these calls.
app.post("/api/app-tool-call", async (req, res) => {
  const server = String(req.body?.server ?? "");
  const name = String(req.body?.name ?? "");
  const args = (req.body?.arguments ?? {}) as Record<string, unknown>;
  const started = Date.now();
  if (hub.serverFor(name) !== server) {
    return res.json({ result: { isError: true, content: [{ type: "text", text: `Tool '${name}' is not available to this app.` }] }, ms: 0 });
  }
  if (hub.isModelOnly(name)) {
    return res.json({ result: { isError: true, content: [{ type: "text", text: `Tool '${name}' is model-only.` }] }, ms: 0 });
  }
  try {
    const outcome = await hub.callTool(name, args);
    res.json({
      result: outcome.raw ?? { content: [{ type: "text", text: outcome.text }], isError: outcome.isError },
      ms: Date.now() - started,
      rounds: outcome.rounds ?? null,
    });
  } catch (err) {
    res.json({ result: { isError: true, content: [{ type: "text", text: `Tool failed: ${(err as Error).message}` }] }, ms: Date.now() - started });
  }
});

// Elicitation: the browser listens here for forms the servers want the user to fill in
app.get("/api/events", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(": connected\n\n");
  eventClients.add(res);
  // A page that (re)connects should see the tasks we follow, and questions still waiting for an answer
  for (const task of hub.listTasks()) res.write(`data: ${JSON.stringify({ type: "task", task })}\n\n`);
  for (const [id, { ask }] of pendingAsks) res.write(`data: ${JSON.stringify({ type: "elicitation", id, ...ask })}\n\n`);
  const keepAlive = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(keepAlive);
    eventClients.delete(res);
  });
});

// Elicitation: the user's answer to a form — accept (with content), decline, or cancel
app.post("/api/elicitation/:id", (req, res) => {
  const action = String(req.body?.action ?? "");
  if (!["accept", "decline", "cancel"].includes(action)) return res.status(400).json({ error: "action must be accept, decline or cancel" });
  const content = action === "accept" && req.body?.content && typeof req.body.content === "object" ? req.body.content : undefined;
  if (action === "accept" && !content) return res.status(400).json({ error: "accept needs content" });
  const ok = settleAsk(String(req.params.id), { action, ...(content ? { content } : {}) } as ElicitResult, "answered");
  res.status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "This question is no longer waiting for an answer." });
});

// Tasks: the customer pressed Cancel on a task card → tasks/cancel. The outcome arrives via onTask.
app.post("/api/tasks/:id/cancel", async (req, res) => {
  try {
    const ok = await hub.cancelTask(String(req.params.id));
    res.status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "That task isn't running any more." });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

app.post("/api/reset", async (_req, res) => {
  for (const id of [...pendingAsks.keys()]) settleAsk(id, { action: "cancel" }, "reset");
  await hub.resetTasks(); // Tasks: a new chat stops the old chat's tasks
  taskUpdatesForClaude.clear();
  history = [];
  await hub.callTool("clear_order", {}).catch(() => {});
  res.json({ ok: true });
});

// Listen on this machine only. The chatbot spends YOUR Anthropic login, so other
// computers on the network must not be able to reach it.
app
  .listen(PORT, "127.0.0.1", () => {
    console.log(`☕ Chatbot running at http://localhost:${PORT}`);
    if (!credentials) console.log(`⚠ Not signed in to Anthropic. ${LOGIN_HINT}`);
    else console.log(`🔑 Anthropic credentials: ${credentials}`);
    if (credentials === "API key from environment")
      console.log("  Tip: a key in .env is readable by any tool or package on this machine. `ant auth login` avoids that.");
  })
  .on("error", (err: NodeJS.ErrnoException) => {
    // Fail loudly instead of silently leaving an old process answering requests
    console.error(err.code === "EADDRINUSE" ? `✖ Port ${PORT} is already in use — stop the other chatbot first.` : err);
    process.exit(1);
  });

process.on("SIGINT", async () => {
  await hub.closeAll();
  process.exit(0);
});
