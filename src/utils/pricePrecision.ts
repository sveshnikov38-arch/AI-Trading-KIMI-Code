export function formatPricePrecision(price: number): number {
  if (!Number.isFinite(price) || price <= 0) return price;
  if (price < 0.0001) return Number(price.toPrecision(6));
  if (price < 1) return Number(price.toFixed(6));
  return Number(price.toFixed(5));
}

export function formatPriceStr(price?: number): string {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return '0.00000';
  if (price < 0.0001) return price.toPrecision(6);
  if (price < 1) return price.toFixed(6);
  return price.toFixed(5);
}
