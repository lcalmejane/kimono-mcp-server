// Basket: lines the shopper has selected before checkout.
export interface BasketLine { sku: string; quantity: number; unitPrice: number }

export function addLine(lines: BasketLine[], line: BasketLine): BasketLine[] {
  const existing = lines.find(item => item.sku === line.sku);
  if (!existing) return [...lines, line];
  return lines.map(item => item.sku === line.sku ? { ...item, quantity: item.quantity + line.quantity } : item);
}

export function basketTotal(lines: BasketLine[]): number {
  return lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
}
