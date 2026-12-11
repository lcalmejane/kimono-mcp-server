// SKU registry: assigns a stock keeping unit to every new product variant.
export interface Variant { productId: string; size?: string; color?: string }

const registry = new Map<string, Variant>();

/** Builds the SKU of a variant, for example TSHIRT-RED-M, and registers it. */
export function assignSku(variant: Variant): string {
  const sku = [variant.productId, variant.color, variant.size].filter(Boolean).join('-').toUpperCase();
  if (registry.has(sku)) throw new Error(`SKU already assigned: ${sku}`);
  registry.set(sku, variant);
  return sku;
}

export function lookupSku(sku: string): Variant | undefined { return registry.get(sku); }
