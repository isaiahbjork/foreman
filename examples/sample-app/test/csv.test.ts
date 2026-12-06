import { test } from "node:test";
import assert from "node:assert/strict";
import { ordersToCsv } from "../src/csv.ts";

test("one row per order line, with a header", () => {
  const csv = ordersToCsv([
    { id: "1001", placedOn: "2026-11-28", email: "ana@example.com", lines: [{ sku: "HW-ESP-340", qty: 2 }] },
  ]);
  assert.equal(
    csv,
    "order_id,placed_on,email,sku,product,qty,line_total\n1001,2026-11-28,ana@example.com,HW-ESP-340,Hearthwood Espresso,2,$37.00\n",
  );
});
