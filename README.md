# MCP Apps POC ☕

Learning project: how MCP Apps work, using a coffee shop ordering app.
Same data and tools throughout — first text-only, then with an MCP App UI.

## Run it

```bash
npm install
npm run chat         # our chatbot (host) + coffee-shop v2 (MCP App) at http://localhost:3000
npm run chat:v1      # same chatbot, but connected to the text-only v1 server — compare!
npm run demo:v1      # scripted host: calls the v1 tools and prints results
npm run inspect:v2   # open a server in MCP Inspector (debug tool); also inspect:v1
npm run check:ui     # build the MCP App HTML and check it's self-contained
```

The chatbot needs a Claude API key: copy `.env.example` to `.env` and fill in `ANTHROPIC_API_KEY`.
MCP servers the chatbot connects to are listed in `mcp-servers.json` (v2) / `mcp-servers.v1.json` (v1).

## Files

| File | What it is |
|---|---|
| `src/menu.ts` | Shared menu data, pricing and order state (used by every version) |
| `src/server-v1.ts` | Step 1 — plain MCP server, text-only results |
| `src/server-v2.ts` | Step 2 — same server as an MCP App (diff it against v1) |
| `src/ui/menu.html` | The MCP App's markup + styles (card grid) |
| `src/ui/menu-app.ts` | The MCP App's logic — runs in the iframe, talks to the host via `App` |
| `src/ui/build.ts` | Bundles `menu-app.ts` + SDK into one self-contained HTML document |
| `src/demo-client-v1.ts` | A tiny scripted "host" that calls the v1 tools |
| `src/chatbot/server.ts` | Our chatbot (the host): Express + Claude API + the tool loop |
| `src/chatbot/mcp-hub.ts` | The chatbot's MCP client: launches servers, lists & routes tools, reads UI resources |
| `src/chatbot/host-bridge.ts` | Browser bundle entry for `AppBridge` (the host side of MCP Apps) |
| `src/chatbot/public/index.html` | Chat page layout: chat + "Under the hood" panel |
| `src/chatbot/public/styles.css` | Styling (light/dark, responsive) |
| `src/chatbot/public/app.js` | Browser logic: chat, Markdown, inspector, and mounting MCP Apps in iframes |
| `mcp-servers.json` / `mcp-servers.v1.json` | Which MCP servers the chatbot connects to |

## Notes

### Step 1 — Without MCP Apps (plain MCP)
- An MCP **server** exposes **tools** (`get_menu`, `add_to_order`, `get_order`, `clear_order`).
  Each has a name, description and an input schema (zod → JSON Schema).
- The **host** (Claude, Inspector, our demo client) launches the server over **stdio**,
  calls `tools/list` to discover them, then `tools/call` to run them.
- Every result is **text**. The model reads it and re-describes it to the user;
  the user types choices back ("large oat latte, 2 extra shots").
- Pain points this exposes: menu is a wall of text, customizing takes back-and-forth,
  the model must re-type options, and there's no live price as you change your mind.
- Gotcha: with stdio, stdout is the MCP channel — log with `console.error`, never `console.log`.

### Our own chatbot (the host)
- An MCP server isn't an app — it's a plugin. The **host** owns the chat UI, the model, and the MCP client.
- Flow per message: browser → `/api/chat` → Claude (with MCP tools converted to Claude tools)
  → Claude replies `tool_use` → chatbot runs `tools/call` on the MCP server → sends `tool_result` back
  → repeat until Claude gives a final answer.
- MCP `inputSchema` is already JSON Schema, so MCP tools map almost 1:1 onto Claude tools.
- The model never talks to the MCP server directly — the host sits in the middle of every call.

### Step 2 — With MCP Apps (the server ships its own UI)
**Server** (`server-v2.ts`) — three small changes vs v1:
- `registerAppResource` serves `ui://coffee-shop/menu.html`, MIME `text/html;profile=mcp-app`.
- `registerAppTool` adds `_meta: { ui: { resourceUri } }` to `get_menu` — that's the link tool → UI.
- `get_menu` returns **two audiences**: `content` (short text for the model: "already displayed, don't repeat")
  and `structuredContent` (full data for the UI).

**App / View** (`src/ui/`) — runs in the host's iframe:
- `new App(...)` → set `ontoolresult` / `ontoolinput` / `onhostcontextchanged` **before** `app.connect()`.
- Must be ONE self-contained HTML document (strict CSP, no network) → we bundle with esbuild and inline.
- Uses the host's style variables (`--color-text-primary`, `--font-sans`, …) so it blends into any host.

**Host** (our chatbot) — what Claude Desktop / ChatGPT do for you:
- Advertises support at initialize: `capabilities.extensions["io.modelcontextprotocol/ui"]`.
- After a tool call, checks the tool's `_meta.ui.resourceUri`; reads the resource (`resources/read`).
- Renders it in `<iframe sandbox="allow-scripts">` (opaque origin) with a CSP `<meta>` injected.
- Connects an `AppBridge` over `postMessage`; on `initialized` → sends `tool-input` then `tool-result`.
- Resizes the iframe on `size-changed`; pushes theme changes via `host-context-changed`.
- Handshake you can watch in the inspector:
  `ui/initialize` → result → `initialized` → `tool-input` → `tool-result` → `size-changed`.

**Result** ("What's on the menu?"): v1 ≈ 524 output tokens / 4.3 s and a Markdown table;
v2 ≈ 69 output tokens / 1.8 s and an interactive card grid. Claude stops being the renderer.

### Step 3 — Two-way: the app acts, and keeps Claude in the loop
The menu is now interactive: click a card → choose size / milk / shots (live price) → **Add to order**.

| App calls (`App`) | Host handles (`AppBridge`) | What happens |
|---|---|---|
| `callServerTool({ name: "add_to_order", … })` | `oncalltool` → `POST /api/app-tool-call` | Runs on **our** MCP server. **0 Claude calls.** Host only allows tools from the app's own server (and never `visibility: ["model"]` tools). |
| `updateModelContext({ content, structuredContent })` | `onupdatemodelcontext` → held per app | Not sent right away. Attached as `<app_context>` to the **next** user message; the latest update replaces the previous one. |
| `sendMessage({ role: "user", content })` | `onmessage` → posts into the chat | The Checkout button. Starts a normal Claude turn ("Sent from Get Menu"). |

- `add_to_order` / `get_order` stay **plain tools** (no UI), but now also return `structuredContent`
  so the app can read the order without parsing text.
- Proof it works: after clicking Add + Checkout, Claude confirmed "Large Caffè Latte (oat milk, +1 shot) $6.60"
  in **1 Claude call and 0 MCP calls** — it learned the order purely from the app's context.
- Bug we hit: the host's message logger declared `const send = transport.send…` inside `mountApp`,
  shadowing the chat's `send()` — so `ui/message` "succeeded" but nothing appeared. Renamed to `transportSend`.

**Version note:** `@modelcontextprotocol/ext-apps` 2.x targets the new split MCP SDK
(`@modelcontextprotocol/server` / `client`). This project uses the classic `@modelcontextprotocol/sdk` 1.x,
so it pins ext-apps **1.7.5** (the latest release for SDK 1.x).
