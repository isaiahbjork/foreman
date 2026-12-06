import { findProduct } from "./catalog.ts";
import type { Cents } from "./money.ts";

export type Line = { sku: string; qty: number };

export type Cart = {
  lines: Line[];
  discountCode?: string;
  subscription?: boolean;
};

export type Quote = {
  subtotalCents: Cents;
  discountCents: Cents;
  shippingCents: Cents;
  totalCents: Cents;
};

// Percent off the subtotal, by code.
export const DISCOUNT_CODES: Record<string, number> = {
  WELCOME10: 10,
  FRIENDS15: 15,
  WHOLESALE25: 25,
};

export const FLAT_SHIPPING_CENTS: Cents = 695;

export function subtotal(cart: Cart): Cents {
  let sum = 0;
  for (const line of cart.lines) {
    if (!Number.isInteger(line.qty) || line.qty < 1) {
      throw new Error(`Quantity must be a whole number of at least 1 (${line.sku}: ${line.qty})`);
    }
    sum += findProduct(line.sku).priceCents * line.qty;
  }
  return sum;
}

export function discount(cart: Cart, subtotalCents: Cents): Cents {
  if (!cart.discountCode) return 0;
  const percent = DISCOUNT_CODES[cart.discountCode.toUpperCase()];
  if (percent === undefined) throw new Error(`Unknown discount code: ${cart.discountCode}`);
  return (subtotalCents * percent) / 100;
}

export function shipping(cart: Cart): Cents {
  if (cart.subscription) return 0;
  return FLAT_SHIPPING_CENTS;
}

export function quote(cart: Cart): Quote {
  const subtotalCents = subtotal(cart);
  const discountCents = discount(cart, subtotalCents);
  const shippingCents = shipping(cart);
  return {
    subtotalCents,
    discountCents,
    shippingCents,
    totalCents: subtotalCents - discountCents + shippingCents,
  };
}
