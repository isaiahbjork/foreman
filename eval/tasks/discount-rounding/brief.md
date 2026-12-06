---
name: discount-rounding
title: Round discounts to whole cents
files:
  - src/cart.ts
  - test/cart.test.ts
  - CHANGELOG.md
---

A customer reported a receipt that read `Discount -$2.49.75`. One bag of House Blend ($16.65) with FRIENDS15 gives a discount of 249.75 cents, which is not a number of cents, and the total inherits the fraction.

## Done when

- Every discount is a whole number of cents, rounded half up: 249.75 becomes 250 and 277.5 becomes 278.
- Every quote total is a whole number of cents and equals subtotal minus discount plus shipping.
- Tests cover the rounding, including a .5 case.
- CHANGELOG.md has a line under Unreleased.
