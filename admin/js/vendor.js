// Third-party (vendor) products: shared helpers. Same rules as the Android app (Vendor.kt) and the website checkout (shop/checkout.js).
//
// A product is third-party when it has a vendorId. How the vendor is paid is vendorModel:
//   "cost" (the main way): a fixed cost per item (vendorCost; a size can have its own vendorCost), the shop keeps the rest;
//   "pct": the shop keeps vendorPct percent of the selling price, the vendor gets the rest.
// When an order is placed, every line of a third-party product is stamped with vendorId, vendorName and vendorPay (what the vendor
// gets per item), so changing the product or the vendor later never changes old orders or old reports.

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const isThird = (p) => !!(p && p.vendorId);

/** What the vendor gets for ONE item sold at [price]. [v] is the size (variant) sold, or null for the product's own size. */
export function unitPay(p, v, price) {
  if (!isThird(p)) return 0;
  const sell = Number(price) || 0;
  if (p.vendorModel === "pct") {
    const pct = Math.min(100, Math.max(0, Number(p.vendorPct) || 0));
    return r2((sell * (100 - pct)) / 100);
  }
  const own = v && Number(v.vendorCost) > 0 ? Number(v.vendorCost) : Number(p.vendorCost) || 0;
  return r2(Math.max(0, own));
}

/** The text for a vendor line, e.g. "Fixed cost" or "Commission 20%". */
export const modelLabel = (p) => (p && p.vendorModel === "pct" ? `Commission ${Number(p.vendorPct) || 0}%` : "Fixed cost");
