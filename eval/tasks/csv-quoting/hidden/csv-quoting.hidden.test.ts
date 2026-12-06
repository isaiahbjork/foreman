import { test } from "node:test";
import assert from "node:assert/strict";
import { ordersToCsv } from "../src/csv.ts";

// A strict RFC 4180 reader, to check the export round-trips.
function parse(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      if (field !== "") throw new Error(`stray quote in field at ${i}`);
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (quoted) throw new Error("unterminated quote");
  if (field !== "" || row.length) throw new Error("missing final newline");
  return rows;
}

const orders = [
  {
    id: "1002",
    placedOn: "2026-11-29",
    email: "lee@example.com",
    lines: [
      { sku: "HW-MUG-001", qty: 1 },
      { sku: "HW-ETH-250", qty: 2 },
    ],
  },
  { id: "1003", placedOn: "2026-11-30", email: "cafe@example.com", lines: [{ sku: "HW-COL-1000", qty: 30 }] },
];

test("hidden: names with commas and quotes round-trip", () => {
  const rows = parse(ordersToCsv(orders));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], ["order_id", "placed_on", "email", "sku", "product", "qty", "line_total"]);
  assert.deepEqual(rows[1], ["1002", "2026-11-29", "lee@example.com", "HW-MUG-001", "Stoneware Mug, Ember", "1", "$24.00"]);
  assert.deepEqual(rows[2], ["1002", "2026-11-29", "lee@example.com", "HW-ETH-250", 'Ethiopia Guji, "Natural"', "2", "$44.00"]);
  assert.deepEqual(rows[3], ["1003", "2026-11-30", "cafe@example.com", "HW-COL-1000", "Colombia Huila, 1 kg", "30", "$1,320.00"]);
});

test("hidden: exact quoting", () => {
  const csv = ordersToCsv(orders);
  assert.ok(csv.includes('"Stoneware Mug, Ember"'));
  assert.ok(csv.includes('"Ethiopia Guji, ""Natural"""'));
  assert.ok(csv.includes('"$1,320.00"'));
  assert.ok(csv.includes(",HW-MUG-001,"), "plain fields stay unquoted");
});

test("hidden: a plain order is unchanged", () => {
  const csv = ordersToCsv([
    { id: "1001", placedOn: "2026-11-28", email: "ana@example.com", lines: [{ sku: "HW-ESP-340", qty: 2 }] },
  ]);
  assert.equal(
    csv,
    "order_id,placed_on,email,sku,product,qty,line_total\n1001,2026-11-28,ana@example.com,HW-ESP-340,Hearthwood Espresso,2,$37.00\n",
  );
});
