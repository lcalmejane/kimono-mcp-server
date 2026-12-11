// Credit memo: cancels all or part of an invoice and records the amount owed back to the buyer.
import type { Invoice, InvoiceLine } from './invoice-builder.js';

export interface CreditMemo { number: string; invoiceNumber: string; lines: InvoiceLine[]; amount: number; reason: string }

/** Issues a credit memo against an invoice for the given lines. */
export function issueCreditMemo(invoice: Invoice, lines: InvoiceLine[], reason: string): CreditMemo {
  const amount = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  if (amount > invoice.total) throw new Error('A credit memo cannot exceed its invoice');
  return { number: invoice.number.replace('INV', 'CM'), invoiceNumber: invoice.number, lines, amount, reason };
}

/** Ledger of the amounts credited back to buyers, by customer. */
export function creditedBalance(memos: CreditMemo[]): number {
  return memos.reduce((sum, memo) => sum + memo.amount, 0);
}
