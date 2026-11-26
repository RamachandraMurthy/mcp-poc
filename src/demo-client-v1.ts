// A tiny scripted "host". It does what Claude/Inspector would do:
// launch the server, list its tools, and call them — then prints the raw results.
// Run: npm run demo:v1

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "demo-host", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: "npx", args: ["tsx", "src/server-v1.ts"] }));

const show = (label: string, result: any) => {
  console.log(`\n━━━ ${label} ━━━`);
  for (const c of result.content) if (c.type === "text") console.log(c.text);
};

const { tools } = await client.listTools();
console.log("Tools the server offers:", tools.map((t) => t.name).join(", "));

show("get_menu (category: hot)", await client.callTool({ name: "get_menu", arguments: { category: "hot" } }));
show("add_to_order (large oat latte, +2 shots)", await client.callTool({ name: "add_to_order", arguments: { item_id: "latte", size: "large", milk: "oat", extra_shots: 2 } }));
show("add_to_order (croissant)", await client.callTool({ name: "add_to_order", arguments: { item_id: "croissant" } }));
show("add_to_order (bad id)", await client.callTool({ name: "add_to_order", arguments: { item_id: "unicorn-frappe" } }));
show("get_order", await client.callTool({ name: "get_order", arguments: {} }));

await client.close();
