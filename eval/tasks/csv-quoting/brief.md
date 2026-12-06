---
name: csv-quoting
title: CSV export breaks on commas and quotes
files:
  - src/csv.ts
  - test/csv.test.ts
  - CHANGELOG.md
---

The bookkeeper's spreadsheet shows the wrong columns for some orders. Product names like `Stoneware Mug, Ember` and `Ethiopia Guji, "Natural"` contain commas and quotes, and totals over $999.99 format as `$1,320.00`. The export joins fields with commas and never quotes them.

## Done when

- The export follows RFC 4180: a field that contains a comma, a double quote, a carriage return or a line feed is wrapped in double quotes, and a double quote inside it is doubled. Other fields are written as they are.
- Rows still end with `\n`, and the header is unchanged.
- Tests cover names with commas, quotes and a line break, and a total over $999.99.
- CHANGELOG.md has a line under Unreleased.
