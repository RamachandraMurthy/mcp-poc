// MCP Beans chatbot — browser side.
// Talks to our Express host (/api/*). Renders Claude's Markdown safely and
// shows every MCP tool call in the "Under the hood" panel.

import { marked } from "/vendor/marked/marked.esm.js";
import DOMPurify from "/vendor/dompurify/purify.es.mjs";
// MCP Apps host side — bundled from @modelcontextprotocol/ext-apps/app-bridge by server.ts
import { AppBridge, PostMessageTransport } from "/vendor/app-bridge.js";

// ── Helpers ─────────────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);

/** Build an element: h("div", { class: "x", text: "hi" }, child1, child2) */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k === "html") el.innerHTML = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

const ICONS = {
  cup: '<path d="M10 2v2M14 2v2M6 2v2M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4.5M12 16h.01"/>',
  chevron: '<path d="M6 9l6 6 6-6"/>',
  app: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  shield: '<path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z"/>',
  ask: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M9.5 10a2.5 2.5 0 1 1 3.3 2.4c-.5.2-.8.6-.8 1.1v.3M12 16.5h.01"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  retry: '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5"/>',
  clock: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2V5z"/><path d="M4 19a2 2 0 0 1 2-2h12M9 7h6M9 10.5h4"/>',
};
const icon = (name, cls = "") => {
  const span = document.createElement("span");
  span.innerHTML = `<svg viewBox="0 0 24 24" class="${cls}" aria-hidden="true">${ICONS[name]}</svg>`;
  return span.firstChild;
};

const fmtMs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const fmtNum = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ── Markdown (marked → DOMPurify → small DOM polish) ────────────
marked.setOptions({ gfm: true, breaks: true });
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

function renderMarkdown(text, { breaks = true } = {}) {
  const el = h("div", { class: "md" });
  // breaks: Claude's single newlines are meant as line breaks; a SKILL.md's are just wrapped source lines
  el.innerHTML = DOMPurify.sanitize(marked.parse(text, { breaks }));
  // Wrap tables so wide ones scroll instead of breaking the layout
  for (const table of el.querySelectorAll("table")) {
    const wrap = h("div", { class: "table-wrap" });
    table.replaceWith(wrap);
    wrap.append(table);
  }
  return el;
}

/** Tiny JSON syntax highlighter (escape first, then colour) */
function highlightJson(value) {
  const json = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const esc = json.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc.replace(
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(-?\d+(?:\.\d+)?)\b|\b(true|false|null)\b/g,
    (m, str, colon, num, lit) => {
      if (str) return colon ? `<span class="j-key">${str}</span>${colon}` : `<span class="j-str">${str}</span>`;
      if (num) return `<span class="j-num">${num}</span>`;
      return `<span class="j-num">${lit}</span>`;
    },
  );
}

/** Short one-line summary of tool arguments: item_id: latte · size: large */
const summarizeArgs = (input) =>
  Object.entries(input ?? {})
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ");

// ── DOM refs & state ────────────────────────────────────────────
const app = $("#app");
const thread = $("#thread");
const scroller = $("#scroller");
const welcome = $("#welcome");
const input = $("#input");
const sendBtn = $("#send");
const composer = $("#composer");
const turnLog = $("#turn-log");
const activityEmpty = $("#activity-empty");
const activityCount = $("#activity-count");

let busy = false;
let turnNo = 0;
let totalCalls = 0;
let toolsByName = new Map(); // from /api/status — used for the app's toolInfo context

// ── Features: one "lesson" per MCP feature ──────────────────────
// The menu in the top bar and the welcome screen are both built from this list.
// `status: "live"` means the demo works in this build; "planned" means it isn't built yet.
const FEATURE_ICONS = {
  apps: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  elicitation: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M9.5 10a2.5 2.5 0 1 1 3.3 2.4c-.5.2-.8.6-.8 1.1v.3M12 16.5h.01"/>',
  tasks: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/>',
  skills: '<path d="M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2V5z"/><path d="M4 19a2 2 0 0 1 2-2h12M9 7h6M9 10.5h4"/>',
};

const FEATURES = [
  {
    id: "apps",
    label: "MCP Apps",
    status: "live",
    title: "MCP Apps",
    tagline:
      "The server ships its own interactive UI. The chatbot renders it in a sandboxed frame inside the conversation — and the UI can call tools and talk back to Claude.",
    flow: [
      ["Claude calls get_menu", "The tool declares a ui:// resource"],
      ["The host renders the app", "Sandboxed iframe + AppBridge"],
      ["The app acts directly", "Tool calls with 0 Claude calls"],
    ],
    suggestions: [
      { icon: "📋", title: "What's on the menu?", sub: "Opens the interactive menu app", prompt: "What's on the menu?" },
      { icon: "🍵", title: "Show me the teas", sub: "Same app, filtered by the tool input", prompt: "Show me just the teas" },
      { icon: "☕", title: "Large oat latte, extra shot", sub: "Plain tool call — no UI", prompt: "I'd like a large oat latte with an extra shot" },
      { icon: "🧾", title: "What's my total?", sub: "Claude reads the order", prompt: "What's my order and total so far?" },
    ],
  },
  {
    id: "elicitation",
    label: "Elicitation",
    status: "live",
    title: "Elicitation",
    tagline:
      "A tool can pause mid-call and ask the user for input — a confirmation, a choice, a missing detail. The host shows a form, and the answer goes straight back to the server, not through Claude.",
    flow: [
      ["The tool returns input_required", "…with a small form schema"],
      ["The host shows the form", "You send an answer, decline, or close it"],
      ["The host retries the call", "Answers ride along in inputResponses"],
    ],
    suggestions: [
      { icon: "🥛", title: "Add a latte", sub: "No milk given, so the server asks you", prompt: "Add a latte to my order" },
      { icon: "🧾", title: "Mocha, then check out", sub: "Checkout asks for a name, pickup time and confirmation", prompt: "Add a large mocha with almond milk, then check me out" },
      { icon: "☕", title: "Large oat latte, extra shot", sub: "Nothing missing, so no question is asked", prompt: "I'd like a large oat latte with an extra shot" },
      { icon: "✋", title: "Chai, then try declining", sub: "Press Decline at checkout and see what Claude does", prompt: "Add a chai latte and check out" },
    ],
  },
  {
    id: "tasks",
    label: "Tasks",
    status: "live",
    title: "Tasks",
    tagline:
      "Long-running work without blocking the chat. The tool call returns a task right away; the host follows it as it works — and the task can pause to ask you something, or be cancelled.",
    flow: [
      ["The tool call returns a task", "resultType: task + a taskId"],
      ["The host polls tasks/get", "working ⇄ input_required"],
      ["The result arrives later", "Claude hears with your next message"],
    ],
    suggestions: [
      { icon: "☕", title: "Latte + croissant, check out", sub: "After the form, watch your order being made", prompt: "Add a medium latte with whole milk and a croissant, then check me out" },
      { icon: "🥛", title: "Oat latte, then check out", sub: "We run out of oat milk midway: the task asks you", prompt: "I'd like a large oat latte. Check me out please." },
      { icon: "📦", title: "48 cold brews for the office", sub: "A long catering task: try cancelling it", prompt: "Place a catering order of 48 cold brews for our office" },
      { icon: "💬", title: "Keep chatting while it runs", sub: "Tasks don't block the conversation", prompt: "Order 60 lattes as catering for our event, and while that runs, tell me what's in a matcha latte" },
    ],
  },
  {
    id: "skills",
    label: "Skills",
    status: "live",
    title: "Skills over MCP",
    tagline:
      "The server ships playbooks (SKILL.md) next to its tools. Claude sees only their names and descriptions, and the host loads a full skill — verified — only when Claude needs it.",
    flow: [
      ["skills/list at startup", "Only names + descriptions reach Claude"],
      ["Claude picks a skill", "resources/read skill://…/SKILL.md"],
      ["It follows the playbook", "…and reads reference files if told to"],
    ],
    suggestions: [
      { icon: "🌰", title: "Allergic to nuts and dairy", sub: "Loads the allergen guide and its table", prompt: "I'm allergic to nuts and dairy. What can I have?" },
      { icon: "🍰", title: "What goes with a mocha?", sub: "The pairing guide: one suggestion, with a reason", prompt: "What would go well with a mocha?" },
      { icon: "👥", title: "Coffee for a 25-person meeting", sub: "The catering planner sizes and splits it", prompt: "We have a 25-person team meeting tomorrow morning. Can you sort out coffee for us?" },
      { icon: "☕", title: "Just a small latte", sub: "No skill fits, so none is loaded", prompt: "Add a small latte with whole milk to my order" },
    ],
  },
];
const featureById = new Map(FEATURES.map((f) => [f.id, f]));
const featureIcon = (id) => {
  const span = document.createElement("span");
  span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${FEATURE_ICONS[id]}</svg>`;
  return span.firstChild;
};

const initialFeature = () => {
  const fromHash = location.hash.slice(1);
  if (featureById.has(fromHash)) return fromHash;
  const saved = localStorage.getItem("feature");
  return featureById.has(saved) ? saved : "apps";
};
let currentFeature = initialFeature();

function renderNav() {
  const nav = $("#features");
  nav.replaceChildren(
    ...FEATURES.map((f) =>
      h("button", {
        type: "button",
        class: `feature-tab${f.id === currentFeature ? " active" : ""}`,
        "aria-current": f.id === currentFeature ? "page" : null,
        "data-feature": f.id,
        title: f.status === "live" ? `${f.label} — live demo` : `${f.label} — not built yet`,
        onclick: () => selectFeature(f.id),
      },
        featureIcon(f.id),
        h("span", { class: "ft-label", text: f.label }),
        f.status === "live"
          ? h("span", { class: "ft-dot live", "aria-label": "live" })
          : h("span", { class: "ft-dot", "aria-label": "not built yet" }),
      ),
    ),
  );
}

function renderWelcome() {
  const f = featureById.get(currentFeature);
  const live = f.status === "live";
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  welcome.replaceChildren(h("div", { class: "welcome-inner" },
    h("div", { class: "welcome-mark", "aria-hidden": "true" }, featureIcon(f.id)),
    h("div", { class: "welcome-eyebrow" },
      h("span", { text: greeting }),
      h("span", { class: "sep", text: "·" }),
      h("span", { class: `pill ${live ? "live" : "next"}`, text: live ? "Live" : "Not built yet" }),
    ),
    h("h1", { text: f.title }),
    h("p", { class: "tagline", text: f.tagline }),
    h("ol", { class: "flow", "aria-label": "How it works" },
      f.flow.map(([title, sub], i) =>
        h("li", {}, h("span", { class: "n", text: String(i + 1) }), h("b", { text: title }), h("span", { text: sub })),
      ),
    ),
    h("div", { class: "suggestions-head" },
      h("span", { text: live ? "Try it" : "What you'll be able to try" }),
      h("a", { href: `/help.html#${f.id}`, text: "How it works →" }),
    ),
    h("div", { class: `suggestions${live ? "" : " preview"}` },
      f.suggestions.map((s) =>
        live
          ? h("button", { type: "button", class: "suggestion", "data-prompt": s.prompt },
              h("span", { class: "s-icon", text: s.icon }), h("span", { class: "s-title", text: s.title }), h("span", { class: "s-sub", text: s.sub }))
          : h("div", { class: "suggestion disabled", "aria-disabled": "true" },
              h("span", { class: "s-icon", text: s.icon }), h("span", { class: "s-title", text: s.title }), h("span", { class: "s-sub", text: s.sub })),
      ),
    ),
    !live && h("p", { class: "welcome-note", text: `This demo isn't built yet. The chat still works with the coffee shop tools, and the guide explains how ${f.label} works.` }),
  ));
}

