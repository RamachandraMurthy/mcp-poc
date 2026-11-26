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

function renderMarkdown(text) {
  const el = h("div", { class: "md" });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text));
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

// ── Greeting ────────────────────────────────────────────────────
const hour = new Date().getHours();
$("#greeting").textContent = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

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
      $(".status-text", status).textContent = "No API key — add it to .env";
    } else {
      status.className = "status ok";
      $(".status-text", status).textContent = `${servers.join(", ")} · ${plural(s.tools.length, "tool")}`;
    }
    status.title = "Connected MCP servers";
    renderServers(servers, s.tools);
  } catch {
    status.className = "status err";
    $(".status-text", status).textContent = "Chatbot server unreachable";
  }
}

function renderServers(servers, tools) {
  const root = $("#servers");
  root.replaceChildren();
  for (const name of servers) {
    const own = tools.filter((t) => t.server === name);
    root.append(
      h("div", { class: "server-card" },
        h("div", { class: "server-head" },
          h("div", { class: "server-name" }, h("span", { class: "dot" }), name),
          h("div", { class: "server-meta", text: `stdio · ${plural(own.length, "tool")}${own.some((t) => t.ui) ? " · MCP Apps" : ""}` }),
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
      ),
      h("p", {
        class: "explain",
        text: "The host fetched these with tools/list when it started, then handed them to Claude as tool definitions. Highlighted parameters are required. Tools marked UI declare an MCP App (_meta.ui.resourceUri) that the host renders with their result.",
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
  pill.hidden = sources.length === 0;
  if (!sources.length) return;
  pill.replaceChildren(
    icon("app"),
    h("span", {}, h("b", { text: sources.join(", ") }), " shared an update — Claude will see it with your next message"),
  );
  pill.title = [...pendingContext.values()].map((c) => c.text).join("\n\n");
}

/** Inspector entry for a tool call the APP made (no Claude involved) */
function logAppCall({ appName, server, name, input, result, ms }) {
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
          serverTools: {}, // Step 3: the app may call tools on its own server
          updateModelContext: { text: {}, structuredContent: {} }, // Step 3: the app may share context
          message: { text: {} }, // Step 3: the app may post a chat message
        },
        { hostContext: hostContext(call) },
      );
      const appId = `app-${++appSeq}`;
      const appName = toolsByName.get(call.name)?.title ?? call.name;

      // Step 3a — the app calls a server tool. We forward it to our backend, which checks
      // the tool belongs to THIS app's server. No Claude call happens here.
      bridge.oncalltool = async ({ name, arguments: args }) => {
        const r = await fetch("/api/app-tool-call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ server: call.server, name, arguments: args ?? {} }),
        });
        const { result, ms } = await r.json();
        logAppCall({ appName, server: call.server, name, input: args, result, ms });
        return result;
      };

      // Step 3b — the app shares context. Hold it; it rides along with the next user message.
      // Only the latest update per app is kept (that's the spec's semantics).
      bridge.onupdatemodelcontext = async ({ content, structuredContent }) => {
        const text = textOf(content) || (structuredContent ? JSON.stringify(structuredContent) : "");
        if (text) pendingContext.set(appId, { appName, source: `${call.server} · ${call.name}`, text });
        else pendingContext.delete(appId);
        renderContextPill();
        return {};
      };

      // Step 3c — the app posts a message into the chat as the user.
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
function logTurn(text, events, stats, contextSent = []) {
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
      h("div", { class: "stats" },
        h("span", { class: "stat", title: "Round trips from the host to the Claude API" }, h("b", { text: String(stats.claudeCalls) }), ` Claude ${stats.claudeCalls === 1 ? "call" : "calls"}`),
        h("span", { class: "stat", title: "MCP tools/call requests" }, h("b", { text: String(calls.length) }), ` MCP ${calls.length === 1 ? "call" : "calls"}`),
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
                h("span", { class: "srv", text: c.server }),
                h("span", { class: "ms", text: fmtMs(c.ms) }),
                icon("chevron", "chev"),
              ),
              h("div", { class: "io-label" }, "Arguments", h("span", { class: "dir", text: "host → server" })),
              h("pre", { class: "io", html: highlightJson(c.input) }),
              h("div", { class: "io-label" }, c.isError ? "Error" : c.ui ? "Text for Claude" : "Result", h("span", { class: "dir", text: c.ui ? "host → Claude" : "server → host" })),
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
    logTurn(text, data.events, data.stats, contextSent);
  } catch (err) {
    dots.remove();
    const msg = err instanceof TypeError ? "Couldn't reach the chatbot server. Is it running?" : err.message;
    body.append(errorCard(msg, () => { turn.remove(); busy = false; send(text, { via }); }));
  } finally {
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
$("#suggestions").addEventListener("click", (e) => {
  const card = e.target.closest(".suggestion");
  if (card) send(card.dataset.prompt);
});

// ── New chat ────────────────────────────────────────────────────
$("#new-chat").addEventListener("click", async () => {
  if (busy) return;
  await teardownApps(); // give live MCP Apps a chance to clean up (ui/resource-teardown)
  pendingContext.clear();
  renderContextPill();
  await fetch("/api/reset", { method: "POST" }).catch(() => {});
  for (const t of thread.querySelectorAll(".turn")) t.remove();
  welcome.hidden = false;
  turnLog.replaceChildren();
  activityEmpty.hidden = false;
  turnNo = 0;
  totalCalls = 0;
  activityCount.textContent = "0";
  input.focus();
});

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
loadStatus();
input.focus();
