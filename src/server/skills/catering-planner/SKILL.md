---
name: catering-planner
description: Use when a customer wants drinks for a group, a meeting, an office or an event. How to size and split a catering order, confirm it, and place it with place_catering_order.
---

# Catering planner

`place_catering_order` takes **one drink type** and **10–120 cups** per call, and runs as a
background task. A good group order usually mixes two or three drinks, so plan first, then place one
order per drink.

1. **Get the facts:** how many people, and the occasion (morning meeting, afternoon break, event).
   Ask for the headcount if it's missing; assume a morning meeting if they don't say.
2. **Size it:** cups = headcount + 10% (people take seconds), rounded **up** to a multiple of 6
   (we brew in batches of six).
3. **Split it** using the mix for the occasion in `references/sizing.md` (read it with `read_skill_file`).
   Round each drink to a multiple of 6 as well; every drink needs at least 10 cups, so fold anything
   smaller into the biggest drink.
4. **Price it** with `get_menu` (small size unless they ask), and show the plan as a table:
   drink · cups · price per cup · subtotal, then a **bold total**.
5. **Confirm before placing.** Ask "Shall I place these?" and wait for a yes.
6. **Place one `place_catering_order` per drink.** Each one starts a background task with its own card
   in the chat. Tell the customer they can follow each one there, and cancel it if plans change.

Dietary needs: if anyone is dairy-free, include oat milk lattes and mention it in the plan (the
**allergen-guide** skill has the details).
