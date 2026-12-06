---
name: free-shipping
title: Free shipping on orders of $50 or more
files:
  - src/cart.ts
  - test/cart.test.ts
  - README.md
  - CHANGELOG.md
---

For the holidays, orders of $50.00 or more ship free. Everything else keeps the flat $6.95, and subscriptions still ship free.

## Done when

- `FREE_SHIPPING_THRESHOLD_CENTS` (5000) is exported from `src/cart.ts`.
- The threshold applies to the subtotal after the discount code: a $50.00 gift box with WELCOME10 is $45.00 and pays shipping. Exactly $50.00 ships free.
- Subscriptions ship free whatever the amount.
- Tests cover the boundary (exactly $50.00, one cent under) and a discount that takes an order under the threshold.
- The Shipping section of README.md and a line in CHANGELOG.md say so.
