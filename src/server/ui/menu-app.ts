// The MCP App ("View") — runs INSIDE the host's sandboxed iframe.
//
// MCP Apps, host → app:
//   app.connect()            handshake with the host over postMessage (ui/initialize)
//   ontoolinput / ontoolresult  receive the get_menu call's arguments and result → render
//   onhostcontextchanged     theme / style updates from the host
//
// MCP Apps, app → host → server / model:
//   app.callServerTool()     run add_to_order / get_order on OUR server — no model round trip
//   app.updateModelContext() quietly tell the model what changed (sent with the next user message)
//   app.sendMessage()        post a message into the chat as the user (starts a model turn)
//
// This file is bundled (with the ext-apps SDK) into menu.html by build.ts.

import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type { Category, MenuItem, Milk, OrderLine, Size } from "../menu.js";

interface MenuData {
  category: Category | null;
  items: MenuItem[];
  pricing: { sizes: Record<Size, number>; milks: Record<Milk, number>; extraShot: number };
}
interface Order {
  lines: OrderLine[];
  total: number;
}
type CallResult = Awaited<ReturnType<App["callServerTool"]>>;

const TABS: Array<{ id: Category | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "hot", label: "Hot" },
  { id: "iced", label: "Iced" },
  { id: "tea", label: "Tea" },
  { id: "pastry", label: "Pastries" },
];
const CATEGORY_LABEL: Record<Category, string> = { hot: "Hot", iced: "Iced", tea: "Tea", pastry: "Pastry" };
const SIZES: Size[] = ["small", "medium", "large"];
const MILKS: Milk[] = ["whole", "skim", "oat", "almond", "none"];
const MILK_LABEL: Record<Milk, string> = { whole: "Whole", skim: "Skim", oat: "Oat", almond: "Almond", none: "No milk" };
const MAX_SHOTS = 4;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const money = (n: number) => `$${n.toFixed(2)}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ── State ───────────────────────────────────────────────────────
let data: MenuData | undefined;
let filter: Category | "all" = "all";
let order: Order = { lines: [], total: 0 };
let selected: MenuItem | null = null;
let opts = { size: "small" as Size, milk: "whole" as Milk, shots: 0 };
let adding = false;

// ── Small DOM helper ────────────────────────────────────────────
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string>> = {},
  ...children: Array<Node | string | null | false | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function priceFor(item: MenuItem): number {
  if (!item.customizable || !data) return item.basePrice;
  const { sizes, milks, extraShot } = data.pricing;
  return Math.round((item.basePrice + sizes[opts.size] + milks[opts.milk] + opts.shots * extraShot) * 100) / 100;
}

function describeLine(l: OrderLine): string {
  if (!l.size) return l.name;
  const extras = [`${l.milk === "none" ? "no" : l.milk} milk`, l.extraShots ? `+${l.extraShots} shot${l.extraShots > 1 ? "s" : ""}` : ""].filter(Boolean);
  return `${cap(l.size)} ${l.name} (${extras.join(", ")})`;
}

const resultText = (r: CallResult) =>
  (r.content ?? []).map((c) => ("text" in c ? (c as { text: string }).text : "")).join("\n").trim();

// ── Grid view ───────────────────────────────────────────────────
function renderTabs() {
  const tabs = $("tabs");
  tabs.replaceChildren();
  if (!data) return;
  for (const t of TABS) {
    const n = t.id === "all" ? data.items.length : data.items.filter((i) => i.category === t.id).length;
    if (n === 0) continue;
    const b = el("button", { class: "tab", role: "tab", "aria-selected": String(filter === t.id) }, t.label, el("span", { class: "n", text: String(n) }));
    b.addEventListener("click", () => {
      filter = t.id;
      renderGrid();
    });
    tabs.append(b);
  }
}

function card(item: MenuItem, i: number) {
  const price = el("span", { class: "price" }, item.customizable && el("small", { text: "from" }), money(item.basePrice));
  const c = el(
    "button",
    { class: `card ${item.category}`, type: "button", "aria-label": `${item.name}, ${money(item.basePrice)}. ${item.customizable ? "Customize" : "Add"}` },
    el("div", { class: "poster" }, el("span", { class: "cat", text: CATEGORY_LABEL[item.category] }), el("span", { class: "emoji", text: item.emoji })),
    el(
      "div",
      { class: "info" },
      el("h2", { text: item.name }),
      el("p", { text: item.description }),
      el("div", { class: "meta" }, price, el("span", { class: "add-hint", text: item.customizable ? "Customize →" : "Add →" })),
    ),
  );
  c.style.setProperty("--i", String(i));
  c.addEventListener("click", () => openDetail(item));
  return c;
}

function renderPricing() {
  const p = $("pricing");
  if (!data || selected || !data.items.some((i) => i.customizable)) {
    p.hidden = true;
    return;
  }
  const { sizes, milks, extraShot } = data.pricing;
  const extraMilks = MILKS.filter((m) => milks[m] > 0);
  const part = (label: string, text: string) => el("span", {}, el("b", { text: label }), ` ${text}`);
  p.replaceChildren(
    part("Sizes", `medium +${money(sizes.medium)} · large +${money(sizes.large)}`),
    part("Milk", `${extraMilks.join(" / ")} +${money(milks[extraMilks[0]] ?? 0)}`),
    part("Extra shot", `+${money(extraShot)}`),
  );
  p.hidden = false;
}

function renderGrid() {
  if (!data) return;
  const items = filter === "all" ? data.items : data.items.filter((i) => i.category === filter);
  $("count").textContent = `${items.length} item${items.length === 1 ? "" : "s"}`;
  renderTabs();
  $("grid").replaceChildren(...items.map(card));
  renderPricing();
  $("root").setAttribute("aria-busy", "false");
}

// ── Customize panel ─────────────────────────────────────────────
function openDetail(item: MenuItem) {
  selected = item;
  opts = { size: "small", milk: "whole", shots: 0 };
  $("grid-view").hidden = true;
  $("tabs").hidden = true;
  $("detail-view").hidden = false;
  renderDetail();
  renderPricing();
  $("detail-view").querySelector<HTMLButtonElement>(".add")?.focus();
}

function closeDetail() {
  selected = null;
  $("detail-view").hidden = true;
  $("detail-view").replaceChildren();
  $("grid-view").hidden = false;
  $("tabs").hidden = false;
  renderPricing();
}

function choiceGroup<T extends string>(legend: string, values: T[], current: T, label: (v: T) => string, extra: (v: T) => number, onPick: (v: T) => void) {
  return el(
    "fieldset",
    { class: "opt" },
    el("legend", { text: legend }),
    el(
      "div",
      { class: "choices" },
      ...values.map((v) => {
        const b = el("button", { class: "choice", type: "button", "aria-pressed": String(v === current) }, label(v), extra(v) > 0 && el("small", { text: `+${money(extra(v))}` }));
        b.addEventListener("click", () => {
          onPick(v);
          renderDetail();
        });
        return b;
      }),
    ),
  );
}

function renderDetail() {
  if (!selected || !data) return;
  const item = selected;
  const { sizes, milks, extraShot } = data.pricing;

  const back = el("button", { class: "link", type: "button", text: "← Back to menu" });
  back.addEventListener("click", closeDetail);

  const options: HTMLElement[] = [];
  if (item.customizable) {
    options.push(
      choiceGroup("Size", SIZES, opts.size, cap, (v) => sizes[v], (v) => (opts.size = v)),
      choiceGroup("Milk", MILKS, opts.milk, (v) => MILK_LABEL[v], (v) => milks[v], (v) => (opts.milk = v)),
    );
    const minus = el("button", { type: "button", "aria-label": "Fewer shots", text: "−" }) as HTMLButtonElement;
    const plus = el("button", { type: "button", "aria-label": "More shots", text: "+" }) as HTMLButtonElement;
    minus.disabled = opts.shots === 0;
    plus.disabled = opts.shots === MAX_SHOTS;
    minus.addEventListener("click", () => { opts.shots--; renderDetail(); });
    plus.addEventListener("click", () => { opts.shots++; renderDetail(); });
    options.push(
      el(
        "fieldset",
        { class: "opt" },
        el("legend", { text: "Extra espresso shots" }),
        el("div", { class: "opt-row" }, el("div", { class: "stepper" }, minus, el("output", { text: String(opts.shots) }), plus), el("span", { class: "hint", text: `+${money(extraShot)} each` })),
      ),
    );
  }

  const add = el("button", { class: "btn primary add", type: "button", text: adding ? "Adding…" : "Add to order" }) as HTMLButtonElement;
  add.disabled = adding;
  add.addEventListener("click", addSelected);

  $("detail-view").replaceChildren(
    el(
      "div",
      { class: "detail" },
      back,
      el(
        "div",
        { class: "detail-body" },
        el("div", { class: `detail-poster ${item.category}` }, el("span", { class: "cat", text: CATEGORY_LABEL[item.category] }), el("span", { class: "emoji", text: item.emoji })),
        el(
          "div",
          { class: "detail-main" },
          el("div", {}, el("h2", { text: item.name }), el("p", { text: item.description })),
          ...options,
          el("p", { class: "detail-error", id: "detail-error", hidden: "" }),
          el("div", { class: "detail-foot" }, el("div", { class: "detail-price" }, el("small", { text: "Price" }), el("b", { text: money(priceFor(item)) })), add),
        ),
      ),
    ),
  );
}

// ── Cart + toast ────────────────────────────────────────────────
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(text: string) {
  const t = $("toast");
  t.textContent = `✓ ${text}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}

