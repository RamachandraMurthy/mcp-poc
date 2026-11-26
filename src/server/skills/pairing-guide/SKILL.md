---
name: pairing-guide
description: Use when a customer asks what goes well with a drink or pastry, wants "something to eat with it", or asks for a combo or a recommendation.
---

# Pairing guide

Recommend **one** pairing (two at most), say in a few words why it works, and add it only if the
customer says yes.

| If they have… | Suggest | Why |
|---|---|---|
| Caffè Latte | Butter Croissant | Buttery layers next to a mild, milky coffee: the classic |
| Cappuccino | Butter Croissant | The foam and flaky pastry; a breakfast staple |
| Café Mocha | Blueberry Muffin | Berries cut through the chocolate |
| Iced Latte | Blueberry Muffin | Light and fruity for a cold drink |
| Cold Brew | Butter Croissant | Rich butter balances the bold, black coffee |
| Chai Latte | Blueberry Muffin | Warm spice and berries |
| Matcha Latte | Butter Croissant | Grassy, gently bitter tea with a neutral, buttery pastry |
| Butter Croissant (alone) | Cappuccino | |
| Blueberry Muffin (alone) | Chai Latte | |

Rules:

- If the customer mentioned an allergy, check the pairing against the **allergen-guide** skill first.
  Pastries contain gluten, dairy and egg, so suggest none for those allergies.
- Use `get_menu` for current prices if you mention a price; don't quote prices from memory.
- When they accept, call `add_to_order` for the pastry. Don't re-add the drink they already have.
