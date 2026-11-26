// Elicitation: exercise elicitation without a browser — a scripted "user" answers each form.
import { McpHub } from "../src/host/mcp-hub.js";

const hub = new McpHub();
const answers: Record<string, Record<string, unknown>> = {
  milk: { milk: "oat" },
  checkout: { name: "Alex", pickup: "15", confirm: true },
};
hub.onElicit = async (ask) => {
  console.log(`\n  ❓ ${ask.server} · ${ask.tool} asks [${ask.key}]: ${ask.message.replace(/\n/g, " / ")}`);
  console.log(`     schema fields: ${Object.keys((ask.requestedSchema as { properties?: object })?.properties ?? {}).join(", ")}`);
  const content = answers[ask.key ?? ""];
  console.log(`  ✍  user answers: ${JSON.stringify(content)}`);
  return content ? { action: "accept", content } : { action: "decline" };
};

try {
  await hub.connectAll("mcp-servers.json");
  for (const [tool, args] of [
    ["clear_order", {}],
    ["add_to_order", { item_id: "latte", size: "large" }], // no milk → server asks
    ["add_to_order", { item_id: "croissant" }], // nothing to ask
    ["checkout", {}], // name, pickup, confirm
  ] as const) {
    const r = await hub.callTool(tool, args);
    console.log(`\n▶ ${tool}(${JSON.stringify(args)}) → ${r.isError ? "ERROR " : ""}${r.text.split("\n")[0]}`);
    if (r.rounds) {
      r.rounds.forEach((round, i) => {
        const sent = ["args", round.sent.inputResponses && "inputResponses", round.sent.requestState && "requestState (echoed)"].filter(Boolean).join(" + ");
        console.log(`   round ${i + 1}: sent ${sent} → got ${round.received?.resultType}${round.received?.requestState ? " + requestState" : ""}` +
          (round.answered ? ` → user ${round.answered.action}` : ""));
      });
    }
  }
} finally {
  await hub.closeAll();
}