async function selectFeature(id) {
  if (!featureById.has(id) || busy) return;
  const changed = id !== currentFeature;
  currentFeature = id;
  localStorage.setItem("feature", id);
  history.replaceState(null, "", `#${id}`);
  renderNav();
  // Each feature is its own lesson: switching starts a fresh chat
  if (changed && thread.querySelector(".turn")) await newChat();
  renderWelcome();
  welcome.hidden = false;
}
window.addEventListener("hashchange", () => selectFeature(location.hash.slice(1)));

// ── Status + servers tab ────────────────────────────────────────
async function loadStatus() {
  const status = $("#status");
  try {
    const s = await (await fetch("/api/status")).json();
    $("#model").textContent = s.model;
    toolsByName = new Map(s.tools.map((t) => [t.name, t]));

    const servers = [...new Set(s.tools.map((t) => t.server))];
    if (!s.hasApiKey) {
      status.className = "status warn";
      $(".status-text", status).textContent = "Not signed in — run ant auth login";
    } else {
      status.className = "status ok";
      $(".status-text", status).textContent = `${servers.join(", ")} · ${plural(s.tools.length, "tool")}`;
    }
    status.title = "Connected MCP servers";
    renderServers(servers, s.tools, s.servers ?? [], s.skills);
  } catch {
    status.className = "status err";
    $(".status-text", status).textContent = "Chatbot server unreachable";
  }
}

/** Protocol: how the host and this server agreed to talk (era, opening messages, a sample request) */
function protocolBlock(p) {
  if (!p) return null;
  const modern = p.era === "modern";
  const opening = p.opening.flatMap((m, i) => [i > 0 && h("span", { class: "arrow", text: "→" }), h("code", { text: m })]);
  return h("div", { class: "proto" },
    h("div", { class: "proto-row" },
      h("span", { class: `era ${modern ? "modern" : "legacy"}`, text: `${p.protocolVersion ?? "?"} · ${modern ? "stateless" : "legacy"}` }),
      h("span", { class: "proto-note", text: modern ? "Found via server/discover — no initialize handshake" : "Classic initialize handshake (2025 era)" }),
    ),
    h("div", { class: "opening" }, h("span", { class: "lbl", text: "Session opened with" }), opening),
    p.sampleRequest &&
      h("details", { class: "sample" },
        h("summary", {}, icon("chevron", "chev"), modern ? "First request — note the _meta envelope" : "First request — no envelope"),
        h("pre", { class: "io", html: highlightJson(p.sampleRequest) }),
      ),
  );
}

/** Skills: the catalog the host got from skills/list, and what it costs in the prompt */
function skillsBlock(list, stats) {
  if (!list.length) return null;
  return h("div", { class: "skills-block" },
    h("div", { class: "skills-head" }, icon("book"), h("b", { text: "Skills" }), h("span", { text: `from skills/list · ${list.length}` })),
    list.map((s) =>
      h("div", { class: "tool-def" },
        h("div", { class: "tool-def-head" }, h("code", { class: "name", text: s.name })),
        h("p", { text: s.description }),
        h("div", { class: "params" },
          s.files.map((f) => h("span", { class: "param", title: `${f.uri}\n${f.digest}` }, f.path, h("span", { class: "t", text: ` ${fmtBytes(f.size)}` }))),
        ),
      ),
    ),
    stats && h("div", { class: "skills-cost" },
      h("span", { class: "stat zero" }, h("b", { text: `≈${fmtNum(stats.promptTokens)}` }), " tokens in Claude's prompt"),
      h("span", { class: "stat" }, h("b", { text: `≈${fmtNum(stats.allFilesTokens)}` }), " tokens if every file were loaded"),
    ),
  );
}

