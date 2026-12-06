---
name: order-weight
title: Shipping weight on quotes
files:
  - src/cart.ts
  - src/cli.ts
  - test/cart.test.ts
  - CHANGELOG.md
---

The person packing orders weighs every box to buy postage. The quote already knows what is in the box, so it should say what the box weighs.

## Done when

- `quote()` returns `weightGrams`: the catalog weight of every line times its quantity, plus 120 g of packaging per order.
- `node src/cli.ts quote cart.json` prints a `Weight` line after the total, in kilograms with two decimals (`1.27 kg`).
- Tests cover a single line, several lines with quantities, and the packaging allowance.
- CHANGELOG.md has a line under Unreleased.
