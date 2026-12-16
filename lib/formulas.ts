import { NUMERIC_FIELDS, OTW_FIELDS, type Child, type NumericField, type Country, type SupplierItem } from "./types";

export const n = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Which sales the Month to stock columns divide by: the last 30 days, or the monthly average of the last 90 days. */
export type SalesBasis = 30 | 90;

/** Monthly sales: Last 30 days sales, or Last 90 days sales ÷ 3. */
export function monthlySales(c: Partial<Child>, basis: SalesBasis = 30): number {
  return basis === 90 ? n(c.last90) / 3 : n(c.last30);
}

/** Month to stock only Amazon inventory  =  Amazon / monthly sales  (sheet column I). */
export function monthsAmazon(c: Partial<Child>, basis: SalesBasis = 30): number | null {
  const sales = monthlySales(c, basis);
  if (sales <= 0) return null;
  return n(c.amazon) / sales;
}

/** Total units on the way, all OTW columns of the row. */
export function otwTotal(c: Partial<Child>): number {
  return OTW_FIELDS.reduce((s, f) => s + n(c[f]), 0);
}

/** Total pipeline = Amazon + External Warehouse + receiving + every OTW column. */
export function pipeline(c: Partial<Child>): number {
  return n(c.amazon) + n(c.externalWarehouse) + n(c.receiving) + otwTotal(c);
}

/** Month to stock by the last 30 (or 90) days  =  total pipeline / monthly sales. */
export function monthsTotal(c: Partial<Child>, basis: SalesBasis = 30): number | null {
  const sales = monthlySales(c, basis);
  if (sales <= 0) return null;
  return pipeline(c) / sales;
}

/** Tabs with the "Month to stock - Current stock + OTW to FBA" column, and what counts as on the way to FBA there. */
export const FBA_MONTHS_COUNTRIES = ["US", "UK"] as const;
/** USA: Amazon + OTW - AWD to FBA. UK: Amazon + OTW - FBA (SEA) + OTW - FBA (AIR). */
export function stockToFba(c: Partial<Child>, country: Country["id"]): number {
  return country === "US" ? n(c.amazon) + n(c.otwAwdToFba) : n(c.amazon) + n(c.otwFbaSea) + n(c.otwFbaAir);
}

/** Month to stock - Current stock + OTW to FBA  =  stockToFba / monthly sales (USA and UK). */
export function monthsFba(c: Partial<Child>, country: Country["id"], basis: SalesBasis = 30): number | null {
  const sales = monthlySales(c, basis);
  if (sales <= 0) return null;
  return stockToFba(c, country) / sales;
}

/** Same thresholds as the sheet's conditional formatting on columns I and J. */
export function stockLevel(months: number | null): "low" | "mid" | "ok" | "none" {
  if (months === null) return "none";
  if (months < 2) return "low";
  if (months < 4) return "mid";
  return "ok";
}

export function sumChildren(children: Child[]) {
  const t = Object.fromEntries(NUMERIC_FIELDS.map((f) => [f, 0])) as Record<NumericField, number>;
  for (const c of children) for (const f of NUMERIC_FIELDS) t[f] += n(c[f]);
  return t;
}

// ── Supplier Inventory tab ───────────────────────────────────────────────────

/** Rows are matched across tabs by ASIN; items without an ASIN (e.g. floor stoppers) by name. */
export function productKey(p: { asin: string | null; name: string }): string {
  return p.asin ? p.asin : `name:${p.name.toLowerCase().replace(/\bdoor\b/g, "").replace(/\s+/g, " ").trim()}`;
}

/** Per product: Sending Inventory and Future order summed over every marketplace tab. */
export function marketplaceTotals(countries: Country[]) {
  const sending = new Map<string, number>();
  const futureOrder = new Map<string, number>();
  for (const c of countries)
    for (const g of c.groups)
      for (const ch of g.children) {
        const k = productKey(ch);
        sending.set(k, (sending.get(k) ?? 0) + n(ch.sending));
        futureOrder.set(k, (futureOrder.get(k) ?? 0) + n(ch.futureOrder));
      }
  return { sending, futureOrder };
}

/**
 * Doorstoppers (regular / wedge, XL, folding, floor) are produced as single units, so an Amazon
 * "2 Pack" ASIN needs 2 units per pack. Everything else is produced as the pack itself (1).
 */
export function defaultPackSize(groupName: string, itemName: string): number {
  if (!/door\s*stopper|doorstopper|floor\s*stopper|wedge/i.test(`${groupName} ${itemName}`)) return 1;
  const m = itemName.match(/(\d+)\s*-?\s*pack/i);
  return m ? Math.max(1, Number(m[1])) : 1;
}

export function packSizeOf(item: SupplierItem): number {
  const p = item.packSize;
  return typeof p === "number" && Number.isFinite(p) && p > 0 ? p : 1;
}

/** New Order from Supplier All MP = SUM(Future order, all MP) × units per pack. */
export function supplierNewOrder(item: SupplierItem, futureOrderAllMp: number): number {
  return futureOrderAllMp * packSizeOf(item);
}

/** Total Inventory Supplier = Ready + Under production − Sending Inventory (all MP) × units per pack. */
export function supplierTotal(item: SupplierItem, sendingAllMp: number): number {
  return n(item.ready) + n(item.underProduction) - sendingAllMp * packSizeOf(item);
}

/**
 * Doorstopper ASINs that differ only by pack size (CHROME 1/2/4/6/10 Pack…) are made from the same
 * single units, so their supplier stock is one shared pool. Everything else is its own pool.
 */
export function poolKeyOf(groupName: string, item: SupplierItem): string {
  if (!/door\s*stopper|doorstopper|floor\s*stopper|wedge/i.test(`${groupName} ${item.name}`)) return `item:${item.id}`;
  const base = item.name
    .replace(/\(?\s*\d+\s*-?\s*pack\s*\)?/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return `pool:${groupName.toLowerCase()}|${base}`;
}

export interface SupplierPool {
  key: string;
  members: SupplierItem[];
  /** Ready + Under production, single units, whole pool. */
  units: number;
  /** Sending Inventory (all MP) × units per pack, whole pool. */
  sendingUnits: number;
  /** Total Inventory Supplier for the pool. */
  total: number;
}

export function supplierPools(doc: { countries: Country[]; supplier?: { groups: { name: string; children: SupplierItem[] }[] } }) {
  const t = marketplaceTotals(doc.countries);
  const byKey = new Map<string, SupplierPool>();
  const ofItem = new Map<string, SupplierPool>();
  for (const g of doc.supplier?.groups ?? [])
    for (const it of g.children) {
      const key = poolKeyOf(g.name, it);
      let pool = byKey.get(key);
      if (!pool) byKey.set(key, (pool = { key, members: [], units: 0, sendingUnits: 0, total: 0 }));
      pool.members.push(it);
      pool.units += n(it.ready) + n(it.underProduction);
      pool.sendingUnits += (t.sending.get(productKey(it)) ?? 0) * packSizeOf(it);
      ofItem.set(it.id, pool);
    }
  for (const p of byKey.values()) p.total = p.units - p.sendingUnits;
  return { pools: [...byKey.values()], ofItem, totals: t };
}

/** Sum of Total Inventory Supplier over the distinct pools the items belong to. */
export function poolTotalOf(items: SupplierItem[], ofItem: Map<string, SupplierPool>): number {
  const seen = new Set<SupplierPool>();
  for (const it of items) {
    const p = ofItem.get(it.id);
    if (p) seen.add(p);
  }
  return [...seen].reduce((s, p) => s + p.total, 0);
}
