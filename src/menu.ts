// Shared coffee shop data + order logic.
// Both versions of the server (text-only and MCP Apps) use this same file,
// so the ONLY difference between them is how results are presented.

export type Category = "hot" | "iced" | "tea" | "pastry";
export type Size = "small" | "medium" | "large";
export type Milk = "whole" | "skim" | "oat" | "almond" | "none";

export interface MenuItem {
  id: string;
  name: string;
  category: Category;
  emoji: string; // our "poster" for the card grid later
  description: string;
  basePrice: number; // price for a small / single item
  customizable: boolean; // pastries have no size/milk/shots
}

export interface OrderLine {
  itemId: string;
  name: string;
  size?: Size;
  milk?: Milk;
  extraShots?: number;
  price: number;
}

export const MENU: MenuItem[] = [
  { id: "latte", name: "Caffè Latte", category: "hot", emoji: "☕", description: "Espresso with steamed milk and a thin layer of foam.", basePrice: 4.25, customizable: true },
  { id: "cappuccino", name: "Cappuccino", category: "hot", emoji: "☕", description: "Equal parts espresso, steamed milk and thick foam.", basePrice: 4.0, customizable: true },
  { id: "mocha", name: "Café Mocha", category: "hot", emoji: "🍫", description: "Espresso, chocolate and steamed milk, topped with cream.", basePrice: 4.75, customizable: true },
  { id: "iced-latte", name: "Iced Latte", category: "iced", emoji: "🧊", description: "Espresso poured over ice and cold milk.", basePrice: 4.5, customizable: true },
  { id: "cold-brew", name: "Cold Brew", category: "iced", emoji: "🥤", description: "Slow-steeped for 20 hours. Smooth and bold.", basePrice: 4.25, customizable: true },
  { id: "chai", name: "Chai Latte", category: "tea", emoji: "🫖", description: "Spiced black tea with steamed milk.", basePrice: 4.0, customizable: true },
  { id: "matcha", name: "Matcha Latte", category: "tea", emoji: "🍵", description: "Stone-ground green tea whisked with milk.", basePrice: 4.75, customizable: true },
  { id: "croissant", name: "Butter Croissant", category: "pastry", emoji: "🥐", description: "Flaky, buttery, baked fresh every morning.", basePrice: 3.25, customizable: false },
  { id: "muffin", name: "Blueberry Muffin", category: "pastry", emoji: "🧁", description: "Loaded with blueberries and a crumb top.", basePrice: 3.0, customizable: false },
];

// Pricing rules for customizations
export const SIZE_UPCHARGE: Record<Size, number> = { small: 0, medium: 0.5, large: 1.0 };
export const MILK_UPCHARGE: Record<Milk, number> = { whole: 0, skim: 0, none: 0, oat: 0.6, almond: 0.6 };
export const SHOT_PRICE = 0.75;

/** Drinks made with milk — the ones where "which milk?" is a real question. */
export function takesMilk(item: MenuItem): boolean {
  return item.customizable && item.id !== "cold-brew";
}

export function findItem(id: string): MenuItem | undefined {
  return MENU.find((m) => m.id === id);
}

export function priceFor(item: MenuItem, size: Size = "small", milk: Milk = "whole", extraShots = 0): number {
  if (!item.customizable) return item.basePrice;
  const total = item.basePrice + SIZE_UPCHARGE[size] + MILK_UPCHARGE[milk] + extraShots * SHOT_PRICE;
  return Math.round(total * 100) / 100;
}

// In-memory order. Lives as long as the server process does.
// (Good enough for learning; a real app would use a database.)
const order: OrderLine[] = [];

export function addToOrder(item: MenuItem, size?: Size, milk?: Milk, extraShots?: number): OrderLine {
  const line: OrderLine = item.customizable
    ? { itemId: item.id, name: item.name, size: size ?? "small", milk: milk ?? "whole", extraShots: extraShots ?? 0, price: priceFor(item, size, milk, extraShots) }
    : { itemId: item.id, name: item.name, price: item.basePrice };
  order.push(line);
  return line;
}

export function getOrder(): { lines: OrderLine[]; total: number } {
  const total = Math.round(order.reduce((sum, l) => sum + l.price, 0) * 100) / 100;
  return { lines: [...order], total };
}

export function clearOrder(): void {
  order.length = 0;
}

export function describeLine(l: OrderLine): string {
  const extras = l.size ? ` (${l.size}, ${l.milk} milk${l.extraShots ? `, +${l.extraShots} shot${l.extraShots > 1 ? "s" : ""}` : ""})` : "";
  return `${l.name}${extras} — $${l.price.toFixed(2)}`;
}
