import { test } from "node:test";
import assert from "node:assert/strict";
import * as catalog from "../src/catalog.ts";

const validateSku = (catalog as Record<string, unknown>).validateSku as (sku: string) => boolean;

test("hidden: validateSku is exported", () => {
  assert.equal(typeof validateSku, "function");
});

test("hidden: valid SKUs", () => {
  for (const sku of ["HW-ESP-340", "HW-COL-1000", "HW-MUG-001", "HW-ABC-999", "HW-XYZ-0000"]) {
    assert.equal(validateSku(sku), true, sku);
  }
});

test("hidden: malformed SKUs", () => {
  for (const sku of [
    "hw-esp-340",
    "HW-esp-340",
    "HW-ESP",
    "HW--340",
    "HW-ESP-34O",
    " HW-ESP-340",
    "HW-ESP-340 ",
    "HW-ESP-34",
    "HW-ESP-34000",
    "XX-ESP-340",
    "HW-ESPR-340",
    "HW_ESP_340",
    "",
  ]) {
    assert.equal(validateSku(sku), false, JSON.stringify(sku));
  }
});

test("hidden: findProduct tells malformed from unknown", () => {
  assert.throws(() => catalog.findProduct("hw-esp-340"), { message: "Invalid SKU format: hw-esp-340" });
  assert.throws(() => catalog.findProduct("HW-ESP-999"), { message: "Unknown SKU: HW-ESP-999" });
  assert.equal(catalog.findProduct("HW-ESP-340").name, "Hearthwood Espresso");
});
