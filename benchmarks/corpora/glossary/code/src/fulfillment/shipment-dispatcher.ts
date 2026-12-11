// Shipment dispatcher: hands parcels to a carrier and prints the documents that travel with them.
export interface Parcel { id: string; weightKg: number; items: Array<{ sku: string; quantity: number }> }
export interface Shipment { parcelId: string; carrier: string; trackingNumber: string; contents: string }

/** Picks the carrier by weight, then renders the list of items that goes inside the parcel. */
export function dispatchShipment(parcel: Parcel): Shipment {
  const carrier = parcel.weightKg > 30 ? 'freight' : 'postal';
  const contents = parcel.items.map(item => `${item.quantity} x ${item.sku}`).join('\n');
  return { parcelId: parcel.id, carrier, trackingNumber: `${carrier.toUpperCase()}-${parcel.id}`, contents };
}
