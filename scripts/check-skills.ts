// Skills without a browser: the catalog, reading files on demand, and verification.
//   1. skills/list at connect → each skill's name, description and files (size + sha256)
//   2. read a SKILL.md and a reference file (resources/read skill://…), checked against the listing
//   3. a file the skill doesn't list is refused before any request is sent
//   4. the cost: what the catalog adds to the prompt vs. every skill file loaded up front
import { createHash } from "node:crypto";
import { McpHub } from "../src/host/mcp-hub.js";

let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`   ${ok ? "✔" : "✘"} ${what}`);
  if (!ok) failures++;
};

const hub = new McpHub();
try {
  await hub.connectAll("mcp-servers.json");
  const skills = hub.listSkills();

  console.log("\n▶ 1. the catalog (skills/list)");
  for (const s of skills) {
    console.log(`   • ${s.name} — ${s.description.slice(0, 80)}…`);
    console.log(`     ${s.files.map((f) => `${f.path} (${f.size} B)`).join(", ")}`);
  }
  expect(skills.length === 3, `${skills.length} skills listed`);
  expect(hub.protocolInfo()[0]?.skills === 3, "the server advertised io.modelcontextprotocol/skills");

  console.log("\n▶ 2. reading on demand (resources/read, verified)");
  const manifest = await hub.readSkill("allergen-guide");
  expect(manifest.verified, `SKILL.md verified (${manifest.uri}, ${manifest.size} B, ${manifest.digest.slice(0, 19)}…)`);
  expect(!manifest.body.startsWith("---"), "the frontmatter is stripped from the body Claude gets");
  const ourDigest = `sha256:${createHash("sha256").update(manifest.text).digest("hex")}`;
  expect(ourDigest === manifest.digest, "our own sha256 of the text matches the listed digest");
  const ref = await hub.readSkill("allergen-guide", "references/allergens.md");
  expect(ref.verified && ref.text.includes("Café Mocha"), `references/allergens.md verified (${ref.size} B)`);

  console.log("\n▶ 3. refusals");
  const refused = await hub.readSkill("allergen-guide", "references/secret.md").then(() => "", (e: Error) => e.message);
  expect(/isn't listed/.test(refused), `an unlisted file is refused: “${refused.slice(0, 60)}…”`);
  const unknown = await hub.readSkill("latte-art").then(() => "", (e: Error) => e.message);
  expect(/No skill named/.test(unknown), "an unknown skill name is refused");

  console.log("\n▶ 4. progressive disclosure");
  const catalog = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
  const all = skills.reduce((n, s) => n + s.files.reduce((m, f) => m + f.size, 0), 0);
  console.log(`   catalog in the prompt: ${catalog.length} chars (≈${Math.round(catalog.length / 4)} tokens)`);
  console.log(`   every skill file:      ${all} bytes (≈${Math.round(all / 4)} tokens) — loaded only when needed`);
  expect(catalog.length * 3 < all, "the catalog is a small fraction of the full skills");
} finally {
  await hub.closeAll();
}
console.log(failures ? `\n✘ ${failures} check(s) failed` : "\n✔ all skill checks passed");
process.exit(failures ? 1 : 0);
