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

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppTool,
  registerAppResource,
  getUiCapability,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { MENU, SIZE_UPCHARGE, MILK_UPCHARGE, SHOT_PRICE, findItem, addToOrder, getOrder, clearOrder, describeLine } from "./menu.js";
import { buildMenuAppHtml } from "./ui/build.js";

const server = new McpServer({ name: "coffee-shop-v2", version: "2.0.0" });

const MENU_UI_URI = "ui://coffee-shop/menu.html";

// ── NEW: the UI resource ────────────────────────────────────────────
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

// ── Tool 1: get_menu — CHANGED: now an app tool ─────────────────────
registerAppTool(
  server,
  "get_menu",
  {
    title: "Get Menu",
    description:
      "Show the coffee shop menu to the customer as an interactive card grid, optionally filtered by category.",
    inputSchema: {
      category: z.enum(["hot", "iced", "tea", "pastry"]).optional().describe("Only show this category"),
    },
    _meta: { ui: { resourceUri: MENU_UI_URI } }, // ← the one line that links tool → UI
  },
  async ({ category }) => {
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

// ── Tool 2: add_to_order (+ structuredContent for app callers) ──────
server.registerTool(
  "add_to_order",
  {
    title: "Add to Order",
    description: "Add a menu item to the current order, with optional customizations for drinks.",
    inputSchema: {
      item_id: z.string().describe("The menu item id, e.g. 'latte'"),
      size: z.enum(["small", "medium", "large"]).optional(),
      milk: z.enum(["whole", "skim", "oat", "almond", "none"]).optional(),
      extra_shots: z.number().int().min(0).max(4).optional(),
    },
  },
  async ({ item_id, size, milk, extra_shots }) => {
    const item = findItem(item_id);
    if (!item) {
      return { isError: true, content: [{ type: "text", text: `No menu item with id '${item_id}'.` }] };
    }
    const line = addToOrder(item, size, milk, extra_shots);
    const order = getOrder();
    return {
      content: [{ type: "text", text: `Added: ${describeLine(line)}\nOrder total is now $${order.total.toFixed(2)}.` }],
      structuredContent: { added: line, order },
    };
  },
);

// ── Tool 3: get_order (+ structuredContent for app callers) ─────────
server.registerTool(
  "get_order",
  {
    title: "Get Order",
    description: "Show everything in the current order and the total.",
  },
  async () => {
    const order = getOrder();
    const text =
      order.lines.length === 0
        ? "The order is empty."
        : `${order.lines.map((l, i) => `${i + 1}. ${describeLine(l)}`).join("\n")}\n\nTotal: $${order.total.toFixed(2)}`;
    return { content: [{ type: "text", text }], structuredContent: { order } };
  },
);

// ── Tool 4: clear_order (unchanged) ─────────────────────────────────
server.registerTool(
  "clear_order",
  { title: "Clear Order", description: "Remove everything from the current order." },
  async () => {
    clearOrder();
    return { content: [{ type: "text", text: "Order cleared." }] };
  },
);

// NEW (informational): did the connecting host say it can render MCP Apps?
// Hosts advertise this under capabilities.extensions["io.modelcontextprotocol/ui"].
// A host that can't render apps still gets the text content, so the tool works everywhere.
server.server.oninitialized = () => {
  const ui = getUiCapability(server.server.getClientCapabilities());
  const supported = Boolean(ui?.mimeTypes?.includes(RESOURCE_MIME_TYPE));
  console.error(`☕ host ${supported ? "supports" : "does NOT support"} MCP Apps`);
};

await server.connect(new StdioServerTransport());
console.error("☕ coffee-shop-v2 running on stdio");
