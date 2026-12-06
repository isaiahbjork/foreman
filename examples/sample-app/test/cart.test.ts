import { test } from "node:test";
import assert from "node:assert/strict";
import { quote, subtotal, FLAT_SHIPPING_CENTS } from "../src/cart.ts";

test("subtotal adds up line prices", () => {
  assert.equal(subtotal({ lines: [{ sku: "HW-ESP-340", qty: 2 }, { sku: "HW-MUG-001", qty: 1 }] }), 6100);
});

test("quantities must be whole and positive", () => {
  assert.throws(() => subtotal({ lines: [{ sku: "HW-ESP-340", qty: 0 }] }), /whole number/);
  assert.throws(() => subtotal({ lines: [{ sku: "HW-ESP-340", qty: 1.5 }] }), /whole number/);
});

test("a discount code takes a percent off the subtotal", () => {
  const q = quote({ lines: [{ sku: "HW-COL-1000", qty: 1 }], discountCode: "welcome10" });
  assert.equal(q.discountCents, 440);
  assert.equal(q.totalCents, 4400 - 440 + FLAT_SHIPPING_CENTS);
});

test("unknown codes are refused", () => {
  assert.throws(() => quote({ lines: [{ sku: "HW-ESP-340", qty: 1 }], discountCode: "FREE" }), /Unknown discount code/);
});

test("subscriptions ship free", () => {
  assert.equal(quote({ lines: [{ sku: "HW-ESP-340", qty: 1 }], subscription: true }).shippingCents, 0);
});