function renderCart() {
  const n = order.lines.length;
  $("cart").hidden = n === 0;
  if (n === 0) return;
  $("cart-count").textContent = `Your order · ${n} item${n === 1 ? "" : "s"}`;
  $("cart-items").textContent = order.lines.map((l) => l.name).join(", ");
  $("cart-total").textContent = money(order.total);
}

// ── MCP Apps: talking back to the host ────────────────────────────

/** callServerTool → host → OUR MCP server. No model involved. */
async function addSelected() {
  if (!selected || adding) return;
  const item = selected;
  adding = true;
  renderDetail();
  try {
    const args = item.customizable
      ? { item_id: item.id, size: opts.size, milk: opts.milk, extra_shots: opts.shots }
      : { item_id: item.id };
    const result = await app.callServerTool({ name: "add_to_order", arguments: args });
    if (result.isError) throw new Error(resultText(result) || "The server rejected this item.");

    const { added, order: updated } = result.structuredContent as { added: OrderLine; order: Order };
    order = updated;
    adding = false;
    closeDetail();
    renderCart();
    toast(`Added ${describeLine(added)} · ${money(added.price)}`);
    await shareOrderWithModel(added);
  } catch (err) {
    adding = false;
    renderDetail();
    const e = $("detail-error");
    e.textContent = `Couldn't add this item: ${(err as Error).message}`;
    e.hidden = false;
  }
}

