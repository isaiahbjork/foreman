export type Cadence = { every: number; unit: "week" | "month" };

export type Subscription = {
  id: string;
  sku: string;
  startedOn: string; // YYYY-MM-DD
  cadence: Cadence;
};

function parseDay(day: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Not a date: ${day}`);
  return new Date(`${day}T00:00:00Z`);
}

function formatDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// The next `count` renewal dates after the start date.
export function renewals(sub: Subscription, count: number): string[] {
  const out: string[] = [];
  const date = parseDay(sub.startedOn);
  for (let i = 0; i < count; i++) {
    if (sub.cadence.unit === "week") {
      date.setUTCDate(date.getUTCDate() + 7 * sub.cadence.every);
    } else {
      date.setUTCMonth(date.getUTCMonth() + sub.cadence.every);
    }
    out.push(formatDay(date));
  }
  return out;
}
