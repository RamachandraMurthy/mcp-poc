# MCP Beans ☕ — a hands-on tour of modern MCP

MCP launched in November 2024 with **tools, resources and prompts**. Since then it has learned to
**show UI**, **ask the user**, **run long jobs** and **teach the model**, on a new stateless protocol
(2026-07-28). This project lets you try each of those in a few minutes, and see exactly what goes over
the wire.

It's a small coffee shop:

- **an MCP server** (`src/server`) with a menu, an order, checkout and catering, built on the
  TypeScript SDK v2;
- **a chatbot that hosts it** (`src/host`): Express + the Claude API + an MCP client. Most MCP code you
  read is server code; here you also see what a **host** has to do for each feature;
- **an "Under the hood" panel** that shows every Claude call, MCP request and result as you chat.

## Quick start

Needs Node 22+ and an Anthropic API key.

```bash
npm install
cp .env.example .env      # then put your key in ANTHROPIC_API_KEY
npm start                 # → http://localhost:3000
```

Pick a lesson in the top bar, click a suggested prompt, and keep **Under the hood** open.
The feature guide is at http://localhost:3000/help.html (also the **?** button).

## The lessons

| Lesson | What happens | Try |
|---|---|---|
| **MCP Apps** | The server ships an interactive menu (HTML) that the chatbot renders in a sandboxed frame. Clicking in it calls the server directly, with no Claude call. | "What's on the menu?" → click a drink → Add to order |
| **Elicitation** | A tool pauses to ask *you* (not Claude) with a form: which milk, a name for the cup, confirm checkout. | "Add a latte to my order" |
| **Tasks** | Checkout and catering run in the background. Live progress, a question mid-way, Cancel, and Claude hears the outcome later. | "I'd like a large oat latte. Check me out please." |
| **Skills** | The server publishes playbooks. Claude sees only their names, and loads one (verified) when a request matches. | "I'm allergic to nuts and dairy. What can I have?" |
| **Protocol** (in every lesson) | No handshake, no session: every request carries its own version and capabilities. | Under the hood → MCP servers |

## How it fits together

```
Browser (public/app.js)  ⇄  host (src/host/index.ts)  ⇄  Claude API
   chat, MCP App iframes,          tool loop, SSE events,
   forms, task + skill cards       skill tools
                                        ⇅  stdio, MCP 2026-07-28
                               MCP client (src/host/mcp-hub.ts)
                                        ⇅
                               MCP server (src/server/index.ts)
                                 tools · ui:// app · tasks · skill:// files
```

Claude never talks to the MCP server. The host sits in the middle of every call, and decides how each
feature reaches the user and the model.

## Project layout

| Path | What it is |
|---|---|
| `src/server/index.ts` | The MCP server: six tools, the menu app resource, elicitation, tasks, skills |
| `src/server/menu.ts` | Menu data, prices and the in-memory order |
| `src/server/tasks.ts` | A small server-side runtime for the Tasks extension (not in the core SDK) |
| `src/server/skills/` | The skills: `allergen-guide`, `pairing-guide`, `catering-planner` (SKILL.md + references) |
| `src/server/ui/` | The MCP App: `menu.html` + `menu-app.ts`, bundled into one HTML document by `build.ts` |
| `src/host/index.ts` | The chatbot: Express, the Claude tool loop, forms, task updates, skill tools |
| `src/host/mcp-hub.ts` | The host's MCP client: connects servers, routes calls, task sessions, skills, wire logs |
| `src/host/host-bridge.ts` | Browser bundle entry for `AppBridge` (the host side of MCP Apps) |
| `src/host/public/` | The web UI (`app.js`, `styles.css`) and the feature guide (`help.html`) |
| `scripts/check-*.ts` | Scripted checks for each feature: no browser or API key needed |
| `mcp-servers.json` | Which MCP servers the chatbot starts |

## Scripts

| Command | What it does |
|---|---|
| `npm start` (or `npm run chat`) | Start the chatbot and the coffee shop server |
| `npm run check` | Typecheck + every check below |
| `npm run check:protocol` | Connect to the server as a modern and as an older client; print what each sent |
| `npm run check:elicitation` | Run the milk question and checkout with a scripted user |
| `npm run check:tasks` | A task with a question mid-way, a cancel, and the spec's error codes |
| `npm run check:skills` | List, read and verify skills; an unlisted file is refused |
| `npm run check:ui` | Build the MCP App and check it's one self-contained document |
| `npm run inspect` | Open the server in MCP Inspector |

## Feature notes

### The 2026-07-28 protocol
- **No handshake, no session.** Every request carries its protocol version, client info and capabilities in
  `params._meta`, so any server instance can answer any request.
- Server: `serveStdio(() => buildServer())`. The client's first message picks the era: `server/discover`
  (2026-07-28) or `initialize` (2025). One factory serves both, which `check:protocol` shows.