function renderServers(servers, tools, protocols, skills = { list: [] }) {
  const root = $("#servers");
  root.replaceChildren();
  for (const name of servers) {
    const own = tools.filter((t) => t.server === name);
    const proto = protocols.find((p) => p.server === name);
    const ownSkills = skills.list.filter((s) => s.server === name);
    root.append(
      h("div", { class: "server-card" },
        h("div", { class: "server-head" },
          h("div", { class: "server-name" }, h("span", { class: "dot" }), name,
            proto?.serverInfo && h("span", { class: "server-ver", text: `${proto.serverInfo.name} ${proto.serverInfo.version}` })),
          h("div", { class: "server-meta", text: `stdio · ${plural(own.length, "tool")}${own.some((t) => t.ui) ? " · MCP Apps" : ""}${proto?.tasks ? " · Tasks" : ""}${ownSkills.length ? ` · ${plural(ownSkills.length, "skill")}` : ""}` }),
          protocolBlock(proto),
        ),
        own.map((t) => {
          const props = t.inputSchema?.properties ?? {};
          const required = new Set(t.inputSchema?.required ?? []);
          const params = Object.entries(props);
          return h("div", { class: "tool-def" },
            h("div", { class: "tool-def-head" },
              h("code", { class: "name", text: t.name }),
              t.ui && h("span", { class: "ui-badge", title: t.ui }, icon("app"), "UI"),
              t.appOnly && h("span", { class: "ui-badge muted", title: "Callable by the app only, hidden from Claude" }, "app-only"),
            ),
            t.ui && h("div", { class: "ui-uri", text: t.ui }),
            h("p", { text: t.description ?? "" }),
            params.length
              ? h("div", { class: "params" },
                  params.map(([p, schema]) =>
                    h("span", { class: `param${required.has(p) ? " req" : ""}`, title: schema.description ?? "" },
                      `${p}${required.has(p) ? "" : "?"}`,
                      h("span", { class: "t", text: `: ${schema.enum ? schema.enum.join("|") : schema.type ?? "any"}` }),
                    ),
                  ),
                )
              : h("div", { class: "no-params", text: "No parameters" }),
          );
        }),
        skillsBlock(ownSkills, skills),
      ),
      h("p", {
        class: "explain",
        text: "The host fetched the tools with tools/list when it started, then handed them to Claude as tool definitions. Highlighted parameters are required. Tools marked UI declare an MCP App (_meta.ui.resourceUri) that the host renders with their result. Skills came from skills/list: Claude sees only their names and descriptions, and reads a file through the host tools load_skill and read_skill_file when it needs one. On the 2026-07-28 protocol there is no session: every request carries its own version and capabilities in _meta.",
      }),
    );
  }
}

// ── Chat rendering ──────────────────────────────────────────────
function scrollToBottom() {
  requestAnimationFrame(() => (scroller.scrollTop = scroller.scrollHeight));
}

function userMessage(text, via) {
  return h("div", { class: "msg-user" },
    h("div", { class: "bubble", text }),
    via && h("div", { class: "via" }, icon("app"), `Sent from ${via}`),
  );
}

function assistantShell() {
  const body = h("div", { class: "assistant-body" });
  const row = h("div", { class: "msg-assistant" }, h("div", { class: "avatar" }, icon("cup")), body);
  return { row, body };
}

const typingDots = () => h("div", { class: "typing", "aria-label": "Barista is typing" }, h("span"), h("span"), h("span"));

/** A collapsible "Used N tools" group shown inline above the reply */
function activityGroup(calls) {
  const names = [...new Set(calls.map((c) => c.name))].join(", ");
  const failed = calls.some((c) => c.isError);
  return h("details", { class: "activity" },
    h("summary", {},
      icon(failed ? "alert" : "wrench"),
      h("span", { text: `Used ${plural(calls.length, "tool")}` }),
      h("span", { class: "tool-names", text: names }),
      icon("chevron", "chev"),
    ),
    h("ol", {},
      calls.map((c) =>
        h("li", { class: c.isError ? "err" : "" },
          icon(c.isError ? "alert" : "check", "state"),
          h("code", { text: c.name }),
          c.rounds && h("span", { class: "ui-badge ask", title: "This call paused to ask you a question (input_required)" }, icon("ask"), "asked you"),
          c.task && h("span", { class: "ui-badge task", title: "This call returned a task that keeps running in the background" }, icon("clock"), "task"),
          c.skill && h("span", { class: "ui-badge skill", title: "A host tool: read a skill file from the server" }, icon("book"), "skill"),
          h("span", { class: "args", text: summarizeArgs(c.input) }),
          h("span", { class: "ms", text: fmtMs(c.ms) }),
        ),
      ),
    ),
  );
}

/** Render the event list in order: consecutive tool calls are grouped,
 *  and any tool that came with an MCP App gets its UI mounted right after. */
function renderEvents(body, events) {
  let pending = [];
  const flush = () => {
    if (pending.length) body.append(activityGroup(pending));
    for (const call of pending) if (call.ui && call.mcpResult) body.append(mountApp(call));
    for (const call of pending) if (call.task) body.append(taskCard(call.task)); // Tasks
    const loaded = pending.filter((c) => c.skill);
    if (loaded.length) body.append(h("div", { class: "skill-cards" }, loaded.map(skillCard))); // Skills
    pending = [];
  };
  for (const ev of events) {
    if (ev.type === "tool_call") pending.push(ev);
    else { flush(); body.append(renderMarkdown(ev.text)); }
  }
  flush();
}

function errorCard(message, onRetry) {
  return h("div", { class: "error-card", role: "alert" },
    icon("alert"),
    h("span", { text: message }),
    onRetry && h("button", { type: "button", text: "Try again", onclick: onRetry }),
  );
}

// ── Elicitation (Elicitation): a server asks the user a question ─────
//
// The MCP server returned `input_required` with a form schema. Our backend pushes it here
// over Server-Sent Events; we render a form; the answer goes back to the backend, which
// hands it to the MCP SDK, which RETRIES the tool call with it. Claude isn't involved.
//
// The schema is deliberately limited (flat object; string / number / boolean / enum), so a
// host can always render it without knowing anything about the server.

let activeTurn = null; // { body, dots } of the reply that's currently being produced
const askCards = new Map(); // elicitation id → { card, settle }

const optionsOf = (schema) => {
  if (Array.isArray(schema.oneOf)) return schema.oneOf.map((o) => ({ value: o.const, label: o.title ?? String(o.const) }));
  if (Array.isArray(schema.anyOf) && schema.anyOf.every((o) => "const" in o)) return schema.anyOf.map((o) => ({ value: o.const, label: o.title ?? String(o.const) }));
  if (Array.isArray(schema.enum)) return schema.enum.map((v, i) => ({ value: v, label: schema.enumNames?.[i] ?? String(v) }));
  return null;
};

/** One form control for one schema property. Returns { el, read } where read() gives the value. */
function askField(name, schema, required) {
  const id = `ask-${name}-${Math.random().toString(36).slice(2, 7)}`;
  const label = schema.title ?? name;
  const hint = schema.description && h("span", { class: "ask-hint", text: schema.description });

  // yes / no
  if (schema.type === "boolean") {
    const box = h("input", { type: "checkbox", id });
    box.checked = schema.default === true;
    return { el: h("label", { class: "ask-check", for: id }, box, h("span", {}, h("b", { text: label }), hint)), read: () => box.checked };
  }

  // multi-select: array of enum values → checkbox chips
  if (schema.type === "array") {
    const opts = optionsOf(schema.items ?? {}) ?? [];
    const boxes = opts.map((o) => {
      const box = h("input", { type: "checkbox", value: String(o.value) });
      box.checked = Array.isArray(schema.default) && schema.default.includes(o.value);
      return { box, o, el: h("label", { class: "chip-opt" }, box, h("span", { text: o.label })) };
    });
    return {
      el: h("fieldset", { class: "ask-field" }, h("legend", {}, label, required && h("span", { class: "req", text: "*" })), hint, h("div", { class: "chip-row" }, boxes.map((b) => b.el))),
      read: () => boxes.filter((b) => b.box.checked).map((b) => b.o.value),
    };
  }

  // single choice → chips (radio buttons)
  const opts = optionsOf(schema);
  if (opts) {
    const radios = opts.map((o) => {
      const radio = h("input", { type: "radio", name: id, value: String(o.value), required: required || null });
      radio.checked = schema.default === o.value;
      return { radio, o, el: h("label", { class: "chip-opt" }, radio, h("span", { text: o.label })) };
    });
    return {
      el: h("fieldset", { class: "ask-field" }, h("legend", {}, label, required && h("span", { class: "req", text: "*" })), hint, h("div", { class: "chip-row" }, radios.map((r) => r.el))),
      read: () => radios.find((r) => r.radio.checked)?.o.value,
    };
  }

  // free text / number
  const numeric = schema.type === "number" || schema.type === "integer";
  const inputType = numeric ? "number" : ({ email: "email", uri: "url", date: "date", "date-time": "datetime-local" })[schema.format] ?? "text";
  const input = h("input", {
    id, type: inputType, required: required || null,
    min: schema.minimum, max: schema.maximum, step: schema.type === "integer" ? 1 : numeric ? "any" : null,
    minlength: schema.minLength, maxlength: schema.maxLength, autocomplete: "off",
  });
  if (schema.default != null) input.value = String(schema.default);
  return {
    el: h("div", { class: "ask-field" }, h("label", { for: id }, label, required && h("span", { class: "req", text: "*" })), hint, input),
    read: () => (input.value === "" ? undefined : numeric ? Number(input.value) : input.value),
  };
}

