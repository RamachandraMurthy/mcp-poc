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
npm run check:protocol  # connect to v1 (2025 era) and v2 (2026-07-28) and print what each negotiated
```

Open http://localhost:3000/help.html for the feature guide.

The chatbot needs a Claude API key: copy `.env.example` to `.env` and fill in `ANTHROPIC_API_KEY`.
MCP servers the chatbot connects to are listed in `mcp-servers.json` (v2) / `mcp-servers.v1.json` (v1).

## Files

| File | What it is |
|---|---|
| `src/menu.ts` | Shared menu data, pricing and order state (used by every version) |
| `src/server-v1.ts` | Step 1 — plain MCP server, text-only results (stays on SDK 1.x = the "legacy era" example) |
| `src/server-v2.ts` | Steps 2–4 — same server as an MCP App, on SDK v2 / spec 2026-07-28 |
| `src/ui/menu.html` | The MCP App's markup + styles (card grid) |
| `src/ui/menu-app.ts` | The MCP App's logic — runs in the iframe, talks to the host via `App` |
| `src/ui/build.ts` | Bundles `menu-app.ts` + SDK into one self-contained HTML document |
| `src/demo-client-v1.ts` | A tiny scripted "host" that calls the v1 tools |
| `src/chatbot/server.ts` | Our chatbot (the host): Express + Claude API + the tool loop |
| `src/chatbot/mcp-hub.ts` | The chatbot's MCP client: launches servers, lists & routes tools, reads UI resources |
| `src/chatbot/host-bridge.ts` | Browser bundle entry for `AppBridge` (the host side of MCP Apps) |
| `src/chatbot/public/index.html` | Chat page layout: chat + "Under the hood" panel |
| `src/chatbot/public/styles.css` | Styling (light/dark, responsive) |
| `src/chatbot/public/app.js` | Browser logic: chat, feature menu, Markdown, inspector, and mounting MCP Apps in iframes |
| `src/chatbot/public/help.html` (+ `.css`, `.js`) | The feature guide: protocol, MCP Apps, Elicitation, Tasks, Skills |
| `scripts/check-protocol.ts` | Connects to v1 and v2 and prints the era / opening / first request for each |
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

### Step 4 — The 2026-07-28 protocol ("MCP 2.0") and the v2 SDK
Same app, new protocol. Nothing changes in the chat; the difference is how host and server talk.

| | Before (SDK 1.x, 2025 era) | After (SDK 2.x, 2026-07-28) |
|---|---|---|
| Packages | `@modelcontextprotocol/sdk` | `@modelcontextprotocol/server` · `/client` (2.4) + `ext-apps` 2.0 |
| Opening | `initialize` → `notifications/initialized` → … | straight to `tools/list` (no handshake, no session) |
| Each request | bare `{ method, params }` | `params._meta` carries protocol version, client info, capabilities |
| Server wiring | `server.connect(new StdioServerTransport())` | `serveStdio(() => buildServer())`, which serves both eras from one factory |
| "Does the host do MCP Apps?" | once, in `oninitialized` | per request, from `ctx.mcpReq.envelope` |
| Schemas | raw `{ field: z.x() }` | `z.object({ … })` |

- The chatbot's client uses `versionNegotiation: { mode: "auto" }`. It probes with `server/discover` and falls back to
  `initialize` for old servers. The default (`"legacy"`) can't reach a 2026-only server.
- `server-v1.ts` deliberately stays on SDK 1.x as the "legacy" example; separate processes, so the two SDKs never mix.
- See it: **Under the hood → MCP servers** shows the era, the opening messages, and the first request as sent;
  `npm run check:protocol` connects to v1 and v2 side by side.
- On stdio the `server/discover` probe runs on a short-lived sibling process, so the real session starts with `tools/list`.
- ext-apps 2.x: the `ui/*` messages between host and app are unchanged; the app bundle grew (529 → 669 KB)
  because `App` now extends the v2 client's `Protocol`.

### Step 5 — Elicitation: the tool asks the user
A tool can pause and ask the **user** something; the answer goes to the server, never through Claude.

| Tool | Asks | Form |
|---|---|---|
| `add_to_order` | when a milk drink comes without a milk | one choice (whole / skim / oat / almond / none) |
| `checkout` (new) | always, it's the confirmation | name for the cup · pickup time · "place my order" yes/no |

How it flows on 2026-07-28 (a **multi round-trip request**):
1. Host → server `tools/call checkout` → server answers `resultType: "input_required"` with
   `inputRequests: { checkout: elicitation/create { message, requestedSchema } }` (+ a signed `requestState`).
2. The client SDK calls our `elicitation/create` handler → the chatbot pushes the form to the browser
   over Server-Sent Events (`/api/events`) and waits → the user answers (`POST /api/elicitation/:id`).
3. The SDK **retries the same call** with `inputResponses` (+ `requestState` echoed back) → normal result.

- Server code: `return inputRequired({ inputRequests: { key: inputRequired.elicit({...}) } })` on round 1,
  then `acceptedContent(ctx.mcpReq.inputResponses, key, zodSchema)` / `inputResponse(...)` on round 2.
- No server memory between rounds. Checkout puts the total you were shown in `requestState`, signed with
  `createRequestStateCodec` (HMAC), and verified by `new McpServer(info, { requestState: { verify } })`.
- Decline / cancel are answers too; the tool turns them into text Claude can act on ("The customer declined checkout").
- The host declares `elicitation: { form: {} }`. Without it, both tools fall back to plain text for Claude.
- Gotcha: the SDK runs the retry from the transport's message callback, so `AsyncLocalStorage` loses track
  of which call is running. The hub tracks the active call per server instead.
- See it: the **Elicitation** lesson in the chat; **Under the hood** → the call's "2 rounds" badge;
  `npm run check:elicitation` runs both flows with a scripted user.

### Feature menu + guide
- The top bar has one "lesson" per feature: **MCP Apps** (live), **Elicitation** (Step 5), **Tasks** (Step 6),
  **Skills** (Step 7). Each has a how-it-works strip and prompts to try. Deep links work: `/#tasks`.
- `/help.html` is the feature guide: what changed since launch, each feature's wire flow, SDK snippets,
  where to use it on your own data servers, and links for further reading.
