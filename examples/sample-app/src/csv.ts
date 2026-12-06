import { findProduct } from "./catalog.ts";
import type { Line } from "./cart.ts";
import { formatCents } from "./money.ts";

export type Order = { id: string; placedOn: string; email: string; lines: Line[] };

const HEADER = ["order_id", "placed_on", "email", "sku", "product", "qty", "line_total"];

export function ordersToCsv(orders: Order[]): string {
  const rows = [HEADER.join(",")];
  for (const order of orders) {
    for (const line of order.lines) {
      const product = findProduct(line.sku);
      rows.push(
        [
          order.id,
          order.placedOn,
          order.email,
          line.sku,
          product.name,
          String(line.qty),
          formatCents(product.priceCents * line.qty),
        ].join(","),
      );
    }
  }
  return rows.join("\n") + "\n";
}