- "What can this host do?" is answered **per request** from `ctx.mcpReq.envelope`, not once at `initialize`.
- Host: `new Client(info, { versionNegotiation: { mode: "auto" } })`. The default (`"legacy"`) can't reach a
  2026-only server.
- Packages: `@modelcontextprotocol/server` and `/client` 2.4, `ext-apps` 2.0, `ext-tasks` 0.2.

### MCP Apps
- **Server:** `registerAppResource` serves `ui://coffee-shop/menu.html` (`text/html;profile=mcp-app`);
  `registerAppTool` links `get_menu` to it with `_meta.ui.resourceUri`. The tool returns **two audiences**:
  `content` (short text for the model: "already displayed, don't repeat it") and `structuredContent` (data for the UI).
- **App** (`src/server/ui/`): runs in the host's iframe; must be one self-contained HTML document (strict CSP,
  no network), so it's bundled with esbuild. Uses the host's style variables to blend in.
- **Host:** reads the resource, renders it in `<iframe sandbox="allow-scripts">` with a CSP, and connects an
  `AppBridge` over `postMessage` (`ui/initialize` → `tool-input` → `tool-result` → `size-changed`).

| The app calls | The host does | Result |
|---|---|---|
| `callServerTool("add_to_order")` | forwards it to the app's own server | **0 Claude calls** |
| `updateModelContext(…)` | holds it, sends it as `<app_context>` with the next message | Claude stays up to date quietly |
| `sendMessage(…)` | posts it into the chat | starts a normal Claude turn |

- For "What's on the menu?", text-only answers took ≈ 524 output tokens; with the app ≈ 69. Claude stops being the renderer.

### Elicitation
- On 2026-07-28 it's a **multi round-trip request**: the tool returns
  `inputRequired({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`; the host asks the
  user, then **retries the same call** with `inputResponses`. Read answers with `acceptedContent(...)` / `inputResponse(...)`.
- The server keeps no memory between rounds. Checkout puts the total you saw in `requestState`, signed with
  `createRequestStateCodec` so the client can't change it.
- Decline and cancel are answers too: the tool turns them into text Claude can act on.
- The host declares `elicitation: { form: {} }`; without it, both tools fall back to plain text.
- Gotcha: the SDK runs MRTR retries from the transport callback, so `AsyncLocalStorage` loses context. The hub
  tracks the active call per server instead.

### Tasks
- Extension `io.modelcontextprotocol/tasks`. The tool returns `{ resultType: "task", taskId, status, statusMessage,
  ttlMs, pollIntervalMs }` at once; the host polls `tasks/get` (`working` ⇄ `input_required` → `completed` /
  `failed` / `cancelled`), answers questions with `tasks/update`, and can `tasks/cancel`. There is no `tasks/list`.
- **Server** (`src/server/tasks.ts`): `tasks.start(message, work)` returns the task; `work` gets `progress()`,
  `ask()`, `sleep()` and an `AbortSignal`. Errors per the spec: −32021 without the extension, −32602 for an unknown id.
  `failed` is only for JSON-RPC errors; a tool error is `completed` + `isError`.
- **Host:** `@modelcontextprotocol/ext-tasks`: `createTaskSessionFromClient(client, { rawDispatch, v2RequestFraming,
  onInputRequest })`; `callTool()` returns `kind: "immediate"` or `"task"`; `execution.settle({ onEvent })` follows it.
- **Claude** gets no text from a task, so the host writes it ("This started a background task…"). When the task ends,
  the outcome is added to the next user message as `<task_update>`.
- Gotchas:
  - the core client rejects `resultType: "task"`, hence `rawDispatch`: the hub writes those requests onto the
    stdio transport itself and takes the responses before the SDK sees them;
  - the server SDK lifts `inputResponses` out of every request's params, so `tasks/update` reads `ctx.mcpReq.inputResponses`;
  - a completed task's `result` needs its own `resultType: "complete"`;
  - ext-tasks reports "completed" just before the outcome is ready, so the hub waits for `settle()`.

### Skills
- Extension `io.modelcontextprotocol/skills`. **Server:** `const skills = await loadSkills("./skills"); skills.attach(server)`.
  Each folder with a `SKILL.md` (YAML frontmatter: `name`, `description`) is a skill; files are served as `skill://` resources.
- **Host:** `new SkillsClient(client)`: `list()` at startup (names, descriptions, files with sizes + sha256 digests),
  `read(skill, path)` on demand. Each read is checked against the listing; a mismatch throws `SkillVerificationError`.
- **How skills reach the model is the host's choice.** Here: names + descriptions in the system prompt (≈136 tokens
  for all three), and two host tools, `load_skill` and `read_skill_file`. The full files (≈1.9k tokens) are loaded only when used.
- Write descriptions as "Use when…": they're all the model has to choose by.

## Notes for running it

- State is in memory: the order, the tasks and the conversation reset with **New chat** or a restart.
- One user at a time; it's a teaching demo, not a production host.
- Logs from the MCP server go to stderr (stdout is the MCP channel), so they appear in the chatbot's console.