const describeAnswer = (content, schema) =>
  Object.entries(content ?? {})
    .map(([k, v]) => {
      const prop = schema?.properties?.[k] ?? {};
      const opts = optionsOf(prop) ?? optionsOf(prop.items ?? {});
      const shown = typeof v === "boolean" ? (v ? "yes" : "no") : Array.isArray(v) ? v.map((x) => opts?.find((o) => o.value === x)?.label ?? x).join(", ") : opts?.find((o) => o.value === v)?.label ?? String(v);
      return `${prop.title ?? k}: ${shown}`;
    })
    .join(" · ");

function elicitationCard(ev) {
  const schema = ev.requestedSchema ?? { properties: {} };
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {}).map(([name, prop]) => ({ name, ...askField(name, prop, required.has(name)) }));
  const status = h("span", { class: "ask-status", text: "Waiting for you" });
  const form = h("form", { class: "ask-form", novalidate: null });
  const card = h("section", { class: "ask-card", role: "group", "aria-label": `Question from ${ev.server}` },
    h("header", { class: "ask-head" },
      icon("ask"),
      h("span", {}, h("b", { text: ev.server }), " is asking you"),
      ev.taskId
        ? h("code", { class: "ask-via", title: "A running task asked (input_required in tasks/get); the answer goes back in tasks/update", text: `${ev.tool} task · input_required` })
        : h("code", { class: "ask-via", title: "The tool that asked, and the MCP request it used", text: `${ev.tool} · elicitation/create` }),
      status,
      h("button", { type: "button", class: "ask-x", title: "Close without answering (cancel)", "aria-label": "Close without answering", onclick: () => answer("cancel") }, icon("close")),
    ),
    h("p", { class: "ask-msg", text: ev.message }),
    form,
  );
  form.append(
    ...fields.map((f) => f.el),
    h("footer", { class: "ask-foot" },
      h("span", { class: "ask-note" }, icon("shield"), `Your answer goes to ${ev.server}, not to Claude.`),
      h("div", { class: "ask-actions" },
        h("button", { type: "button", class: "btn ask-decline", text: "Decline", onclick: () => answer("decline") }),
        h("button", { type: "submit", class: "btn ask-send", text: "Send answer" }),
      ),
    ),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    const content = {};
    for (const f of fields) {
      const v = f.read();
      if (v !== undefined) content[f.name] = v;
    }
    answer("accept", content);
  });

  let done = false;
  async function answer(action, content) {
    if (done) return;
    done = true;
    for (const el of card.querySelectorAll("button, input")) el.disabled = true;
    try {
      const r = await fetch(`/api/elicitation/${ev.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "accept" ? { action, content } : { action }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
      settle(action, content);
    } catch (err) {
      settle("error", undefined, err.message);
    }
  }

  // Collapse the form into a one-line record of what happened
  function settle(action, content, detail) {
    done = true;
    const labels = { accept: "Answered", decline: "Declined", cancel: "Closed", timeout: "Expired", reset: "Cancelled", error: "Not sent" };
    card.classList.add("settled", `is-${action}`);
    status.textContent = labels[action] ?? action;
    form.replaceWith(
      h("div", { class: "ask-done" },
        icon(action === "accept" ? "check" : "alert", "state"),
        h("span", {
          text:
            action === "accept" ? describeAnswer(content, schema)
            : action === "decline" ? "You declined. The server was told, and Claude only sees the tool's result."
            : action === "error" ? detail ?? "Couldn't send the answer."
            : action === "timeout" ? "No answer in time; the server was told the question was cancelled."
            : "Closed without answering (cancel).",
        }),
      ),
    );
    askCards.delete(ev.id);
  }

  askCards.set(ev.id, { card, settle });
  return card;
}

function showElicitation(ev) {
  if (askCards.has(ev.id)) return; // already showing (e.g. the event stream reconnected)
  const card = elicitationCard(ev);
  if (ev.taskId) {
    // Tasks: a running task is asking — show the question inside its card (or as soon as the card exists)
    const slot = taskSlots.get(ev.taskId);
    if (slot) slot.append(card);
    else pendingTaskAsks.set(ev.taskId, [...(pendingTaskAsks.get(ev.taskId) ?? []), card]);
  } else if (activeTurn) {
    activeTurn.body.insertBefore(card, activeTurn.dots.isConnected ? activeTurn.dots : null);
  } else {
    // Asked during an app's own tool call (no chat turn running): attach to the latest reply
    const lastBody = [...thread.querySelectorAll(".assistant-body")].at(-1);
    (lastBody ?? thread).append(card);
  }
  card.querySelector("input:not([type=checkbox]):not([type=radio])")?.focus({ preventScroll: true });
  scrollToBottom();
}

function listenForServerEvents() {
  const events = new EventSource("/api/events");
  events.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === "elicitation") showElicitation(ev);
    if (ev.type === "elicitation_closed" && ev.reason !== "answered") askCards.get(ev.id)?.settle(ev.reason === "timeout" ? "timeout" : "reset");
    if (ev.type === "task") onTaskEvent(ev.task); // Tasks
    if (ev.type === "task_queued_for_claude") {
      tasksQueuedForClaude = new Set(ev.taskIds);
      for (const id of ev.taskIds) tasksEverQueued.add(id);
      for (const id of new Set([...taskState.keys()])) for (const fn of taskViews.get(id) ?? []) fn(taskState.get(id));
      renderContextPill();
    }
  };
}

// ── Tasks (Tasks): work that keeps going after the tool call returns ──
//
// The tool call came back as a TASK. Claude has already moved on; our backend follows the task
// (ext-tasks polls tasks/get) and pushes every change here over the same event stream. A card
// shows the steps as they happen, any question the task asks, a Cancel button, and the outcome.

const taskState = new Map(); // taskId → the latest HubTask from the backend
const taskViews = new Map(); // taskId → Set of update(task) functions (the chat card + the inspector)
const taskSlots = new Map(); // taskId → where that task's questions go
const pendingTaskAsks = new Map(); // taskId → question cards that arrived before the task card
let tasksQueuedForClaude = new Set(); // ended tasks Claude will hear about with the next message
const tasksEverQueued = new Set();

const TASK_STATUS = {
  working: { label: "Working", cls: "working" },
  input_required: { label: "Needs you", cls: "input" },
  completed: { label: "Done", cls: "done" },
  cancelled: { label: "Cancelled", cls: "cancelled" },
  failed: { label: "Failed", cls: "failed" },
};
const fmtClock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const shortId = (id) => `${id.slice(0, 6)}…${id.slice(-3)}`;

function onTaskEvent(task) {
  taskState.set(task.taskId, task);
  for (const fn of taskViews.get(task.taskId) ?? []) fn(task);
}

function watchTask(taskId, fn) {
  if (!taskViews.has(taskId)) taskViews.set(taskId, new Set());
  taskViews.get(taskId).add(fn);
  fn(taskState.get(taskId)); // render what we know now
}

// One ticking clock for every live card
setInterval(() => {
  for (const el of document.querySelectorAll(".task-card:not(.ended) .task-clock")) {
    const t = taskState.get(el.closest(".task-card").dataset.task);
    if (t) el.textContent = fmtClock(Date.now() - t.startedAt);
  }
}, 1000);

function taskCard(initial) {
  const id = initial.taskId;
  const title = toolsByName.get(initial.tool)?.title ?? initial.tool;
  const chip = h("span", { class: "task-chip" });
  const clock = h("span", { class: "task-clock", title: "Time since the task started" });
  const steps = h("ol", { class: "task-steps", "aria-label": "Progress" });
  const slot = h("div", { class: "task-slot" });
  const outcome = h("div", { class: "task-outcome", hidden: true });
  const meta = h("span", { class: "task-meta" });
  const cancelBtn = h("button", { type: "button", class: "btn task-cancel", onclick: cancel }, icon("stop"), h("span", { text: "Cancel task" }));
  const card = h("section", { class: "task-card", "data-task": id, "aria-label": `${title} task` },
    h("header", { class: "task-head" },
      icon("clock"),
      h("span", { class: "task-title" }, h("b", { text: title }), h("span", { class: "task-sub", text: " · background task" })),
      h("span", { class: "task-state" }, chip, clock),
    ),
    steps,
    slot,
    outcome,
    h("footer", { class: "task-foot" }, meta, cancelBtn),
  );

  let expanded = false; // long step lists start folded
  taskSlots.set(id, slot);
  for (const ask of pendingTaskAsks.get(id) ?? []) slot.append(ask);
  pendingTaskAsks.delete(id);

  async function cancel() {
    cancelBtn.disabled = true;
    cancelBtn.lastChild.textContent = "Cancelling…";
    try {
      const r = await fetch(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
    } catch (err) {
      cancelBtn.disabled = false;
      cancelBtn.lastChild.textContent = "Cancel task";
      meta.textContent = `Couldn't cancel: ${err.message}`;
    }
  }

  function update(task = initial) {
    const ended = task.endedAt != null;
    const status = TASK_STATUS[task.status] ?? { label: task.status, cls: "" };
    card.className = `task-card is-${status.cls}${ended ? " ended" : ""}`;
    chip.textContent = status.label;
    clock.textContent = fmtClock((task.endedAt ?? Date.now()) - task.startedAt);

    // One line per distinct statusMessage; the latest is "now" while the task runs.
    // Long jobs fold their middle steps away (first step + "N earlier steps" + the last few).
    const FOLD_AFTER = 6, KEEP_LAST = 3;
    const folded = !expanded && task.steps.length > FOLD_AFTER;
    const hiddenCount = folded ? task.steps.length - 1 - KEEP_LAST : 0;
    steps.replaceChildren(
      ...task.steps.flatMap((s, i) => {
        if (folded && i >= 1 && i < 1 + hiddenCount) {
          return i === 1
            ? [h("li", { class: "fold" }, h("button", { type: "button", class: "step-more", onclick: () => ((expanded = true), update(taskState.get(id) ?? task)) }, `+ ${plural(hiddenCount, "earlier step")}`))]
            : [];
        }
        const last = i === task.steps.length - 1;
        const state = !last || task.status === "completed" ? "done" : ended ? "stopped" : task.status === "input_required" ? "waiting" : "now";
        return h("li", { class: state },
          state === "now" || state === "waiting" ? h("span", { class: "step-dot", "aria-hidden": "true" }) : icon(state === "done" ? "check" : "alert", "step-ic"),
          h("span", { class: "step-msg", text: s.message }),
          h("span", { class: "step-at", text: fmtClock(s.at - task.startedAt) }),
        );
      }),
    );

    if (ended) {
      outcome.hidden = false;
      // (the "ended" event arrives just before the "queued for Claude" one, so not-yet-queued reads as "will hear")
      const told = tasksQueuedForClaude.has(id) || !tasksEverQueued.has(id)
        ? "Claude will hear about this with your next message."
        : "Claude was told with your next message.";
      outcome.replaceChildren(
        task.status === "completed"
          ? h("div", { class: "task-result" }, icon("check", "state"), renderMarkdown(task.resultText ?? "Done."))
          : h("div", { class: "task-result muted" }, icon("alert", "state"),
              h("span", { text: task.status === "cancelled" ? "Cancelled. The server stopped the work (tasks/cancel)." : `The task failed: ${task.error ?? "unknown error"}` })),
        h("p", { class: "task-told" }, icon("cup"), told),
      );
    }
    cancelBtn.hidden = ended;
    meta.replaceChildren(
      h("code", { title: `taskId ${id} — random and unguessable: it works like a bearer token`, text: `task ${shortId(id)}` }),
      h("span", { text: ` · polled ${plural(task.polls, "time")}${task.pollIntervalMs ? `, every ${fmtMs(task.pollIntervalMs)}` : ""}` }),
    );
  }

  watchTask(id, update);
  return card;
}

