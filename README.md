# MCP Beans ☕ — a hands-on tour of modern MCP

MCP launched in November 2024 with **tools, resources and prompts**. Since then it has learned to
**show UI**, **ask the user**, **run long jobs** and **teach the model**, on a new stateless protocol
(2026-07-28). This project lets you try each of those in a few minutes, and see exactly what goes over
the wire.

It also teaches one habit before any MCP code: **there is no API key in this project, not even in
`.env`**. You sign in with `ant auth login` instead (see [Signing in without an API key](#signing-in-without-an-api-key)).

It's a small coffee shop:

- **an MCP server** (`src/server`) with a menu, an order, checkout and catering, built on the
  TypeScript SDK v2;
- **a chatbot that hosts it** (`src/host`): Express + the Claude API + an MCP client. Most MCP code you
  read is server code; here you also see what a **host** has to do for each feature;
- **an "Under the hood" panel** that shows every Claude call, MCP request and result as you chat.

## Quick start

You need:

- **Node 22+**
- **The Anthropic CLI (`ant`)**, from
  [github.com/anthropics/anthropic-cli/releases](https://github.com/anthropics/anthropic-cli/releases)
- **Your own Anthropic Console account.** Everyone signs in as themselves, and usage is charged to
  their own login. Nobody shares a key.

```bash
npm install
ant auth login            # opens your browser once; nothing is saved in this folder
npm start                 # → http://localhost:3000
```

When the chatbot starts, the console should say:

```
☕ Chatbot running at http://localhost:3000
🔑 Anthropic credentials: ant auth login
```

Pick a lesson in the top bar, click a suggested prompt, and keep **Under the hood** open.
The feature guide is at http://localhost:3000/help.html (also the **?** button).

## Signing in without an API key

**The rule: never put an Anthropic API key in `.env`, in code, or anywhere in a project folder.**

### Why not a key in `.env`?

A `.env` file feels private, but it isn't:

- **It's plain text that anything running as you can read.** That includes every npm package's
  install script and every AI coding tool you open in the folder.
- **It travels.** One wrong `git add`, a zipped folder sent to a colleague, or a screen share, and the
  key goes with it. `.gitignore` only protects against the first of those.
- **It lasts.** An API key works until someone deletes it in the Console, so a leaked key stays
  useful to whoever has it.

### What `ant auth login` does instead

1. It opens your browser and you sign in to the Anthropic Console (OAuth). No secret is typed or pasted.
2. It saves a login **in your user profile, outside every project**:

   | OS | Where |
   |---|---|
   | Windows | `%APPDATA%\Anthropic\credentials\default.json` |
   | macOS / Linux | `~/.config/anthropic/credentials/default.json` |

   The file holds a short-lived **access token** (it expires within hours) and a **refresh token**.
3. The app's code doesn't mention credentials at all:

   ```ts
   const anthropic = new Anthropic();   // src/host/index.ts
   ```

   The SDK finds the login by itself. When the access token is about to expire, the SDK refreshes it
   and writes the new one back to that file. You don't restart or sign in again.

|  | API key in `.env` | `ant auth login` |
|---|---|---|
| Stored | in the project folder | in your user profile, outside every project |
| Lifetime | until someone deletes it | access token: hours, refreshed automatically |
| Shared by accident in a commit, zip or screen share | easily | not part of the project |
| Who can use it | anyone who gets a copy | only you; teammates sign in as themselves |
| Turning it off | find and delete the key in the Console | `ant auth logout` |

### Where the SDK looks, in order

1. `ANTHROPIC_API_KEY`, then `ANTHROPIC_AUTH_TOKEN`, in the environment
2. The profile that `ANTHROPIC_PROFILE` names
3. Workload identity federation (`ANTHROPIC_FEDERATION_RULE_ID` + `ANTHROPIC_ORGANIZATION_ID`)
4. Your active `ant` profile: the login from `ant auth login`

An API key in the environment therefore **overrides** your login. If the startup line says
`API key from environment`, find that variable and remove it.

### Commands worth knowing

| Command | What it does |
|---|---|
| `ant auth login` | Sign in (again) |
| `ant auth status` | Show which profile and credentials file are in use |
| `ant auth logout` | Revoke the login on Anthropic's side and delete the file |

### And outside your laptop?

The same idea applies in CI and on servers: don't put a stored key there either.
**Workload identity federation** lets a GitHub Actions job or a cloud workload swap its own identity
token for a short-lived Anthropic token (the SDK reads `ANTHROPIC_FEDERATION_RULE_ID`,
`ANTHROPIC_ORGANIZATION_ID` and `ANTHROPIC_IDENTITY_TOKEN_FILE`). Where that isn't possible, keep
the key in a secret manager and inject it at runtime, never in a file in the repo.

### What it doesn't protect against

The login file is still a credential. A program running as you on your own machine can read it,
just as it could read `.env`. The difference is that the token expires within hours, lives outside
the project so it isn't shared by accident, and you can revoke it with `ant auth logout`. Two more
habits:

- Don't run `ant auth print-credentials` on a shared screen. It prints the token.
- The chatbot only accepts connections from your own machine (`127.0.0.1`), so nobody else on the
  network can chat through your login.

## The lessons

| Lesson | What happens | Use it on your own server when… | Try |
|---|---|---|---|
| **MCP Apps** | The server ships an interactive menu (HTML) that the chatbot renders in a sandboxed frame. Clicking in it calls the server directly, with no Claude call. | results are easier to read or act on visually: a table, a chart, a form, a picker | "What's on the menu?" → click a drink → Add to order |
| **Elicitation** | A tool pauses to ask *you* (not Claude) with a form: which milk, a name for the cup, confirm checkout. | a tool needs a choice or confirmation from the person, not a guess from the model | "Add a latte to my order" |
| **Tasks** | Checkout and catering run in the background. Live progress, a question mid-way, Cancel, and Claude hears the outcome later. | a call takes longer than a request should wait: reports, exports, batch jobs | "I'd like a large oat latte. Check me out please." |
| **Skills** | The server publishes playbooks. Claude sees only their names, and loads one (verified) when a request matches. | the model needs know-how about your data (rules, how-tos) and not just tools | "I'm allergic to nuts and dairy. What can I have?" |
| **Protocol** (in every lesson) | No handshake, no session: every request carries its own version and capabilities. | you deploy behind a load balancer or serverless: any instance can answer any request | Under the hood → MCP servers |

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
| `scripts/check-*.ts` | Scripted checks for each feature: no browser or Anthropic login needed |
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
- One user at a time, on your own machine; it's a teaching demo, not a production host.
- The chatbot uses **Claude Haiku 5.5** (`MODEL` in `src/host/index.ts`) at low effort: fast and cheap, and
  enough for every lesson. A lesson costs a fraction of a cent. To compare, change `MODEL` to `claude-opus-5-5`.
- Logs from the MCP server go to stderr (stdout is the MCP channel), so they appear in the chatbot's console.
- `.env` is optional and only for settings like `PORT` (see `.env.example`). A `.env not found` line at
  startup is expected.

## Troubleshooting

| You see | Do this |
|---|---|
| `⚠ Not signed in to Anthropic` (or **Not signed in** in the top bar) | Run `ant auth login`, then restart |
| `Your Anthropic login has expired or was revoked` | Run `ant auth login` again, then restart |
| `🔑 Anthropic credentials: API key from environment` | An `ANTHROPIC_API_KEY` is set somewhere (shell, system variables or `.env`). Remove it so your login is used |
| `✖ Port 3000 is already in use` | An earlier chatbot is still running. On Windows, stopping `npm start` can leave its `node` process behind; end it in Task Manager, or set `PORT=3001` |