/** Pull the current order (it may have been changed through the chat too). */
async function refreshOrder() {
  try {
    const result = await app.callServerTool({ name: "get_order", arguments: {} });
    const sc = result.structuredContent as { order?: Order } | undefined;
    if (sc?.order) {
      order = sc.order;
      renderCart();
    }
  } catch {
    /* non-fatal: the cart just stays hidden */
  }
}

/** updateModelContext → the host holds this and gives it to the model with the next user message. */
function shareOrderWithModel(added?: OrderLine) {
  const lines = order.lines.map((l) => `- ${describeLine(l)} — ${money(l.price)}`).join("\n");
  const text =
    `The customer is using the interactive menu.` +
    (added ? ` They just added ${describeLine(added)} (${money(added.price)}) by clicking in the menu, not through chat.` : "") +
    `\nCurrent order (${order.lines.length} item${order.lines.length === 1 ? "" : "s"}, total ${money(order.total)}):\n${lines || "- (empty)"}`;
  return app.updateModelContext({ content: [{ type: "text", text }], structuredContent: { order } }).catch(() => {});
}

/** sendMessage → posts into the chat as the user, which starts a model turn. */
async function checkout() {
  const btn = $<HTMLButtonElement>("checkout");
  btn.disabled = true;
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: "I'm ready to check out. Please confirm my order." }],
    });
    if (res.isError) toast("The barista is busy — try again in a moment");
  } finally {
    setTimeout(() => (btn.disabled = false), 1500);
  }
}

// ── Notices + theming ───────────────────────────────────────────
function showNotice(title: string, detail: string) {
  $("grid").replaceChildren(el("div", { class: "notice" }, el("b", { text: title }), detail));
  $("count").textContent = "";
  $("root").setAttribute("aria-busy", "false");
}

type HostContext = ReturnType<App["getHostContext"]>;
function applyHostContext(ctx: HostContext) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

// ── Wire up the App ─────────────────────────────────────────────
// Register handlers BEFORE connect(): the host may send tool data right after the handshake.
const app = new App({ name: "MCP Beans Menu", version: "1.1.0" });

app.ontoolinput = ({ arguments: args }) => {
  const c = args?.category as Category | undefined;
  if (c) filter = c;
};

app.ontoolresult = (result) => {
  if (result.isError || !result.structuredContent) {
    showNotice("Couldn't load the menu", resultText(result) || "The tool returned no data.");
    return;
  }
  data = result.structuredContent as unknown as MenuData;
  filter = data.category ?? "all";
  renderGrid();
  void refreshOrder();
};

app.ontoolcancelled = () => showNotice("Menu request cancelled", "Ask again to see the menu.");
app.onhostcontextchanged = (ctx) => applyHostContext(ctx);

$("checkout").addEventListener("click", checkout);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && selected) closeDetail();
});

async function main() {
  await app.connect(); // defaults to postMessage with window.parent
  applyHostContext(app.getHostContext());
}

main().catch((err) => showNotice("Couldn't connect to the host", String(err)));
