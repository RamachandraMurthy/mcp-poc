// VERSION 2 — the same coffee shop, now an MCP App.
//
// Diff this file against server-v1.ts — the changes are deliberately small:
//   1. get_menu is registered with registerAppTool and points at a UI resource
//      via _meta.ui.resourceUri
//   2. get_menu returns structuredContent (data for the UI) plus a short text
//      summary (for the model)
//   3. a new ui:// resource serves the HTML that renders the menu
//   4. (Step 3) add_to_order and get_order ALSO return structuredContent, so the
//      menu app can call them and read the order without parsing text. They stay
//      plain tools — no UI of their own.
// clear_order and menu.ts are unchanged.
//
// STEP 4 — moved to the v2 SDK (@modelcontextprotocol/server, spec 2026-07-28):
//   a. imports come from @modelcontextprotocol/server (+ /stdio) instead of @modelcontextprotocol/sdk
//   b. input schemas are full z.object(...) schemas (raw { field: z.x() } shapes are deprecated)
//   c. the server is built by a FACTORY and served with serveStdio(): the client's first
//      message decides the era — `server/discover` (2026-07-28, stateless) or the old
//      `initialize` handshake (2025) — and the same tools serve both
//   d. there's no `initialize` any more on the modern era, so "does this host render
//      MCP Apps?" is answered PER REQUEST, from the capabilities the client attaches
//      to every call (ctx.mcpReq.envelope), instead of once in oninitialized
// The tools themselves — names, schemas, results — are unchanged.
//
// STEP 5 — Elicitation: a tool can ask the USER a question mid-call.
//   On 2026-07-28 this is a "multi round-trip request" (MRTR): instead of a result, the tool
//   returns `inputRequired({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`.
//   The host shows the user a form, then RETRIES the same tools/call with the answers in
//   `inputResponses`. The server keeps no memory between the two rounds — anything it needs
//   to remember rides along in `requestState` (signed, because it comes back via the client).
//   • add_to_order — asks "which milk?" when a milk drink is ordered without one
//   • checkout     — NEW tool: asks for a name for the cup, a pickup time and a final confirmation
//   If the host didn't declare the elicitation capability, both fall back to plain text for Claude.
//
// STEP 6 — Tasks: long-running work that outlives the request (see tasks.ts for the runtime).
//   A tool returns `{ resultType: "task", taskId, … }` straight away and keeps working in the
//   background; the host polls tasks/get, answers questions with tasks/update, and can tasks/cancel.
//   • checkout             — after the confirmation form, the order is brewed as a task, drink by drink.
//                            Mid-brew it can ask the customer something: we've run out of oat milk!
//   • place_catering_order — NEW: a big batch that takes a while; a good one to cancel midway
//   Only hosts that declared io.modelcontextprotocol/tasks on the request get a task. Others get the
//   old immediate result from checkout, and an explanation from place_catering_order.

import { randomBytes, randomInt } from "node:crypto";
import {
  McpServer,
  PROTOCOL_VERSION_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  acceptedContent,
  inputResponse,
  createRequestStateCodec,
  type ClientCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerAppTool, registerAppResource, getUiCapability, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  MENU,
  SIZE_UPCHARGE,
  MILK_UPCHARGE,
  SHOT_PRICE,
  findItem,
  takesMilk,
  priceFor,
  addToOrder,
  getOrder,
  clearOrder,
  describeLine,
  type Milk,
  type OrderLine,
  type Size,
} from "./menu.js";
import { buildMenuAppHtml } from "./ui/build.js";
import { TaskStore, clientSupportsTasks, type TaskWork } from "./tasks.js";

const MENU_UI_URI = "ui://coffee-shop/menu.html";

