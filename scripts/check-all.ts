// Run every check in turn and summarize. (A script rather than `a && b && c` in package.json,
// so it works the same in every shell, Windows PowerShell included.)
import { spawnSync } from "node:child_process";

const steps = ["typecheck", "check:ui", "check:protocol", "check:elicitation", "check:tasks", "check:skills"];
const results: { step: string; ok: boolean; s: number }[] = [];

for (const step of steps) {
  console.log(`\n━━ npm run ${step} ━━`);
  const started = Date.now();
  const run = spawnSync("npm", ["run", "-s", step], { stdio: "inherit", shell: true });
  results.push({ step, ok: run.status === 0, s: (Date.now() - started) / 1000 });
}

console.log("\n━━ Summary ━━");
for (const r of results) console.log(`  ${r.ok ? "✔" : "✘"} ${r.step.padEnd(18)} ${r.s.toFixed(1)} s`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `\n✘ ${failed} of ${results.length} failed` : `\n✔ all ${results.length} passed`);
process.exit(failed ? 1 : 0);
