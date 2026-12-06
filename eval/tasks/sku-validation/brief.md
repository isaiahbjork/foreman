---
name: sku-validation
title: Reject malformed SKUs with a clear error
files:
  - src/catalog.ts
  - test/catalog.test.ts
  - CHANGELOG.md
---

Wholesale orders come in from a spreadsheet, and typos like `hw-esp-340` or `HW-ESP-34O` come back as "Unknown SKU", which sends people looking for a product that was never there. The SKU format is described in README.md.

## Done when

- `validateSku(sku: string): boolean` is exported from `src/catalog.ts` and follows the format in README.md.
- `findProduct` throws `Invalid SKU format: <sku>` for a malformed SKU, and still throws `Unknown SKU: <sku>` for a well-formed one that is not in the catalog.
- Tests cover valid SKUs, lowercase, missing parts, a letter O in place of a zero, surrounding spaces and a five-digit size.
- CHANGELOG.md has a line under Unreleased.
