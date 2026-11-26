// Step 4: connect the v2 client to BOTH servers and show what each negotiated.
//   coffee-shop-v1 — built on the old SDK 1.x → legacy era (initialize handshake)
//   coffee-shop-v2 — built on the v2 SDK     → modern era (2026-07-28, server/discover)
import { writeFile, rm } from "node:fs/promises";
import { McpHub } from "../src/chatbot/mcp-hub.js";

const configPath = "scripts/.check-protocol.servers.json";
await writeFile(
  configPath,
  JSON.stringify({
    "coffee-v1": { command: "npx", args: ["tsx", "src/server-v1.ts"] },
    "coffee-v2": { command: "npx", args: ["tsx", "src/server-v2.ts"] },
  }),
);

const hub = new McpHub();
try {
  await hub.connectAll(configPath);
  for (const p of hub.protocolInfo()) {
    console.log(`\n── ${p.server} (${p.serverInfo?.name ?? "?"} ${p.serverInfo?.version ?? ""})`);
    console.log(`   era:      ${p.era}`);
    console.log(`   version:  ${p.protocolVersion}`);
    console.log(`   opening:  ${p.opening.join(" → ")}`);
    console.log(`   tools/list as sent:\n${JSON.stringify(p.sampleRequest, null, 2).replace(/^/gm, "     ")}`);
  }
  const r = await hub.callTool("get_menu", { category: "tea" });
  console.log(`\nget_menu(tea) → ${r.text.slice(0, 80)}…`);
} finally {
  await hub.closeAll();
  await rm(configPath, { force: true });
}