/** The capabilities the client sent: per request on 2026-07-28, or once at initialize on the 2025 era. */
function clientCaps(server: McpServer, ctx: ServerContext): ClientCapabilities | undefined {
  // The envelope holds the reserved _meta keys, e.g. "io.modelcontextprotocol/clientCapabilities"
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  return (envelope[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined) ?? server.server.getClientCapabilities();
}

/** STEP 4: which protocol era + host capabilities came with THIS request. */
function describeCaller(server: McpServer, ctx: ServerContext): string {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const version = envelope[PROTOCOL_VERSION_META_KEY] as string | undefined;
  const ui = getUiCapability(clientCaps(server, ctx))?.mimeTypes?.includes(RESOURCE_MIME_TYPE);
  const era = version ? `${version} (per-request envelope)` : "2025 era (initialize handshake)";
  return `${era} · MCP Apps ${ui ? "supported" : "NOT supported"}`;
}

/** STEP 5: may we ask this client's user a question with a form? (an empty `elicitation: {}` means form mode) */
function canAskUser(server: McpServer, ctx: ServerContext): boolean {
  return clientCaps(server, ctx)?.elicitation != null;
}

const money = (n: number) => `$${n.toFixed(2)}`;

// ── STEP 5: the forms (requestedSchema) ───────────────────────────
// Elicitation schemas are deliberately simple: one flat object of strings, numbers,
// booleans and enums. We write the wire JSON by hand so you can see exactly what's sent,
// and keep a matching zod schema to validate the answer when it comes back.
const MILK_CHOICES: Milk[] = ["whole", "skim", "oat", "almond", "none"];
const MILK_TITLES: Record<Milk, string> = { whole: "Whole", skim: "Skim", oat: "Oat", almond: "Almond", none: "No milk" };

const milkForm = {
  type: "object" as const,
  properties: {
    milk: {
      type: "string" as const,
      title: "Milk",
      oneOf: MILK_CHOICES.map((m) => ({ const: m, title: MILK_UPCHARGE[m] ? `${MILK_TITLES[m]} (+${money(MILK_UPCHARGE[m])})` : MILK_TITLES[m] })),
      default: "whole",
    },
  },
  required: ["milk"],
};
const MilkAnswer = z.object({ milk: z.enum(["whole", "skim", "oat", "almond", "none"]) });

// (an array, not an object: JS would list number-like keys such as "15" before "now")
const PICKUP_OPTIONS = [
  { const: "now", title: "As soon as it's ready" },
  { const: "15", title: "In 15 minutes" },
  { const: "30", title: "In 30 minutes" },
] as const;
const PICKUP_TITLES = Object.fromEntries(PICKUP_OPTIONS.map((o) => [o.const, o.title])) as Record<"now" | "15" | "30", string>;
const checkoutForm = (total: number) => ({
  type: "object" as const,
  properties: {
    name: { type: "string" as const, title: "Name for the cup", description: "We'll call this out at the counter", minLength: 1, maxLength: 30 },
    pickup: {
      type: "string" as const,
      title: "Pickup",
      oneOf: PICKUP_OPTIONS.map((o) => ({ ...o })),
      default: "now",
    },
    confirm: { type: "boolean" as const, title: `Place my order and pay ${money(total)}`, default: false },
  },
  required: ["name", "pickup", "confirm"],
});
const CheckoutAnswer = z.object({
  name: z.string().trim().min(1).max(30),
  pickup: z.enum(["now", "15", "30"]),
  confirm: z.boolean(),
});

// requestState: what checkout needs to remember between round 1 (ask) and round 2 (answer).
// It travels through the client, so it's HMAC-signed. The key is per process here; with several
// server instances behind a load balancer, they'd all load the same key (e.g. from an env var).
interface CheckoutState {
  total: number;
  lines: number;
}
const stateCodec = createRequestStateCodec<CheckoutState>({ key: randomBytes(32), ttlSeconds: 600 });

// ── STEP 6: the background work ────────────────────────────────
// One store for the whole process: serveStdio may build more than one server instance from the
// factory, and tasks/get must find a task whichever instance created it.
const tasks = new TaskStore({ ttlMs: 30 * 60_000, pollIntervalMs: 1000 });

const sizeLabel = (l: OrderLine) => (l.size ? `${l.size[0].toUpperCase()}${l.size.slice(1)} ${l.name}` : l.name);

/** What happens at the bar for one drink, before the milk */
function firstStep(l: OrderLine): string {
  switch (l.itemId) {
    case "chai":
      return `Brewing spiced chai for your ${sizeLabel(l)}`;
    case "matcha":
      return `Whisking matcha for your ${sizeLabel(l)}`;
    case "cold-brew":
      return `Pouring your ${sizeLabel(l)} over ice`;
    default: {
      const shots = 1 + (l.extraShots ?? 0);
      return `Pulling ${shots === 1 ? "a shot" : `${shots} shots`} for your ${sizeLabel(l)}`;
    }
  }
}

// We're out of oat milk today: any oat drink makes the task stop and ask
const OAT_SWAP: Milk[] = ["almond", "whole", "skim"];
const oatSwapForm = (l: OrderLine) => ({
  type: "object" as const,
  properties: {
    swap: {
      type: "string" as const,
      title: "Instead of oat milk",
      oneOf: [
        ...OAT_SWAP.map((m) => {
          const diff = MILK_UPCHARGE[m] - MILK_UPCHARGE.oat;
          return { const: m, title: `${MILK_TITLES[m]}${diff < 0 ? ` (refund ${money(-diff)})` : " (same price)"}` };
        }),
        { const: "skip", title: `Leave it out (refund ${money(l.price)})` },
      ],
      default: "almond",
    },
  },
  required: ["swap"],
});
const OatSwapAnswer = z.object({ swap: z.enum(["almond", "whole", "skim", "skip"]) });

interface PlacedOrder {
  orderNo: string;
  name: string;
  pickup: string;
  total: number;
  lines: OrderLine[];
}

/** Brew an order, one drink at a time. Runs inside a task: progress() is what the host shows. */
async function brewOrder(t: TaskWork, placed: PlacedOrder) {
  const made: OrderLine[] = [];
  const changes: string[] = [];
  let refund = 0;
  await t.sleep(1200); // "Order placed" stays up for a moment

  for (const [i, original] of placed.lines.entries()) {
    const line = { ...original };
    const item = findItem(line.itemId);
    if (!item?.customizable) {
      t.progress(`Warming your ${line.name}`);
      await t.sleep(2000);
      made.push(line);
      continue;
    }
    t.progress(firstStep(line));
    await t.sleep(2200);

    if (line.milk === "oat") {
      // Pause the task and ask the customer. Only this task waits; the chat carries on.
      const answer = await t.ask(`oat-swap-${i + 1}`, {
        message: `Sorry, we just ran out of oat milk! What should we use in your ${sizeLabel(line)}?`,
        requestedSchema: oatSwapForm(line),
      });
      const choice = answer.action === "accept" ? OatSwapAnswer.safeParse(answer.content).data?.swap : undefined;
      if (!choice || choice === "skip") {
        refund += line.price;
        changes.push(`left out the ${sizeLabel(line)} (${choice ? "customer's choice" : "no answer"}), refunded ${money(line.price)}`);
        continue;
      }
      const newPrice = priceFor(item, line.size as Size, choice, line.extraShots);
      if (newPrice < line.price) refund += line.price - newPrice;
      changes.push(`${sizeLabel(line)}: oat → ${choice} milk${newPrice < line.price ? `, refunded ${money(line.price - newPrice)}` : ""}`);
      Object.assign(line, { milk: choice, price: newPrice });
    }

    if (line.milk && line.milk !== "none" && line.itemId !== "cold-brew") {
      t.progress(`Steaming ${line.milk} milk for your ${sizeLabel(line)}`);
      await t.sleep(2000);
    }
    made.push(line);
  }

  t.progress(`Calling out "${placed.name}" at the counter`);
  await t.sleep(900);

  refund = Math.round(refund * 100) / 100;
  const paid = Math.round((placed.total - refund) * 100) / 100;
  const ready = { ...placed, lines: made, changes, refund, paid };
  const list = made.map((l) => `• ${describeLine(l)}`).join("\n");
  return {
    content: [
      {
        type: "text" as const,
        text:
          (made.length
            ? `Order ${placed.orderNo} for ${placed.name} is ready at the counter (pickup: ${placed.pickup.toLowerCase()}).\n${list}`
            : `Order ${placed.orderNo}: nothing left to make.`) +
          (changes.length ? `\nChanges: ${changes.join("; ")}.` : "") +
          `\nCharged ${money(paid)}${refund ? ` (refunded ${money(refund)})` : ""}.`,
      },
    ],
    structuredContent: { ready },
  };
}

function buildServer(): McpServer {
  const server = new McpServer(
    { name: "coffee-shop-v2", version: "2.3.0" },
    {
      requestState: { verify: stateCodec.verify }, // STEP 5: reject tampered/expired requestState
      capabilities: TaskStore.capability, // STEP 6: advertise the tasks extension in server/discover
    },
  );
  tasks.attach(server); // STEP 6: tasks/get, tasks/update, tasks/cancel

  // ── The UI resource ─────────────────────────────────────────────
  // A ui:// resource whose content is a single, self-contained HTML document.
  // The host reads it (resources/read) and renders it in a sandboxed iframe.
  registerAppResource(
    server,
    "Coffee Menu",
    MENU_UI_URI,
    { description: "Interactive menu card grid", mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: MENU_UI_URI,
          mimeType: RESOURCE_MIME_TYPE, // "text/html;profile=mcp-app"
          text: await buildMenuAppHtml(),
          _meta: {
            ui: {
              csp: {}, // no external network or assets needed — everything is inline
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  // ── Tool 1: get_menu — an app tool ──────────────────────────────
  registerAppTool(
    server,
    "get_menu",
    {
      title: "Get Menu",
      description: "Show the coffee shop menu to the customer as an interactive card grid, optionally filtered by category.",
      inputSchema: z.object({
        category: z.enum(["hot", "iced", "tea", "pastry"]).optional().describe("Only show this category"),
      }),
      _meta: { ui: { resourceUri: MENU_UI_URI } }, // ← the one line that links tool → UI
    },
    async ({ category }, ctx) => {
      console.error(`☕ get_menu · ${describeCaller(server, ctx)}`);
      const items = category ? MENU.filter((m) => m.category === category) : MENU;
      return {
        // For the MODEL: short, factual, and tells it the customer can already see the menu.
        content: [
          {
            type: "text",
            text:
              `The menu (${items.length} items${category ? `, category: ${category}` : ""}) is now displayed to the customer ` +
              `as interactive cards — don't repeat it. For reference: ` +
              items.map((m) => `${m.name} [id: ${m.id}] $${m.basePrice.toFixed(2)}`).join("; ") +
              `. Drinks are customizable (size, milk, extra shots).`,
          },
        ],
        // For the UI: the full data, typed and ready to render.
        structuredContent: {
          category: category ?? null,
          items,
          pricing: { sizes: SIZE_UPCHARGE, milks: MILK_UPCHARGE, extraShot: SHOT_PRICE },
        },
      };
    },
  );

  // ── Tool 2: add_to_order (+ structuredContent for app callers) ──
  server.registerTool(
    "add_to_order",
    {
      title: "Add to Order",
      description:
        "Add a menu item to the current order, with optional customizations for drinks. " +
        "If the customer didn't say which milk they want, leave `milk` out: the shop asks them directly.",
      inputSchema: z.object({
        item_id: z.string().describe(`The menu item id: ${MENU.map((m) => m.id).join(", ")}`),
        size: z.enum(["small", "medium", "large"]).optional(),
        milk: z.enum(["whole", "skim", "oat", "almond", "none"]).optional(),
        extra_shots: z.number().int().min(0).max(4).optional(),
      }),
    },
    async ({ item_id, size, milk, extra_shots }, ctx) => {
      const item = findItem(item_id);
      if (!item) {
        return { isError: true, content: [{ type: "text", text: `No menu item with id '${item_id}'.` }] };
      }

      // STEP 5: a milk drink with no milk chosen → ask the customer (not the model)
      let note = "";
      if (takesMilk(item) && !milk && canAskUser(server, ctx)) {
        const answer = inputResponse(ctx.mcpReq.inputResponses, "milk");
        if (answer.kind === "missing") {
          // ROUND 1 — no answer yet: ask. The host will retry this same call with the answer.
          console.error(`☕ add_to_order(${item.id}) → input_required: which milk?`);
          return inputRequired({
            inputRequests: {
              milk: inputRequired.elicit({
                message: `Which milk would you like in your ${size ? `${size} ` : ""}${item.name}?`,
                requestedSchema: milkForm,
              }),
            },
          });
        }
        // ROUND 2 — the retry carries the customer's answer
        if (answer.kind === "elicit" && answer.action === "cancel") {
          return { content: [{ type: "text", text: `The customer cancelled — ${item.name} was NOT added.` }] };
        }
        const chosen = acceptedContent(ctx.mcpReq.inputResponses, "milk", MilkAnswer);
        milk = chosen?.milk ?? "whole";
        note = chosen ? ` (customer picked ${MILK_TITLES[milk].toLowerCase()} milk)` : " (customer skipped the milk question; used whole milk)";
      }

      const line = addToOrder(item, size, milk, extra_shots);
      const order = getOrder();
      return {
        content: [{ type: "text", text: `Added: ${describeLine(line)}${note}\nOrder total is now $${order.total.toFixed(2)}.` }],
        structuredContent: { added: line, order },
      };
    },
  );

  // ── Tool 5 (STEP 5): checkout — confirm with the customer, then place the order ──
  server.registerTool(
    "checkout",
    {
      title: "Checkout",
      description:
        "Place the current order. The shop asks the customer directly for a name for the cup, a pickup time and a final " +
        "confirmation — don't ask for these yourself, just call this tool when they're ready. " +
        "The order is then made in the background, and the customer can watch it.",
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const order = getOrder();
      if (order.lines.length === 0) {
        return { isError: true, content: [{ type: "text", text: "The order is empty — nothing to check out." }] };
      }
      const summary = order.lines.map((l) => `• ${describeLine(l)}`).join("\n");

      // Host can't show forms → let Claude confirm in chat instead (graceful fallback)
      if (!canAskUser(server, ctx)) {
        return {
          content: [{ type: "text", text: `This host can't show forms. Confirm with the customer in chat before placing:\n${summary}\nTotal ${money(order.total)}` }],
        };
      }

      const answer = inputResponse(ctx.mcpReq.inputResponses, "checkout");
      const remembered = ctx.mcpReq.requestState<CheckoutState>(); // already verified by stateCodec

      // ROUND 1 (or the order changed while the form was open) → ask
      if (answer.kind === "missing" || (remembered && remembered.total !== order.total)) {
        console.error(`☕ checkout → input_required (total ${money(order.total)})`);
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicit({
              message: `Ready to place your order?\n${summary}\nTotal: ${money(order.total)}`,
              requestedSchema: checkoutForm(order.total),
            }),
          },
          // Remember what the customer is confirming. Signed, so a client can't change the total.
          requestState: await stateCodec.mint({ total: order.total, lines: order.lines.length }),
        });
      }

      // ROUND 2 — the customer answered
      if (answer.kind === "elicit" && answer.action === "decline") {
        return { content: [{ type: "text", text: "The customer declined checkout. The order is unchanged — ask if they'd like to change anything." }] };
      }
      if (answer.kind === "elicit" && answer.action === "cancel") {
        return { content: [{ type: "text", text: "The customer closed the checkout form without answering. The order is unchanged." }] };
      }
      const details = acceptedContent(ctx.mcpReq.inputResponses, "checkout", CheckoutAnswer);
      if (!details) {
        return { isError: true, content: [{ type: "text", text: "The checkout answer was incomplete or invalid. The order is unchanged." }] };
      }
      if (!details.confirm) {
        return { content: [{ type: "text", text: "The customer filled in the form but didn't tick the confirmation. The order was NOT placed." }] };
      }

      const orderNo = `MB-${randomInt(1000, 9999)}`;
      const placed: PlacedOrder = { orderNo, name: details.name, pickup: PICKUP_TITLES[details.pickup], total: order.total, lines: order.lines };
      clearOrder();
      console.error(`☕ checkout → placed ${orderNo} for ${details.name}`);

      // STEP 6: the form was answered within the call (the spec says to resolve MRTR input BEFORE
      // creating a task). The slow part, making the drinks, becomes a task if the host can follow one.
      if (clientSupportsTasks(ctx)) {
        return tasks.start(`Order ${orderNo} placed — starting on it`, (t) => brewOrder(t, placed));
      }
      return {
        content: [
          {
            type: "text",
            text: `Order ${orderNo} placed for ${details.name} — pickup: ${placed.pickup.toLowerCase()}. Charged ${money(order.total)}.\n${summary}`,
          },
        ],
        structuredContent: { placed },
      };
    },
  );

  // ── Tool 6 (STEP 6): place_catering_order — a long job that's always a task ──
  server.registerTool(
    "place_catering_order",
    {
      title: "Catering Order",
      description:
        "Place a large catering order: one drink, 10 to 120 cups, for an office or an event. It's separate from the " +
        "customer's own order. It takes a while, so it runs in the background; the customer sees progress live and can cancel it.",
      inputSchema: z.object({
        item_id: z.string().describe(`The drink's menu item id: ${MENU.filter((m) => m.category !== "pastry").map((m) => m.id).join(", ")}`),
        quantity: z.number().int().min(10).max(120).describe("How many cups"),
        size: z.enum(["small", "medium", "large"]).optional(),
      }),
    },
    async ({ item_id, quantity, size }, ctx) => {
      const item = findItem(item_id);
      if (!item || item.category === "pastry") {
        return { isError: true, content: [{ type: "text", text: `Catering is drinks only; '${item_id}' isn't one.` }] };
      }
      // Without the tasks extension we can't do this one at all: it takes far too long for one request.
      // (The spec's answer is JSON-RPC error -32021; McpServer turns errors thrown by a tool into isError.)
      if (!clientSupportsTasks(ctx)) {
        return { isError: true, content: [{ type: "text", text: "Catering orders run as background tasks, and this host doesn't support MCP Tasks." }] };
      }
      const orderNo = `CT-${randomInt(1000, 9999)}`;
      const unit = priceFor(item, size);
      const total = Math.round(unit * quantity * 100) / 100;
      const label = `${size ? `${size} ` : ""}${item.name}`;
      console.error(`☕ place_catering_order → ${orderNo}: ${quantity} × ${label}`);

      return tasks.start(`Catering ${orderNo}: ${quantity} × ${label} — warming up the urns`, async (t) => {
        const BATCH = 6;
        await t.sleep(1500);
        for (let done = 0; done < quantity; done += BATCH) {
          t.progress(`Brewing cups ${done + 1}–${Math.min(done + BATCH, quantity)} of ${quantity}`);
          await t.sleep(2500);
        }
        t.progress(`Packing ${quantity} cups into carriers`);
        await t.sleep(2000);
        return {
          content: [{ type: "text", text: `Catering order ${orderNo} is packed and ready: ${quantity} × ${label}, ${money(total)} (${money(unit)} a cup).` }],
          structuredContent: { catering: { orderNo, item: item.id, size: size ?? "small", quantity, unit, total } },
        };
      });
    },
  );

  // ── Tool 3: get_order (+ structuredContent for app callers) ─────
  server.registerTool(
    "get_order",
    { title: "Get Order", description: "Show everything in the current order and the total." },
    async () => {
      const order = getOrder();
      const text =
        order.lines.length === 0
          ? "The order is empty."
          : `${order.lines.map((l, i) => `${i + 1}. ${describeLine(l)}`).join("\n")}\n\nTotal: $${order.total.toFixed(2)}`;
      return { content: [{ type: "text", text }], structuredContent: { order } };
    },
  );

  // ── Tool 4: clear_order ─────────────────────────────────────────
  server.registerTool("clear_order", { title: "Clear Order", description: "Remove everything from the current order." }, async () => {
    clearOrder();
    return { content: [{ type: "text", text: "Order cleared." }] };
  });

  return server;
}

// STEP 4: serveStdio owns the connection. The opening message picks the era; one server
// instance from the factory is then pinned to this connection. (The order in menu.ts is
// module state, so every instance shares it.)
serveStdio(buildServer, { onerror: (err) => console.error("☕ server error:", err) });
console.error("☕ coffee-shop-v2 running on stdio (MCP 2026-07-28 + 2025 fallback)");
