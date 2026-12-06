---
name: money-in-cents
description: How this team handles money in code. Use before changing anything that computes, rounds, formats or stores a price, discount, shipping charge or total.
---

# Money in cents

- Every amount is an integer number of cents. A function that returns money returns a whole number; check with `Number.isInteger` in tests.
- Percentages: compute `amount * percent / 100`, then round once, half up (`Math.round` on a non-negative value). Round each discount once, where it is computed, never the subtotal or the total.
- Totals are sums of already-rounded amounts, so lines on a receipt always add up to the total shown.
- Format only with `formatCents`. Never build a dollar string by hand.
- Thresholds ("$50 or more") compare cents to cents, inclusive unless the brief says otherwise.
