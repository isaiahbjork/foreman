import { test } from "node:test";
import assert from "node:assert/strict";
import { quote } from "../src/cart.ts";
import { formatCents } from "../src/money.ts";

const cases: [string, { sku: string; qty: number }[], string, number][] = [
  ["House Blend, 15%", [{ sku: "HW-HSE-340", qty: 1 }], "FRIENDS15", 250],
  ["Espresso, 15% (a .5 case)", [{ sku: "HW-ESP-340", qty: 1 }], "FRIENDS15", 278],
  ["House Blend, 10% (a .5 case)", [{ sku: "HW-HSE-340", qty: 1 }], "WELCOME10", 167],
  ["three bags, 15%", [{ sku: "HW-HSE-340", qty: 2 }, { sku: "HW-ESP-340", qty: 1 }], "FRIENDS15", 777],
  ["House Blend x3, 25%", [{ sku: "HW-HSE-340", qty: 3 }], "WHOLESALE25", 1249],
];

for (const [name, lines, code, expected] of cases) {
  test(`hidden: discount for ${name}`, () => {
    const q = quote({ lines, discountCode: code });
    assert.equal(q.discountCents, expected);
    assert.ok(Number.isInteger(q.totalCents));
    assert.equal(q.totalCents, q.subtotalCents - q.discountCents + q.shippingCents);
  });
}

test("hidden: a rounded receipt formats cleanly", () => {
  const q = quote({ lines: [{ sku: "HW-HSE-340", qty: 1 }], discountCode: "FRIENDS15" });
  assert.equal(formatCents(q.discountCents), "$2.50");
  assert.equal(formatCents(q.totalCents), "$21.10");
});
