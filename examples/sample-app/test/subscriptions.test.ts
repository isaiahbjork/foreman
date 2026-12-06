import { test } from "node:test";
import assert from "node:assert/strict";
import { renewals } from "../src/subscriptions.ts";

test("weekly renewals", () => {
  const sub = { id: "s1", sku: "HW-HSE-340", startedOn: "2026-12-01", cadence: { every: 2, unit: "week" as const } };
  assert.deepEqual(renewals(sub, 3), ["2026-12-15", "2026-12-29", "2027-01-12"]);
});

test("monthly renewals in the middle of the month", () => {
  const sub = { id: "s2", sku: "HW-ESP-340", startedOn: "2026-10-15", cadence: { every: 1, unit: "month" as const } };
  assert.deepEqual(renewals(sub, 3), ["2026-11-15", "2026-12-15", "2027-01-15"]);
});

test("rejects malformed start dates", () => {
  const sub = { id: "s3", sku: "HW-ESP-340", startedOn: "12/01/2026", cadence: { every: 1, unit: "week" as const } };
  assert.throws(() => renewals(sub, 1), /Not a date/);
});
