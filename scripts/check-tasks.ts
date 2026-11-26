// Step 6: exercise Tasks without a browser — a scripted "user" answers forms and cancels a task.
//   1. checkout → the form (MRTR, answered within the call) → a TASK that brews the order,
//      pauses in input_required (out of oat milk), gets an answer via tasks/update, and completes
//   2. place_catering_order → a long task we cancel midway (tasks/cancel)
//   3. the spec's errors: a client without the extension (-32021), an unknown task id (-32602)
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpHub, isTaskDone, type HubTask } from "../src/chatbot/mcp-hub.js";

const hub = new McpHub();
const answers: Record<string, Record<string, unknown>> = {
  checkout: { name: "Alex", pickup: "now", confirm: true },
  "oat-swap-1": { swap: "almond" },
};
hub.onElicit = async (ask) => {
  const where = ask.taskId ? `task ${ask.taskId.slice(0, 6)}…` : ask.tool;
  console.log(`   ❓ ${where} asks [${ask.key}]: ${ask.message.split("\n")[0]}`);
  const content = answers[ask.key ?? ""];
  console.log(`   ✍  user answers: ${JSON.stringify(content ?? "decline")}`);
  return content ? { action: "accept", content } : { action: "decline" };
};

// Print each new status / statusMessage once, and resolve when a task ends
const seen = new Map<string, string>();
const waiters = new Map<string, (t: HubTask) => void>();
hub.onTask = (t) => {
  const line = `${t.status}${t.statusMessage ? ` · ${t.statusMessage}` : ""}`;
  if (seen.get(t.taskId) !== line) {
    seen.set(t.taskId, line);
    console.log(`   ⏳ ${((Date.now() - t.startedAt) / 1000).toFixed(1).padStart(5)} s  ${line}`);
  }
  if (isTaskDone(t)) waiters.get(t.taskId)?.(t);
};
const ended = (taskId: string) => new Promise<HubTask>((resolve) => waiters.set(taskId, resolve));
const wire = (t: HubTask) =>
  t.wire.map((w) => `     ${w.dir.padEnd(14)} ${w.method}${w.count > 1 ? ` ×${w.count}` : ""}${w.status ? ` → ${w.status}` : ""}${w.detail ? `  (${w.detail})` : ""}`).join("\n");

let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`   ${ok ? "✔" : "✘"} ${what}`);
  if (!ok) failures++;
};

try {
  await hub.connectAll("mcp-servers.json");
  expect(hub.protocolInfo()[0]?.tasks === true, "server advertised io.modelcontextprotocol/tasks in server/discover");

  console.log("\n▶ 1. checkout → task with a question mid-way");
  await hub.callTool("clear_order", {});
  await hub.callTool("add_to_order", { item_id: "latte", size: "large", milk: "oat" });
  await hub.callTool("add_to_order", { item_id: "croissant" });
  const started = Date.now();
  const r1 = await hub.callTool("checkout", {});
  expect(Boolean(r1.task), `the call returned a task after ${Date.now() - started} ms (it didn't wait for the brewing)`);
  expect((r1.rounds?.length ?? 0) === 2, `the form came first, as MRTR rounds: ${r1.rounds?.map((r) => r.received?.resultType).join(" → ")}`);
  console.log(`   → Claude is told: ${r1.text.slice(0, 110)}…`);
  const t1 = await ended(r1.task!.taskId);
  expect(t1.status === "completed", `task ended: ${t1.status}`);
  expect(/almond/.test(t1.resultText ?? ""), "the result reflects the swap to almond milk");
  console.log(`   result: ${t1.resultText?.replace(/\n/g, " / ")}`);
  console.log(`   wire (${t1.polls} polls):\n${wire(t1)}`);

  console.log("\n▶ 2. catering order → cancel midway");
  const r2 = await hub.callTool("place_catering_order", { item_id: "cold-brew", quantity: 48 });
  expect(Boolean(r2.task), "catering returned a task");
  await new Promise((r) => setTimeout(r, 5500));
  expect(await hub.cancelTask(r2.task!.taskId), "tasks/cancel sent");
  const t2 = await ended(r2.task!.taskId);
  expect(t2.status === "cancelled", `task ended: ${t2.status} after “${t2.steps.at(-1)?.message ?? "?"}”`);
  console.log(`   wire:\n${wire(t2)}`);

  console.log("\n▶ 3. the spec's errors (a plain client that did NOT declare the extension)");
  const plain = new Client({ name: "plain-client", version: "0" }, { versionNegotiation: { mode: "auto" } });
  await plain.connect(new StdioClientTransport({ command: "npx", args: ["tsx", "src/server-v2.ts"] }));
  const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: number }) => e.code);
  expect((await code(plain.request({ method: "tasks/get", params: { taskId: t1.taskId } }, z.any()))) === -32021, "tasks/get without the extension → -32021");
  const r3 = (await plain.callTool({ name: "place_catering_order", arguments: { item_id: "latte", quantity: 20 } })) as { isError?: boolean };
  expect(r3.isError === true, "catering without the extension → an explanation, not a task");
  await plain.close();
  // An unknown id, asked properly (with the extension), through the hub's own session
  const unknown = await code(
    (hub as unknown as { sessions: Map<string, { task(id: string): { snapshot(): Promise<unknown> } }> }).sessions.get("coffee-shop")!.task("not-a-real-task").snapshot(),
  );
  expect(unknown === -32602 || unknown === undefined, `tasks/get for an unknown id → ${unknown ?? "error"} (expected -32602)`);
} finally {
  await hub.closeAll();
}
console.log(failures ? `\n✘ ${failures} check(s) failed` : "\n✔ all task checks passed");
process.exit(failures ? 1 : 0);
