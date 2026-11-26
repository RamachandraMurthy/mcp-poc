// Turns src/ui/menu.html + src/ui/menu-app.ts into ONE self-contained HTML document.
//
// Why: an MCP App's UI resource is a single HTML string. The host drops it into a
// sandboxed iframe with a strict CSP, so it can't load our .ts file or npm packages
// from anywhere. We bundle the app script (including the ext-apps SDK) with esbuild
// and inline it.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

let cached: string | undefined;

export async function buildMenuAppHtml(): Promise<string> {
  if (cached && process.env.NODE_ENV === "production") return cached;

  const [template, bundle] = await Promise.all([
    readFile(path.join(here, "menu.html"), "utf8"),
    build({
      entryPoints: [path.join(here, "menu-app.ts")],
      bundle: true,
      write: false,
      format: "iife",
      target: "es2022",
      minify: true,
      legalComments: "none",
    }),
  ]);

  // "</script" inside the bundle would end the inline <script> early — escape it.
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  cached = template.replace("<!--APP_SCRIPT-->", () => `<script>${js}</script>`);
  return cached;
}
