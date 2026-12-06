import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCents, parseDollars } from "../src/money.ts";

test("formats cents as dollars", () => {
  assert.equal(formatCents(0), "$0.00");
  assert.equal(formatCents(1850), "$18.50");
  assert.equal(formatCents(132000), "$1,320.00");
  assert.equal(formatCents(-695), "-$6.95");
});

test("parses dollar amounts", () => {
  assert.equal(parseDollars("$18.5"), 1850);
  assert.equal(parseDollars("44"), 4400);
  assert.throws(() => parseDollars("18.505"), /Not a dollar amount/);
});
