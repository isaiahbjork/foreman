import { readFileSync } from "node:fs";
import { quote, type Cart } from "./cart.ts";
import { formatCents } from "./money.ts";

function main(argv: string[]): number {
  const [command, file] = argv;
  if (command !== "quote" || !file) {
    process.stderr.write("usage: node src/cli.ts quote <cart.json>\n");
    return 2;
  }
  const cart = JSON.parse(readFileSync(file, "utf8")) as Cart;
  const q = quote(cart);
  const rows: [string, number][] = [
    ["Subtotal", q.subtotalCents],
    ["Discount", -q.discountCents],
    ["Shipping", q.shippingCents],
    ["Total", q.totalCents],
  ];
  for (const [label, cents] of rows) {
    process.stdout.write(`${label.padEnd(10)}${formatCents(cents).padStart(10)}\n`);
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
