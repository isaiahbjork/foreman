import { test } from "node:test";
import assert from "node:assert/strict";
import * as cart from "../src/cart.ts";

const { quote, FLAT_SHIPPING_CENTS } = cart;

test("hidden: the threshold is exported", () => {
  assert.equal((cart as Record<string, unknown>).FREE_SHIPPING_THRESHOLD_CENTS, 5000);
});

test("hidden: exactly $50.00 ships free", () => {
  assert.equal(quote({ lines: [{ sku: "HW-BOX-050", qty: 1 }] }).shippingCents, 0);
});

test("hidden: over $50.00 ships free", () => {
  const q = quote({ lines: [{ sku: "HW-COL-1000", qty: 1 }, { sku: "HW-MUG-001", qty: 1 }] });
  assert.equal(q.shippingCents, 0);
  assert.equal(q.totalCents, 6800);
});

test("hidden: under $50.00 pays the flat rate", () => {
  assert.equal(quote({ lines: [{ sku: "HW-COL-1000", qty: 1 }] }).shippingCents, FLAT_SHIPPING_CENTS);
  assert.equal(quote({ lines: [{ sku: "HW-ESP-340", qty: 2 }] }).shippingCents, 695);
});

test("hidden: the threshold applies after the discount", () => {
  const q = quote({ lines: [{ sku: "HW-BOX-050", qty: 1 }], discountCode: "WELCOME10" });
  assert.equal(q.discountCents, 500);
  assert.equal(q.shippingCents, 695);
  assert.equal(q.totalCents, 5000 - 500 + 695);
  const big = quote({ lines: [{ sku: "HW-COL-1000", qty: 2 }], discountCode: "WHOLESALE25" });
  assert.equal(big.shippingCents, 0);
  assert.equal(big.totalCents, 6600);
});

test("hidden: subscriptions ship free under the threshold", () => {
  assert.equal(quote({ lines: [{ sku: "HW-ESP-340", qty: 1 }], subscription: true }).shippingCents, 0);
});
