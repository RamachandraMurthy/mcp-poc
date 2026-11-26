// The chatbot's MCP CLIENT side.
// Reads mcp-servers.json, launches each server, collects all their tools,
// and routes a tool call to whichever server owns that tool.
//
// STEP 4 — now on the v2 client SDK (@modelcontextprotocol/client):
//   • versionNegotiation "auto": connect() first probes with `server/discover`.
//     A 2026-07-28 server answers → modern era (stateless, no initialize, every request
//     carries version + capabilities in _meta). A 2025 server doesn't → the client falls
//     back to the classic `initialize` handshake. One client, both kinds of server.
//   • we tap each transport and keep the first messages we sent, so the inspector can
//     show you the difference on the wire.

//
// STEP 5 — Elicitation (the host side):
//   • we declare `elicitation: { form: {} }` so servers know they may ask the user questions
//   • when a tools/call comes back `input_required`, the SDK calls our `elicitation/create`
//     handler, which hands the form to the browser (onElicit) and waits for the user
//   • the SDK then RETRIES the call with `inputResponses` + the echoed `requestState`
//   • we record every round (request → response) per tool call, so the inspector can show it

import { readFile } from "node:fs/promises";
import { Client, type CallToolResult, type ElicitRequest, type ElicitResult, type Tool } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { getToolUiResourceUri, isToolVisibilityAppOnly, isToolVisibilityModelOnly } from "@modelcontextprotocol/ext-apps/app-bridge";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

// What this host can do. On the legacy era this goes out once in `initialize`;
// on the modern era the SDK attaches it to EVERY request.
const CLIENT_CAPABILITIES = {
  extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } }, // MCP Apps
  elicitation: { form: {} }, // STEP 5: we can show the user a form (no URL mode)
};

/** STEP 5: one form a server wants the user to fill in */
export interface ElicitationAsk {
  server: string;
  tool: string;
  key: string | null; // the inputRequests key, when we can tell
  message: string;
  requestedSchema: unknown;
}

/** STEP 5: one round of a multi round-trip tools/call, as seen on the wire */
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
  rounds?: WireRound[]; // STEP 5: present when the call took more than one round (input_required)
}

/** STEP 4: what we learned about each server's protocol when we connected */
export interface ServerProtocolInfo {
  server: string;
  era: "modern" | "legacy" | "unknown";
  protocolVersion: string | null;
  serverInfo: { name: string; version: string } | null;
  opening: string[]; // the first JSON-RPC methods we sent on the session's pipe
  sampleRequest: unknown; // our first tools/list request, exactly as sent
}

const OPENING_LIMIT = 6;

export class McpHub {
  private clients = new Map<string, Client>();
  private tools = new Map<string, HubTool>(); // tool name -> owner
  private protocol = new Map<string, ServerProtocolInfo>();
  // STEP 5: the tool call currently running on each server. The SDK runs MRTR retries from the
  // transport's message callback (outside our async context), so we track this explicitly.
  // Our calls to one server run one at a time, which keeps this simple.
  private active = new Map<string, CallContext>();
  private inFlight = new Map<string, CallContext>(); // `${server}:${jsonrpc id}` → call, to match responses

  /**
   * STEP 5: how the host asks the user. The chatbot sets this to "send the form to the
   * browser and wait for the answer". Without it, every question is cancelled.
   */
  onElicit: (ask: ElicitationAsk) => Promise<ElicitResult> = async () => ({ action: "cancel" });

  async connectAll(configPath: string): Promise<void> {
    const config: Record<string, ServerConfig> = JSON.parse(await readFile(configPath, "utf8"));

    for (const [name, cfg] of Object.entries(config)) {
      const client = new Client(
        { name: "coffee-chatbot", version: "2.0.0" },
        { capabilities: CLIENT_CAPABILITIES, versionNegotiation: { mode: "auto" } },
      );

      // STEP 5: a server asked the user something. On 2026-07-28 the SDK calls this for each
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

  /** Wrap transport.send: record the opening messages, and (STEP 5) each tools/call round */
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

  /** STEP 5: watch responses to our tools/call requests, to see `input_required` rounds */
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
      onmessage?.(message);
    };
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

    // STEP 5: mark this call active, so the elicitation handler and the wire taps
    // know which tool call (and which round) they belong to.
    const call: CallContext = { server: owner.server, tool: name, rounds: [], pendingKeys: [] };
    // A generous timeout: between rounds we may be waiting on a human filling in a form.
    // (Each round is its own request on the wire, so nothing is held open on the server meanwhile.)
    this.active.set(owner.server, call);
    let result: CallToolResult;
    try {
      result = (await this.clients.get(owner.server)!.callTool({ name, arguments: args }, { timeout: 10 * 60_000 })) as CallToolResult;
    } finally {
      if (this.active.get(owner.server) === call) this.active.delete(owner.server);
    }
    const text = (result.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => (c as { text: string }).text)
      .join("\n");
    return { text, isError: Boolean(result.isError), raw: result, ...(call.rounds.length > 1 ? { rounds: call.rounds } : {}) };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}
