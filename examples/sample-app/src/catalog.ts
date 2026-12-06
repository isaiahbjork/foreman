import type { Cents } from "./money.ts";

export type Product = {
  sku: string;
  name: string;
  priceCents: Cents;
  grams: number;
};

export const CATALOG: Product[] = [
  { sku: "HW-ESP-340", name: "Hearthwood Espresso", priceCents: 1850, grams: 340 },
  { sku: "HW-HSE-340", name: "House Blend", priceCents: 1665, grams: 340 },
  { sku: "HW-DEC-340", name: "Swiss Water Decaf", priceCents: 1900, grams: 340 },
  { sku: "HW-ETH-250", name: 'Ethiopia Guji, "Natural"', priceCents: 2200, grams: 250 },
  { sku: "HW-COL-1000", name: "Colombia Huila, 1 kg", priceCents: 4400, grams: 1000 },
  { sku: "HW-MUG-001", name: "Stoneware Mug, Ember", priceCents: 2400, grams: 410 },
  { sku: "HW-BOX-050", name: "Holiday Gift Box", priceCents: 5000, grams: 1200 },
];

export function findProduct(sku: string): Product {
  const product = CATALOG.find((p) => p.sku === sku);
  if (!product) throw new Error(`Unknown SKU: ${sku}`);
  return product;
}
