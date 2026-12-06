---
name: gift-note
title: Gift notes on orders
files:
  - src/cart.ts
  - src/cli.ts
  - test/cart.test.ts
  - CHANGELOG.md
---

Around the holidays customers ask to add a short note to an order that ships as a gift. The note is printed on the packing slip, so it has to fit and it has to be plain text.

## Done when

- A cart has an optional `giftNote`. `quote()` returns it trimmed, as `giftNote`, or leaves it out when the cart has none or it is blank.
- A note longer than 150 characters after trimming, or one with a line break or other control character, is refused with an error that says which rule it broke.
- `node src/cli.ts quote cart.json` prints the note on its own line after the total, as `Gift note: "..."`, and prints nothing extra when there is no note.
- Tests cover a normal note, a blank note, exactly 150 characters, 151 characters and a line break.
- CHANGELOG.md has a line under Unreleased.
