// Invoice builder: numbers and totals the invoice issued once an order is paid.
export interface InvoiceLine { sku: string; quantity: number; unitPrice: number }
export interface Invoice { number: string; customerId: string; lines: InvoiceLine[]; total: number; issuedAt: Date }

let sequence = 0;

export function buildInvoice(customerId: string, lines: InvoiceLine[]): Invoice {
  sequence += 1;
  const total = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  return { number: `INV-${String(sequence).padStart(6, '0')}`, customerId, lines, total, issuedAt: new Date() };
}