// ── Skills: what Claude chose to read ───────────────────────────
//
// Claude saw only the skills' names and descriptions. When it calls load_skill / read_skill_file,
// our backend reads that one file from the MCP server (resources/read skill://…) and checks it
// against the catalog's size and sha256 digest. The card shows which file, and lets you read it.

const fmtBytes = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function skillCard(call) {
  const s = call.skill;
  const isManifest = s.path === "SKILL.md";
  return h("details", { class: "skill-card" },
    h("summary", {},
      icon("book", "sk-ic"),
      h("span", { class: "sk-what" },
        isManifest
          ? [h("span", { class: "sk-verb", text: "Loaded skill " }), h("b", { text: s.skill })]
          : [h("span", { class: "sk-verb", text: "Read " }), h("b", { text: s.path }), h("span", { class: "sk-verb", text: ` from ${s.skill}` })],
      ),
      h("span", { class: `sk-check${s.verified ? "" : " no"}`, title: s.verified ? `Size and sha256 digest match the skills/list entry (${s.digest})` : "Not verified (dynamic skill)" },
        icon(s.verified ? "check" : "alert"), s.verified ? "verified" : "unverified"),
      h("span", { class: "sk-size", text: fmtBytes(s.size) }),
      icon("chevron", "chev"),
    ),
    h("div", { class: "sk-meta" },
      h("code", { text: s.uri }),
      h("span", { text: ` · from ${s.server} · ` }),
      h("code", { title: s.digest, text: `${s.digest.slice(0, 15)}…` }),
    ),
    h("div", { class: "sk-body" }, renderMarkdown(s.body, { breaks: false })),
  );
}

/** Inspector: a task's wire log — live, because the task outlives the turn that started it */
function taskWireView(initial) {
  const list = h("ol", { class: "task-wire" });
  const summary = h("span", { class: "dir" });
  watchTask(initial.taskId, (task = initial) => {
    summary.textContent = `${task.status} · ${plural(task.polls, "poll")}`;
    list.replaceChildren(
      ...task.wire.map((w) =>
        h("li", { class: w.dir === "you → host" ? "r-user" : "" },
          h("span", { class: "r-dir", text: w.dir }),
          h("span", { class: "r-body" },
            w.dir === "you → host" ? h("span", { class: `rt ${w.method}`, text: w.method }) : h("code", { text: w.method }),
            w.count > 1 && h("span", { class: "r-tag", text: `×${w.count}` }),
            w.status && h("span", { class: `rt ${w.status.replace(/\s.*/, "")}`, text: w.status }),
            w.detail && h("span", { class: "r-detail", text: w.detail }),
          ),
        ),
      ),
    );
  });
  return [h("div", { class: "io-label" }, "Task", summary), list];
}

