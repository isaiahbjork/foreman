import { test } from "node:test";
import assert from "node:assert/strict";
import { renewals } from "../src/subscriptions.ts";

const monthly = (startedOn: string, every = 1) => ({
  id: "h",
  sku: "HW-ESP-340",
  startedOn,
  cadence: { every, unit: "month" as const },
});

test("hidden: the 31st clamps to short months and returns to the 31st", () => {
  assert.deepEqual(renewals(monthly("2026-01-31"), 5), [
    "2026-02-28",
    "2026-03-31",
    "2026-04-30",
    "2026-05-31",
    "2026-06-30",
  ]);
});

test("hidden: leap year February", () => {
  assert.deepEqual(renewals(monthly("2028-01-31"), 2), ["2028-02-29", "2028-03-31"]);
  assert.deepEqual(renewals(monthly("2028-02-29"), 2), ["2028-03-29", "2028-04-29"]);
});

test("hidden: the 30th and the 29th", () => {
  assert.deepEqual(renewals(monthly("2026-01-30"), 3), ["2026-02-28", "2026-03-30", "2026-04-30"]);
  assert.deepEqual(renewals(monthly("2027-01-29"), 2), ["2027-02-28", "2027-03-29"]);
});

test("hidden: every two months across a year end", () => {
  assert.deepEqual(renewals(monthly("2026-12-31", 2), 3), ["2027-02-28", "2027-04-30", "2027-06-30"]);
});

test("hidden: weekly renewals are unchanged", () => {
  const weekly = { id: "w", sku: "HW-HSE-340", startedOn: "2026-02-26", cadence: { every: 1, unit: "week" as const } };
  assert.deepEqual(renewals(weekly, 2), ["2026-03-05", "2026-03-12"]);
});

test("hidden: mid-month starts still renew on the same day", () => {
  assert.deepEqual(renewals(monthly("2026-11-15"), 3), ["2026-12-15", "2027-01-15", "2027-02-15"]);
});
