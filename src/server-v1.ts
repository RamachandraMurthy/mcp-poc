// VERSION 1 — Plain MCP server, NO MCP Apps.
// Every tool returns TEXT. The host (Claude, Inspector, ...) shows that text
// and the model has to describe the menu in words. Users type their choices.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MENU, findItem, addToOrder, getOrder, clearOrder, describeLine } from "./menu.js";

const server = new McpServer({ name: "coffee-shop-v1", version: "1.0.0" });

// ── Tool 1: get_menu ────────────────────────────────────────────────
server.registerTool(
  "get_menu",
  {
    title: "Get Menu",
    description: "List the coffee shop menu, optionally filtered by category.",
    inputSchema: {
      category: z.enum(["hot", "iced", "tea", "pastry"]).optional().describe("Only show this category"),
    },
  },
  async ({ category }) => {
    const items = category ? MENU.filter((m) => m.category === category) : MENU;
    const text = items
      .map((m) => `${m.emoji} ${m.name} [id: ${m.id}] — $${m.basePrice.toFixed(2)}\n   ${m.description}`)
      .join("\n");
    return {
      content: [
        {
          type: "text",
          text: `${text}\n\nDrinks can be customized: size (small/medium +$0.50/large +$1.00), milk (whole, skim, oat +$0.60, almond +$0.60, none), extra espresso shots (+$0.75 each).`,
        },
      ],
    };
  },
);

// ── Tool 2: add_to_order ────────────────────────────────────────────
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
    const { total } = getOrder();
    return {
      content: [{ type: "text", text: `Added: ${describeLine(line)}\nOrder total is now $${total.toFixed(2)}.` }],
    };
  },
);

// ── Tool 3: get_order ───────────────────────────────────────────────
server.registerTool(
  "get_order",
  {
    title: "Get Order",
    description: "Show everything in the current order and the total.",
  },
  async () => {
    const { lines, total } = getOrder();
    if (lines.length === 0) return { content: [{ type: "text", text: "The order is empty." }] };
    const text = lines.map((l, i) => `${i + 1}. ${describeLine(l)}`).join("\n");
    return { content: [{ type: "text", text: `${text}\n\nTotal: $${total.toFixed(2)}` }] };
  },
);

// ── Tool 4: clear_order (handy for testing) ─────────────────────────
server.registerTool(
  "clear_order",
  { title: "Clear Order", description: "Remove everything from the current order." },
  async () => {
    clearOrder();
    return { content: [{ type: "text", text: "Order cleared." }] };
  },
);

// stdio = the host launches this process and talks to it over stdin/stdout.
// (So never console.log() here — stdout is reserved for MCP messages. Use console.error.)
await server.connect(new StdioServerTransport());
console.error("☕ coffee-shop-v1 running on stdio");