/** Inspector: the rounds of one multi round-trip tools/call */
function roundsView(rounds) {
  if (!rounds?.length) return null;
  return [
    h("div", { class: "io-label" }, "Multi round-trip", h("span", { class: "dir", text: `${rounds.length} rounds of the same tools/call` })),
    h("ol", { class: "rounds" },
      rounds.map((r, i) => {
        const asked = r.received?.inputRequests ? Object.entries(r.received.inputRequests) : [];
        return h("li", {},
          h("div", { class: "r-line" },
            h("span", { class: "r-n", text: `Round ${i + 1}` }),
            h("span", { class: "r-dir", text: "host → server" }),
            h("span", { class: "r-body" },
              h("code", { text: "tools/call" }),
              r.sent.inputResponses && h("span", { class: "r-tag", text: "+ inputResponses" }),
              r.sent.requestState && h("span", { class: "r-tag", title: r.sent.requestState, text: "+ requestState (echoed)" }),
            ),
          ),
          r.received && h("div", { class: "r-line" },
            h("span", { class: "r-n" }),
            h("span", { class: "r-dir", text: "server → host" }),
            h("span", { class: "r-body" },
              h("span", { class: `rt ${r.received.resultType}`, text: r.received.resultType }),
              asked.map(([key, req]) => h("span", { class: "r-tag", text: `asks “${key}” (${req.method ?? "?"})` })),
              r.received.requestState && h("span", { class: "r-tag", title: r.received.requestState, text: "+ requestState (signed)" }),
            ),
          ),
          r.answered && h("div", { class: "r-line r-user" },
            h("span", { class: "r-n" }),
            h("span", { class: "r-dir", text: "you → host" }),
            h("span", { class: "r-body" },
              h("span", { class: `rt ${r.answered.action}`, text: r.answered.action }),
              r.answered.content && h("code", { class: "r-content", text: JSON.stringify(r.answered.content) }),
            ),
          ),
        );
      }),
    ),
    h("details", { class: "sample" },
      h("summary", {}, icon("chevron", "chev"), "Raw rounds (as seen on the wire)"),
      h("pre", { class: "io", html: highlightJson(rounds) }),
    ),
  ];
}

// ── MCP Apps: the host side ─────────────────────────────────────
//
//   1. GET the tool's ui:// resource (our server reads it from the MCP server)
//   2. create a sandboxed iframe (scripts only — no same-origin, no forms, no popups)
//   3. connect an AppBridge to the iframe over postMessage
//   4. load the HTML (with a CSP <meta> injected) into the iframe
//   5. when the app says "initialized" → send it the tool input + tool result
//   6. resize the iframe whenever the app reports a new size

const liveApps = new Set(); // { bridge, frame } — so "New chat" can tear them down
const resourceCache = new Map(); // `${server} ${uri}` → Promise<resource>
const pendingContext = new Map(); // appId → { source, text } — latest ui/update-model-context per app
let appSeq = 0;

const textOf = (blocks = []) => blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

/** Show/hide the "will be shared with Claude" pill above the composer */
function renderContextPill() {
  const pill = $("#context-pill");
  const sources = [...new Set([...pendingContext.values()].map((c) => c.appName))];
  // Tasks: tasks that ended since the last message also ride along with the next one
  const ended = [...tasksQueuedForClaude].map((id) => taskState.get(id)).filter(Boolean);
  const endedNames = [...new Set(ended.map((t) => toolsByName.get(t.tool)?.title ?? t.tool))];
  pill.hidden = sources.length === 0 && ended.length === 0;
  if (pill.hidden) return;
  const what = [
    sources.length && h("span", {}, h("b", { text: sources.join(", ") }), " shared an update"),
    ended.length && h("span", {}, h("b", { text: endedNames.join(", ") }), ` ${ended.length === 1 ? "task" : "tasks"} finished`),
  ].filter(Boolean);
  pill.replaceChildren(
    icon(sources.length ? "app" : "clock"),
    h("span", {}, ...what.flatMap((w, i) => (i ? [" · ", w] : [w])), " — Claude will see it with your next message"),
  );
  pill.title = [...[...pendingContext.values()].map((c) => c.text), ...ended.map((t) => t.resultText ?? t.status)].join("\n\n");
}

/** Inspector entry for a tool call the APP made (no Claude involved) */
function logAppCall({ appName, server, name, input, result, ms, rounds }) {
  totalCalls++;
  activityCount.textContent = String(totalCalls);
  activityEmpty.hidden = true;
  const isError = Boolean(result?.isError);
  turnLog.prepend(
    h("li", { class: "log-turn app-action" },
      h("div", { class: "log-turn-head" },
        h("div", { class: "log-turn-title" }, icon("app"), h("b", { text: "App action" }), h("span", { class: "q", text: `${appName} called ${name}` })),
        h("div", { class: "stats" },
          h("span", { class: "stat zero", title: "This call did not go through Claude" }, h("b", { text: "0" }), " Claude calls"),
          h("span", { class: "stat" }, h("b", { text: "1" }), " MCP call"),
          h("span", { class: "stat" }, h("b", { text: fmtMs(ms) })),
        ),
      ),
      h("div", { class: "log-calls" },
        h("details", { class: `call${isError ? " err" : ""}` },
          h("summary", {},
            icon(isError ? "alert" : "check", "state"),
            h("code", { text: name }),
            h("span", { class: "srv", text: `${server} · from app` }),
            h("span", { class: "ms", text: fmtMs(ms) }),
            icon("chevron", "chev"),
          ),
          h("div", { class: "io-label" }, "Arguments", h("span", { class: "dir", text: "app → host → server" })),
          h("pre", { class: "io", html: highlightJson(input ?? {}) }),
          roundsView(rounds),
          h("div", { class: "io-label" }, isError ? "Error" : "Result", h("span", { class: "dir", text: "server → host → app" })),
          h("pre", { class: "io", text: textOf(result?.content) }),
          result?.structuredContent && [
            h("div", { class: "io-label" }, "structuredContent"),
            h("pre", { class: "io", html: highlightJson(result.structuredContent) }),
          ],
        ),
      ),
    ),
  );
}

function fetchUiResource(server, uri) {
  const key = `${server} ${uri}`;
  if (!resourceCache.has(key)) {
    const p = fetch(`/api/ui-resource?server=${encodeURIComponent(server)}&uri=${encodeURIComponent(uri)}`).then(async (r) => {
      const body = await r.json();
      if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
      return body;
    });
    p.catch(() => resourceCache.delete(key)); // don't cache failures
    resourceCache.set(key, p);
  }
  return resourceCache.get(key);
}

