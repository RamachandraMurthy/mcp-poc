// The 2026-07-28 protocol: one server, two kinds of client.
//
// The coffee shop is served with serveStdio(factory). The client's FIRST message decides the
// protocol era for that connection:
//   • a modern client opens with server/discover → 2026-07-28: no handshake, no session;
//     every request carries its own version, client info and capabilities in params._meta
//   • an older client opens with initialize      → the 2025 era: handshake once, then requests
// Same tools, same results. This script connects once each way and prints what went over the wire.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

async function connect(label: string, mode: "auto" | "legacy") {
  const client = new Client({ name: `check-${mode}`, version: "1.0.0" }, { versionNegotiation: { mode } });
  const transport = new StdioClientTransport({ command: "npx", args: ["tsx", "src/server/index.ts"] });
  const sent: { method?: string; params?: unknown }[] = [];
  const send = transport.send.bind(transport);
  transport.send = (message: Parameters<typeof send>[0]) => {
    if ("method" in message) sent.push(message as { method: string; params?: unknown });
    return send(message);
  };
  await client.connect(transport);
  const { tools } = await client.listTools();
  const menu = (await client.callTool({ name: "get_menu", arguments: { category: "tea" } })) as { content: { type: string; text?: string }[] };

  console.log(`\n── ${label} (versionNegotiation: "${mode}")`);
  console.log(`   era:      ${client.getProtocolEra()}`);
  console.log(`   version:  ${client.getNegotiatedProtocolVersion()}`);
  console.log(`   opening:  ${sent.slice(0, 4).map((m) => m.method).join(" → ")}`);
  console.log(`   tools:    ${tools.map((t) => t.name).join(", ")}`);
  console.log(`   get_menu: ${menu.content.find((c) => c.type === "text")?.text?.slice(0, 70)}…`);
  const listCall = sent.find((m) => m.method === "tools/list");
  console.log(`   tools/list as sent:\n${JSON.stringify(listCall, null, 2).replace(/^/gm, "     ")}`);
  await client.close();
}

await connect("Modern client", "auto");
await connect("Older client", "legacy");
console.log("\nNote the modern tools/list carries _meta (version, client info, capabilities); the older one doesn't.");
console.log("On stdio the server/discover probe runs on a short-lived side process, so the modern session starts at tools/list.");
