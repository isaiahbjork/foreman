---
name: pause-subscription
title: Pause a subscription
files:
  - src/subscriptions.ts
  - test/subscriptions.test.ts
  - CHANGELOG.md
---

Subscribers going on holiday want to skip a few deliveries without cancelling. A paused subscription keeps its schedule; it just doesn't renew while it is paused.

## Done when

- A subscription has an optional `pausedUntil` date (YYYY-MM-DD). `renewals(sub, count)` skips every renewal on or before that date and still returns `count` dates.
- The schedule keeps its rhythm: a weekly subscription that started on a Tuesday still renews on Tuesdays after the pause.
- A `pausedUntil` that is not a date, or is before the start date, throws an error that names the subscription.
- Tests cover a weekly and a monthly pause, a pause that ends exactly on a renewal date, and both errors.
- CHANGELOG.md has a line under Unreleased.