/** Restrictive CSP for the app, opened up only for domains the resource declared. */
function buildCsp(csp = {}) {
  const list = (domains = [], fallback = "") => (domains.length ? domains.join(" ") : fallback);
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src data: blob: ${list(csp.resourceDomains)}`,
    `font-src data: ${list(csp.resourceDomains)}`,
    `media-src data: blob: ${list(csp.resourceDomains)}`,
    `connect-src ${list(csp.connectDomains, "'none'")}`,
    `frame-src ${list(csp.frameDomains, "'none'")}`,
    `base-uri ${list(csp.baseUriDomains, "'none'")}`,
    "form-action 'none'",
  ].join("; ");
}

function injectCsp(html, csp) {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${buildCsp(csp).replace(/"/g, "&quot;")}">`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${meta}`) : meta + html;
}

/** Our design tokens, translated into the spec's standard style variables. */
function hostContext(call) {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const tool = toolsByName.get(call?.name);
  return {
    theme: window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    platform: "web",
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    deviceCapabilities: { hover: matchMedia("(hover: hover)").matches, touch: navigator.maxTouchPoints > 0 },
    ...(tool && { toolInfo: { tool: { name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema } } }),
    styles: {
      variables: {
        "--color-background-primary": v("--surface"),
        "--color-background-secondary": v("--surface-2"),
        "--color-background-tertiary": v("--surface-3"),
        "--color-text-primary": v("--ink"),
        "--color-text-secondary": v("--ink-2"),
        "--color-text-tertiary": v("--muted"),
        "--color-border-primary": v("--line"),
        "--color-border-secondary": v("--line-strong"),
        "--color-ring-primary": v("--accent"),
        "--font-sans": v("--font-ui"),
        "--font-mono": v("--font-mono"),
        "--border-radius-sm": v("--radius-sm"),
        "--border-radius-md": v("--radius"),
        "--border-radius-lg": v("--radius"),
        "--shadow-sm": v("--shadow-sm"),
        "--shadow-md": v("--shadow"),
      },
    },
  };
}

/** Record every JSON-RPC message between host and app, for the inspector. */
function messageLogger(logEl) {
  const methodById = new Map();
  let last;
  return (dir, msg) => {
    if (!logEl || !msg || typeof msg !== "object") return;
    let label;
    if (msg.method) {
      label = msg.method;
      if (msg.id != null) methodById.set(`${dir}:${msg.id}`, msg.method);
    } else {
      const reqDir = dir === "app → host" ? "host → app" : "app → host";
      label = `${msg.error ? "error" : "result"} of ${methodById.get(`${reqDir}:${msg.id}`) ?? `#${msg.id}`}`;
    }
    // Collapse repeats (size-changed fires on every layout change)
    if (last && last.dir === dir && last.label === label) {
      last.count++;
      last.el.querySelector(".x").textContent = `×${last.count}`;
      return;
    }
    const el = h("li", { class: dir === "app → host" ? "from-app" : "from-host" },
      h("span", { class: "dir", text: dir }),
      h("code", { text: label }),
      h("span", { class: "x" }),
    );
    logEl.append(el);
    last = { dir, label, el, count: 1 };
  };
}

function mountApp(call) {
  const body = h("div", { class: "app-frame-body" }, h("div", { class: "app-skeleton" }));
  const status = h("span", { class: "app-status", text: "Loading…" });
  const frame = h("section", { class: "app-frame", "aria-label": `${call.name} app` },
    h("header", { class: "app-frame-head" },
      icon("app"),
      h("span", { class: "app-name", text: toolsByName.get(call.name)?.title ?? call.name }),
      h("span", { class: "app-src", text: `${call.server} · ${call.ui.resourceUri}` }),
      status,
    ),
    body,
  );
  call.appLog = h("ol", { class: "msg-log" });
  const log = messageLogger(call.appLog);

  (async () => {
    try {
      // 1. Fetch the UI resource
      const resource = await fetchUiResource(call.server, call.ui.resourceUri);
      if (resource.prefersBorder === false) frame.classList.add("borderless");

      // 2. Sandboxed iframe: allow-scripts WITHOUT allow-same-origin → opaque origin,
      //    so the app can't touch our page, cookies, or storage.
      const iframe = h("iframe", {
        sandbox: "allow-scripts",
        title: `${call.name} (MCP App from ${call.server})`,
        referrerpolicy: "no-referrer",
      });
      body.append(iframe); // must be in the DOM so contentWindow exists

      // 3. Bridge over postMessage — connect BEFORE loading the HTML so we don't miss ui/initialize
      const bridge = new AppBridge(
        null, // no MCP client in the browser — we handle requests ourselves
        { name: "MCP Beans Chatbot", version: "1.0.0" },
        {
          openLinks: {},
          logging: {},
          serverTools: {}, // MCP Apps: the app may call tools on its own server
          updateModelContext: { text: {}, structuredContent: {} }, // MCP Apps: the app may share context
          message: { text: {} }, // MCP Apps: the app may post a chat message
        },
        { hostContext: hostContext(call) },
      );
      const appId = `app-${++appSeq}`;
      const appName = toolsByName.get(call.name)?.title ?? call.name;

      // The app calls a server tool. We forward it to our backend, which checks
      // the tool belongs to THIS app's server. No Claude call happens here.
      bridge.oncalltool = async ({ name, arguments: args }) => {
        const r = await fetch("/api/app-tool-call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ server: call.server, name, arguments: args ?? {} }),
        });
        const { result, ms, rounds } = await r.json();
        logAppCall({ appName, server: call.server, name, input: args, result, ms, rounds });
        return result;
      };

      // The app shares context. Hold it; it rides along with the next user message.
      // Only the latest update per app is kept (that's the spec's semantics).
      bridge.onupdatemodelcontext = async ({ content, structuredContent }) => {
        const text = textOf(content) || (structuredContent ? JSON.stringify(structuredContent) : "");
        if (text) pendingContext.set(appId, { appName, source: `${call.server} · ${call.name}`, text });
        else pendingContext.delete(appId);
        renderContextPill();
        return {};
      };

      // The app posts a message into the chat as the user.
      bridge.onmessage = async ({ content }) => {
        const text = textOf(content);
        if (!text || busy) return { isError: true };
        void send(text, { via: appName });
        return {};
      };
      bridge.oninitialized = () => {
        status.textContent = "Connected";
        // 5. Hand the app its data
        bridge.sendToolInput({ arguments: call.input ?? {} });
        bridge.sendToolResult(call.mcpResult);
      };
      bridge.onsizechange = ({ height }) => {
        if (height == null) return;
        iframe.style.height = `${Math.ceil(height)}px`;
        if (!frame.classList.contains("ready")) {
          frame.classList.add("ready");
          body.querySelector(".app-skeleton")?.remove();
        }
      };
      bridge.onopenlink = async ({ url }) => {
        if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener,noreferrer");
        return {};
      };
      bridge.onloggingmessage = ({ level, data }) => console.log(`[mcp-app ${call.name}] ${level}:`, data);

      const transport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow);
      const transportSend = transport.send.bind(transport);
      transport.send = (msg, opts) => { log("host → app", msg); return transportSend(msg, opts); };
      const origStart = transport.start.bind(transport);
      transport.start = async () => {
        await origStart();
        const onmessage = transport.onmessage;
        transport.onmessage = (msg, extra) => { log("app → host", msg); onmessage?.(msg, extra); };
      };
      await bridge.connect(transport);
      liveApps.add({ bridge, frame });

      // 4. Load the app's HTML, with our CSP enforced
      iframe.srcdoc = injectCsp(resource.html, resource.csp);
    } catch (err) {
      status.textContent = "Failed";
      body.replaceChildren(errorCard(`Couldn't load this app: ${err.message}`));
    }
  })();

  return frame;
}

// Keep every live app's theme in sync with ours
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  for (const { bridge } of liveApps) bridge.sendHostContextChange({ theme: hostContext().theme, styles: hostContext().styles });
});

async function teardownApps() {
  await Promise.all(
    [...liveApps].map(({ bridge }) =>
      Promise.race([bridge.teardownResource({}).catch(() => {}), new Promise((r) => setTimeout(r, 500))]),
    ),
  );
  liveApps.clear();
}

