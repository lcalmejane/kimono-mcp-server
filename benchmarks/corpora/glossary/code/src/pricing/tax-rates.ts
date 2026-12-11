// Value added tax rates by country, applied to the net price of a line.
const rates: Record<string, number> = { FR: 0.2, DE: 0.19, ES: 0.21, IT: 0.22 };

export function grossPrice(net: number, country: string): number {
  const rate = rates[country] ?? 0;
  return Math.round(net * (1 + rate) * 100) / 100;
}
