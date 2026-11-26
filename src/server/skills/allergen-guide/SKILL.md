---
name: allergen-guide
description: Use when a customer mentions an allergy, intolerance or dietary need (dairy-free, vegan, nuts, gluten, egg). How to recommend drinks and pastries from the MCP Beans menu safely.
---

# Allergen guide

Customers trust us with their health here. Follow these steps every time.

1. **Pin down what to avoid.** If the customer was vague ("I'm sensitive to milk"), ask once,
   briefly: allergy or preference, and which ingredients.
2. **Look every item up.** Read `references/allergens.md` (use `read_skill_file`) and check each
   item you plan to suggest against it. Never go from memory: our recipes have surprises
   (the mocha sauce contains milk; muffins may contain nuts).
3. **Swap milk before ruling a drink out.** Most drinks can be made with a different milk.
   - Dairy-free or vegan → oat or almond milk.
   - Nut allergy → never almond milk; oat, whole or skim are fine.
   - Both dairy and nuts → oat milk only.
4. **Rule out what a swap can't fix.** The mocha (milk in the chocolate sauce) and every pastry
   (wheat, butter, egg) stay off the list for those allergens.
5. **Recommend two or three options at most**, each with the milk to use, and say why it's safe.
   Use a small table if there are several.
6. **When they order, pass the milk explicitly** in `add_to_order`, so nobody gets the default whole milk.
7. **Always end with the cross-contact note:** "Please mention your allergy at the counter too —
   we share equipment, so we can't rule out traces."

Don't promise anything is "allergy-safe" or "guaranteed free of" an allergen.
