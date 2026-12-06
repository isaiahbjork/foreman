---
name: month-end-renewals
title: Monthly renewals that start at the end of a month
files:
  - src/subscriptions.ts
  - test/subscriptions.test.ts
  - CHANGELOG.md
---

A subscriber who signed up on 2026-01-31 for a monthly bag was billed on 2026-03-03 and never in February. After that, every renewal landed on the 3rd.

## Done when

- A monthly renewal lands on the same day of the month as the start date. When that month is shorter, it lands on the month's last day, and the next renewal goes back to the original day: a subscription started on 2026-01-31 renews on 2026-02-28, 2026-03-31, 2026-04-30.
- Leap years work (2028-02-29) and so do cadences of more than one month.
- Weekly renewals are unchanged.
- Tests cover the end-of-month cases.
- CHANGELOG.md has a line under Unreleased.