// ── Inspector: per-turn log ─────────────────────────────────────
function logTurn(text, events, stats, contextSent = [], taskUpdates = []) {
  turnNo++;
  const calls = events.filter((e) => e.type === "tool_call");
  totalCalls += calls.length;
  activityCount.textContent = String(totalCalls);
  activityEmpty.hidden = true;

  const entry = h("li", { class: "log-turn" },
    h("div", { class: "log-turn-head" },
      h("div", { class: "log-turn-title" }, h("b", { text: `Turn ${turnNo}` }), h("span", { class: "q", text: `“${text}”` })),
      contextSent.length > 0 &&
        h("details", { class: "ctx-sent" },
          h("summary", {}, icon("app"), `+ app context from ${contextSent.map((c) => c.appName).join(", ")}`),
          h("pre", { class: "io", text: contextSent.map((c) => c.text).join("\n\n") }),
        ),
      taskUpdates.length > 0 &&
        h("details", { class: "ctx-sent" },
          h("summary", {}, icon("clock"), `+ ${plural(taskUpdates.length, "task update")} (${taskUpdates.map((u) => u.status).join(", ")})`),
          h("pre", { class: "io", text: taskUpdates.map((u) => u.text).join("\n\n") }),
        ),
      h("div", { class: "stats" },
        h("span", { class: "stat", title: "Round trips from the host to the Claude API" }, h("b", { text: String(stats.claudeCalls) }), ` Claude ${stats.claudeCalls === 1 ? "call" : "calls"}`),
        h("span", { class: "stat", title: "Requests to MCP servers: tools/call, plus resources/read for skill files" }, h("b", { text: String(calls.length) }), ` MCP ${calls.length === 1 ? "call" : "calls"}`),
        h("span", { class: "stat", title: "Input / output tokens across all Claude calls" }, h("b", { text: fmtNum(stats.inputTokens) }), " in · ", h("b", { text: fmtNum(stats.outputTokens) }), " out"),
        h("span", { class: "stat", title: "Total time for this turn" }, h("b", { text: fmtMs(stats.ms) })),
      ),
    ),
    h("div", { class: "log-calls" },
      calls.length
        ? calls.map((c) =>
            h("details", { class: `call${c.isError ? " err" : ""}` },
              h("summary", {},
                icon(c.isError ? "alert" : "check", "state"),
                h("code", { text: c.name }),
                c.ui && h("span", { class: "ui-badge", title: c.ui.resourceUri }, icon("app"), "UI"),
                c.rounds && h("span", { class: "ui-badge ask", title: "Paused to ask you (input_required)" }, icon("ask"), `${c.rounds.length} rounds`),
                c.task && h("span", { class: "ui-badge task", title: "Returned a task (resultType: task)" }, icon("clock"), "task"),
                c.skill && h("span", { class: "ui-badge skill", title: "Host tool: read a skill file from the server" }, icon("book"), "skill"),
                h("span", { class: "srv", text: c.server }),
                h("span", { class: "ms", text: fmtMs(c.ms) }),
                icon("chevron", "chev"),
              ),
              h("div", { class: "io-label" }, "Arguments", h("span", { class: "dir", text: c.skill ? "Claude → host (a host tool)" : "host → server" })),
              h("pre", { class: "io", html: highlightJson(c.input) }),
              roundsView(c.rounds),
              c.task && taskWireView(c.task),
              c.skill && [
                h("div", { class: "io-label" }, "MCP request", h("span", { class: "dir", text: "host → server" })),
                h("pre", { class: "io", html: highlightJson({ method: "resources/read", params: { uri: c.skill.uri } }) }),
                h("div", { class: "io-label" }, "Checked against skills/list", h("span", { class: "dir", text: c.skill.verified ? "✓ verified" : "not verified" })),
                h("pre", { class: "io", html: highlightJson({ size: c.skill.size, digest: c.skill.digest }) }),
              ],
              c.skill
                ? h("div", { class: "io-label" }, "Text for Claude", h("span", { class: "dir", text: "host → Claude (frontmatter removed)" }))
                : c.task
                ? h("div", { class: "io-label" }, "Text for Claude", h("span", { class: "dir", text: "written by the host — a task has no text" }))
                : h("div", { class: "io-label" }, c.isError ? "Error" : c.ui ? "Text for Claude" : "Result", h("span", { class: "dir", text: c.ui ? "host → Claude" : "server → host" })),
              h("pre", { class: "io", text: c.result }),
              c.ui && [
                h("div", { class: "io-label" }, "structuredContent", h("span", { class: "dir", text: "host → app" })),
                h("pre", { class: "io", html: highlightJson(c.mcpResult?.structuredContent ?? null) }),
                h("div", { class: "io-label" }, "MCP App messages", h("span", { class: "dir", text: c.ui.resourceUri })),
                c.appLog,
              ],
            ),
          )
        : h("div", { class: "log-none", text: "Claude answered without calling any tools." }),
    ),
  );
  turnLog.prepend(entry);
}

// ── Sending ─────────────────────────────────────────────────────
async function send(text, { via } = {}) {
  if (busy || !text.trim()) return;
  busy = true;
  welcome.hidden = true;
  if (!via) input.value = "";
  autosize();
  updateSend();

  // MCP Apps: attach any context apps shared since the last message
  const contextEntries = [...pendingContext.entries()];
  const contextSent = contextEntries.map(([, c]) => c);

  const turn = h("article", { class: "turn" }, userMessage(text, via));
  const { row, body } = assistantShell();
  const dots = typingDots();
  body.append(dots);
  turn.append(row);
  thread.append(turn);
  activeTurn = { body, dots }; // Elicitation: a server's question shows up inside this reply
  scrollToBottom();

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, appContext: contextSent.map(({ source, text }) => ({ source, text })) }),
    });
    const data = await res.json().catch(() => ({ error: `Unexpected response (${res.status})` }));
    dots.remove();
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
    // Delivered — drop the context we sent (unless the app updated it again meanwhile)
    for (const [id, c] of contextEntries) if (pendingContext.get(id) === c) pendingContext.delete(id);
    renderContextPill();
    renderEvents(body, data.events);
    logTurn(text, data.events, data.stats, contextSent, data.taskUpdates ?? []);
  } catch (err) {
    dots.remove();
    const msg = err instanceof TypeError ? "Couldn't reach the chatbot server. Is it running?" : err.message;
    body.append(errorCard(msg, () => { turn.remove(); busy = false; send(text, { via }); }));
  } finally {
    activeTurn = null;
    busy = false;
    updateSend();
    scrollToBottom();
    input.focus();
  }
}

// ── Composer behaviour ──────────────────────────────────────────
function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
}
const updateSend = () => (sendBtn.disabled = busy || !input.value.trim());

input.addEventListener("input", () => { autosize(); updateSend(); });
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(input.value);
  }
});
composer.addEventListener("submit", (e) => { e.preventDefault(); send(input.value); });
welcome.addEventListener("click", (e) => {
  const card = e.target.closest("button.suggestion");
  if (card?.dataset.prompt) send(card.dataset.prompt);
});

// ── New chat ────────────────────────────────────────────────────
$("#new-chat").addEventListener("click", () => newChat());

async function newChat() {
  if (busy) return;
  await teardownApps(); // give live MCP Apps a chance to clean up (ui/resource-teardown)
  pendingContext.clear();
  await fetch("/api/reset", { method: "POST" }).catch(() => {}); // also cancels running tasks
  for (const m of [taskState, taskViews, taskSlots, pendingTaskAsks]) m.clear();
  tasksQueuedForClaude = new Set();
  renderContextPill();
  for (const t of thread.querySelectorAll(".turn")) t.remove();
  welcome.hidden = false;
  turnLog.replaceChildren();
  activityEmpty.hidden = false;
  turnNo = 0;
  totalCalls = 0;
  activityCount.textContent = "0";
  input.focus();
}

// ── Panel toggle + tabs ─────────────────────────────────────────
const narrow = window.matchMedia("(max-width: 1100px)");
function setPanel(open) {
  app.classList.toggle("panel-closed", !open);
  $("#toggle-panel").setAttribute("aria-pressed", String(open));
  if (!narrow.matches) localStorage.setItem("panel-open", open ? "1" : "0");
}
setPanel(narrow.matches ? false : localStorage.getItem("panel-open") !== "0");
$("#toggle-panel").addEventListener("click", () => setPanel(app.classList.contains("panel-closed")));
$("#close-panel").addEventListener("click", () => setPanel(false));
$("#scrim").addEventListener("click", () => setPanel(false));
narrow.addEventListener("change", (e) => setPanel(!e.matches && localStorage.getItem("panel-open") !== "0"));

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll(".tab")) {
      const on = t === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
      $(`#tab-${t.dataset.tab}`).hidden = !on;
    }
  });
}

// ── Go ──────────────────────────────────────────────────────────
// The page starts empty, so start the server-side conversation + order empty too
// (otherwise a refresh would leave Claude remembering a chat you can't see).
fetch("/api/reset", { method: "POST" }).catch(() => {});
renderNav();
renderWelcome();
listenForServerEvents(); // Elicitation: servers' questions (elicitation) arrive here
loadStatus();
input.focus();
