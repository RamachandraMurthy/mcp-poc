// The chatbot's MCP CLIENT side.
// Reads mcp-servers.json, launches each server, collects all their tools,
// and routes a tool call to whichever server owns that tool.

import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { getToolUiResourceUri, isToolVisibilityAppOnly, isToolVisibilityModelOnly } from "@modelcontextprotocol/ext-apps/app-bridge";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

// MCP Apps: tell servers during initialize that this host can render app UIs.
// Servers can check this (getUiCapability) and fall back to text-only if it's missing.
const CLIENT_CAPABILITIES = {
  extensions: { [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] } },
};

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
}

export class McpHub {
  private clients = new Map<string, Client>();
  private tools = new Map<string, HubTool>(); // tool name -> owner

  async connectAll(configPath: string): Promise<void> {
    const config: Record<string, ServerConfig> = JSON.parse(await readFile(configPath, "utf8"));

    for (const [name, cfg] of Object.entries(config)) {
      const client = new Client({ name: "coffee-chatbot", version: "1.0.0" }, { capabilities: CLIENT_CAPABILITIES });
      await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [] }));
      this.clients.set(name, client);

      // tools/list — ask the server what it can do
      const { tools } = await client.listTools();
      for (const tool of tools) {
        if (this.tools.has(tool.name)) {
          console.warn(`⚠ tool '${tool.name}' from '${name}' clashes with '${this.tools.get(tool.name)!.server}', skipping`);
          continue;
        }
        this.tools.set(tool.name, { server: name, tool });
      }
      console.log(`🔌 connected MCP server '${name}' with tools: ${tools.map((t) => t.name).join(", ")}`);
    }
  }

  listTools(): HubTool[] {
    return [...this.tools.values()];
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

    const result = (await this.clients.get(owner.server)!.callTool({ name, arguments: args })) as CallToolResult;
    const text = (result.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => (c as { text: string }).text)
      .join("\n");
    return { text, isError: Boolean(result.isError), raw: result };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}
