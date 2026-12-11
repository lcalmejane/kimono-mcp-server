// RMA handler: the warehouse approves or rejects a return merchandise authorization.
export interface Rma { id: string; sku: string; quantity: number; condition: 'new' | 'opened' | 'damaged'; approved?: boolean }

/** Warehouse check of a returned parcel: damaged goods are refused, opened goods are accepted within 14 days. */
export function inspectRma(rma: Rma, daysSinceDelivery: number): Rma {
  const approved = rma.condition === 'new' || (rma.condition === 'opened' && daysSinceDelivery <= 14);
  return { ...rma, approved };
}
