// Quick check: does the UI resource build into one self-contained HTML document?
import { buildMenuAppHtml } from "../src/server/ui/build.js";
const html = await buildMenuAppHtml();
console.log(`html: ${(html.length / 1024).toFixed(0)} KB | inline script: ${html.includes("<script>")} | placeholder left: ${html.includes("APP_SCRIPT")} | external src=: ${/<script[^>]+src=/.test(html)}`);
