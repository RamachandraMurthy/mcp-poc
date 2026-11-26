// The CHATBOT (our own host).
//   Browser  ⇄  this Express server  ⇄  Claude API
//                       ⇅
//                 MCP servers (via McpHub)
//
// The key job here is the "tool loop": Claude asks for a tool, we run it on
// the MCP server, hand the result back to Claude, repeat until Claude answers.
//
// MCP Apps (Step 2): if a tool declares a ui:// resource, we also send the full
// tool result to the browser, which renders the server's UI in a sandboxed iframe.

import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { build } from "esbuild";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { McpHub } from "./mcp-hub.js";

const PORT = Number(process.env.PORT ?? 3000);
const MODEL = "claude-opus-5-5";
const MAX_TOOL_ROUNDS = 10; // safety valve so a confused loop can't run forever
const CONFIG = process.argv[2] ?? "mcp-servers.json"; // e.g. `npm run chat:v1` passes mcp-servers.v1.json
const here = path.dirname(fileURLToPath(import.meta.url));

const SYSTEM_PROMPT = `You are the friendly barista assistant for "MCP Beans" coffee shop.
Help customers browse the menu and place orders using the tools you have.
Always use the tools for menu items, prices and the order — never invent items or prices.
Keep replies short and warm. Your replies are rendered as Markdown: use a table when listing
menu items or an order, and bold for totals. Don't show internal item ids to the customer.
Some tools show the customer an interactive view. When a tool result says its content is
already displayed, don't repeat it — just add a short, helpful line.
A customer message may start with <app_context> blocks: the current state reported by an
interactive app they are using (for example, items they added to the order by clicking).
Treat it as up-to-date fact; the customer didn't type it, so don't quote it back verbatim.`;

// ── 1. Connect to MCP servers ──────────────────────────────────────
const hub = new McpHub();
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

// ── 3. Conversation state (one user, in memory — fine for a POC) ───
// We keep Claude's full responses here (including thinking blocks) and
// send them back unchanged each turn, as the API expects.
let history: Anthropic.Beta.BetaMessageParam[] = [];

const hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const anthropic = hasApiKey ? new Anthropic() : null;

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

async function runTurn(userText: string, appContext: AppContext[] = []): Promise<{ events: TraceEvent[]; stats: TurnStats }> {
  if (!anthropic) throw new Error("No API key. Add ANTHROPIC_API_KEY to .env and restart.");
  history.push({
    role: "user",
    content: appContext.length
      ? [
          ...appContext.map((c) => ({ type: "text" as const, text: `<app_context source="${c.source}">\n${c.text}\n</app_context>` })),
          { type: "text" as const, text: userText },
        ]
      : userText,
  });
  const trace: TraceEvent[] = [];
  const stats: TurnStats = { claudeCalls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
  const started = Date.now();
  const done = () => ({ events: trace, stats: { ...stats, ms: Date.now() - started } });

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      tools: claudeTools,
      messages: history,
      output_config: { effort: "low" }, // simple chat → low effort keeps it fast
      // If a safety classifier declines, retry on a fallback model automatically
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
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
    tools: hub.listTools().map(({ server, tool }) => ({
      server,
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ui: hub.uiResourceUriFor(tool.name) ?? null,
      appOnly: hub.isAppOnly(tool.name),
    })),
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
        ? "Invalid API key — check ANTHROPIC_API_KEY in .env."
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
    res.json({ result: outcome.raw ?? { content: [{ type: "text", text: outcome.text }], isError: outcome.isError }, ms: Date.now() - started });
  } catch (err) {
    res.json({ result: { isError: true, content: [{ type: "text", text: `Tool failed: ${(err as Error).message}` }] }, ms: Date.now() - started });
  }
});

app.post("/api/reset", async (_req, res) => {
  history = [];
  await hub.callTool("clear_order", {}).catch(() => {});
  res.json({ ok: true });
});

app
  .listen(PORT, () => {
    console.log(`☕ Chatbot running at http://localhost:${PORT}`);
    if (!hasApiKey) console.log("⚠ No ANTHROPIC_API_KEY found — add it to .env and restart.");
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
