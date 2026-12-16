/**
 * Action list + run-out dates. Everything here is worked out from numbers already on the dashboard:
 * stock, on-the-way, sales, Proboxx arrival dates (Child.arrivals) and the Supplier Inventory tab.
 */
import { n, packSizeOf, productKey, supplierPools } from "./formulas";
import { DEFAULT_PLAN, type Arrival, type Child, type Country, type InventoryDoc, type PlanSettings, type SupplierItem } from "./types";

const DAY = 864e5;
export const MONTH_DAYS = 30.4;
/** Products selling fewer units a month than this stay off the Action list. */
export const MIN_RATE = 5;
/** Suggested supplier orders smaller than this are left out. */
export const MIN_ORDER = 100;

/**
 * Units sold per month, the safer of the two: last 30 days, or the 90-day average. When a product was out of
 * stock the 30-day number drops and would make the stock look like it lasts much longer.
 */
export function salesRate(c: Partial<Child>): number {
  return Math.max(n(c.last30), n(c.last90) / 3);
}

/** Stock already at (or arriving into) Amazon FBA: Amazon + receiving, and on USA the AWD → FBA transfers. */
export function fbaStock(c: Partial<Child>, country: Country["id"]): number {
  return n(c.amazon) + n(c.receiving) + (country === "US" ? n(c.otwAwdToFba) : 0);
}

/** Everything we own for this marketplace: FBA, warehouses/AWD and every OTW column. */
export function pipelineUnits(c: Partial<Child>): number {
  return (
    n(c.amazon) + n(c.receiving) + n(c.externalWarehouse) +
    n(c.otwFbaSea) + n(c.otwFbaAir) + n(c.otwAwdSea) + n(c.otwAwdAir) + n(c.otwAwdToFba) +
    n(c.otw3plSea) + n(c.otw3plAir) + n(c.otw3plToFba)
  );
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (day: string, days: number) => iso(new Date(new Date(day + "T12:00:00Z").getTime() + days * DAY));
export const daysBetween = (a: string, b: string) => Math.round((new Date(b + "T12:00:00Z").getTime() - new Date(a + "T12:00:00Z").getTime()) / DAY);

export interface RunOut {
  rate: number; // units / month
  fba: number; // units at FBA now
  date: string | null; // when FBA stock runs out at the current rate (null: not selling)
  daysLeft: number | null;
  next: Arrival | null; // the next shipment into FBA
  nextKnown: boolean; // next has a date
  gapDays: number | null; // days out of stock before `next` arrives (> 0 = a gap)
  awd: number; // USA: AWD stock that can refill FBA
  emptyNow: boolean; // nothing sellable at Amazon today (units may still be moving in)
  movingIn: number; // USA: units already moving from AWD to FBA
  /** gap: runs out before the next shipment · none: nothing on the way · undated: on the way, date unknown ·
   *  ok: next shipment lands in time · awd: USA, AWD can refill FBA · idle: not selling */
  status: "gap" | "none" | "undated" | "ok" | "awd" | "idle";
}

/** When this product runs out at Amazon, and whether the next shipment lands before that. */
export function runOut(c: Child, country: Country["id"], today: string): RunOut {
  const rate = salesRate(c);
  const fba = fbaStock(c, country);
  const awd = country === "US" ? n(c.externalWarehouse) : 0;
  const arrivals = (c.arrivals ?? []).filter((a) => a.units > 0);
  const dated = arrivals.filter((a) => a.date).sort((a, b) => (a.date! < b.date! ? -1 : 1));
  const next = dated[0] ?? arrivals[0] ?? null;
  const emptyNow = n(c.amazon) + n(c.receiving) <= 0;
  const movingIn = country === "US" ? n(c.otwAwdToFba) : 0;
  if (rate <= 0) return { rate, fba, date: null, daysLeft: null, next, nextKnown: !!next?.date, gapDays: null, awd, emptyNow, movingIn, status: "idle" };
  const daysLeft = Math.floor((fba / rate) * MONTH_DAYS);
  const date = addDays(today, daysLeft);
  let gapDays: number | null = null;
  if (next?.date) gapDays = Math.max(0, daysBetween(date, next.date));
  const otwToFba = n(c.otwFbaSea) + n(c.otwFbaAir) + n(c.otw3plToFba) + n(c.otwAwdSea) + n(c.otwAwdAir);
  const status: RunOut["status"] =
    country === "US" && awd > 0
      ? "awd"
      : next?.date
        ? gapDays && gapDays > 0
          ? "gap"
          : "ok"
        : next || otwToFba > 0
          ? "undated"
          : "none";
  return { rate, fba, date, daysLeft, next, nextKnown: !!next?.date, gapDays, awd, emptyNow, movingIn, status };
}

export interface ActionRow {
  country: Country["id"];
  countryLabel: string;
  child: Child;
  rate: number;
  qty: number; // suggested quantity (Amazon packs; units for AWD → FBA)
  note: string;
  ro: RunOut;
  extra?: Record<string, number | string | null>;
}

export interface ReorderRow {
  key: string;
  item: SupplierItem; // the pool's main supplier row
  supplier: string;
  needUnits: number; // single units needed over target + lead time, all marketplaces
  haveUnits: number; // at supplier: ready + under production − already sending
  orderUnits: number; // suggested order (single units)
  members: string[];
  byMarket: { label: string; units: number }[];
  noData: boolean; // the supplier's Ready / Under production were never entered
}

export interface Plan {
  settings: PlanSettings;
  gaps: ActionRow[];
  awdToFba: ActionRow[];
  sendNow: ActionRow[];
  reorder: ReorderRow[];
}

/** The four lists of the Action tab. */
export function buildPlan(doc: InventoryDoc, today: string): Plan {
  const s = { ...DEFAULT_PLAN, ...(doc.settings ?? {}) };
  const items = (doc.supplier?.groups ?? []).flatMap((g) => g.children);
  const itemOf = new Map(items.map((i) => [productKey(i), i]));
  const { ofItem } = supplierPools(doc);
  const gaps: ActionRow[] = [];
  const awdToFba: ActionRow[] = [];
  const sendNow: ActionRow[] = [];
  // pool key → demand
  const demand = new Map<string, { units: number; byMarket: Map<string, number> }>();
  // supplier stock still free for new Sending, per pool (single units), shared by every marketplace
  const freeUnits = new Map<string, number>();
  const readyOf = new Map<string, number>(); // ready units per pool before any suggestion

  for (const c of doc.countries)
    for (const g of c.groups)
      for (const ch of g.children) {
        if (!ch.asin) continue;
        const ro = runOut(ch, c.id, today);
        const rate = ro.rate;
        if (rate < MIN_RATE) continue; // ignore products that hardly sell
        const base = { country: c.id, countryLabel: c.label, child: ch, rate, ro };

        // 1) runs out before the next shipment arrives, or nothing is on the way
        if (ro.daysLeft !== null && ((ro.daysLeft <= 75 && (ro.status === "gap" || ro.status === "none")) || (ro.daysLeft <= 21 && ro.status === "undated")))
          gaps.push({ ...base, qty: Math.ceil(rate * s.targetMonths), note: ro.status });

        // 2) USA: move AWD stock to FBA
        if (c.id === "US" && n(ch.externalWarehouse) > 0) {
          const fbaMonths = ro.fba / rate;
          if (fbaMonths < s.awdTriggerMonths) {
            const want = Math.ceil(rate * Math.max(2, s.awdTriggerMonths + 1) - ro.fba);
            const qty = Math.min(n(ch.externalWarehouse), Math.max(0, want));
            if (qty > 0) awdToFba.push({ ...base, qty, note: "", extra: { fbaMonths: Math.round(fbaMonths * 10) / 10, awd: n(ch.externalWarehouse) } });
          }
        }

        // 3) + 4) against the supplier
        const item = itemOf.get(productKey(ch));
        const pool = item ? ofItem.get(item.id) : undefined;
        const pack = item ? packSizeOf(item) : 1;
        const pipe = pipelineUnits(ch) + n(ch.sending) + n(ch.futureOrder);
        const short = Math.max(0, rate * s.targetMonths - pipe);
        if (pool && short > 0) {
          // only stock that is READY can be sent now (not what is still being made)
          if (!freeUnits.has(pool.key)) {
            const ready = Math.max(0, pool.members.reduce((t, m) => t + n(m.ready), 0) - pool.sendingUnits);
            freeUnits.set(pool.key, ready);
            readyOf.set(pool.key, ready);
          }
          const free = freeUnits.get(pool.key)!;
          const packs = Math.min(Math.ceil(short), Math.floor(free / pack));
          if (packs > 0) {
            freeUnits.set(pool.key, free - packs * pack);
            const supplier = pool.members.map((m) => m.supplierName).find(Boolean) ?? null;
            sendNow.push({ ...base, qty: packs, note: "", extra: { months: Math.round((pipelineUnits(ch) / rate) * 10) / 10, supplier, readyUnits: readyOf.get(pool.key)! } });
          }
        }
        if (pool) {
          const need = Math.max(0, rate * (s.targetMonths + s.leadMonths) - pipe) * pack;
          const d = demand.get(pool.key) ?? { units: 0, byMarket: new Map() };
          d.units += need;
          if (need > 0) d.byMarket.set(c.label, (d.byMarket.get(c.label) ?? 0) + need);
          demand.set(pool.key, d);
        }
      }

  const reorder: ReorderRow[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const pool = ofItem.get(it.id);
    if (!pool || seen.has(pool.key)) continue;
    seen.add(pool.key);
    const d = demand.get(pool.key);
    if (!d || d.units <= 0) continue;
    const main = pool.members.find((m) => n(m.ready) + n(m.underProduction) > 0) ?? pool.members[0];
    const have = Math.max(0, pool.total);
    const order = Math.ceil(d.units - have);
    if (order < MIN_ORDER) continue;
    const noData = pool.members.every((m) => m.ready === null && m.underProduction === null);
    reorder.push({
      key: pool.key,
      item: main,
      supplier: pool.members.map((m) => m.supplierName).find(Boolean) ?? "—",
      needUnits: Math.ceil(d.units),
      haveUnits: have,
      orderUnits: Math.ceil(order / 50) * 50,
      members: pool.members.map((m) => m.name),
      byMarket: [...d.byMarket].map(([label, units]) => ({ label, units: Math.ceil(units) })),
      noData,
    });
  }

  const byDays = (a: ActionRow, b: ActionRow) => (a.ro.daysLeft ?? 1e9) - (b.ro.daysLeft ?? 1e9);
  gaps.sort((a, b) => byDays(a, b) || b.rate - a.rate);
  awdToFba.sort(byDays);
  sendNow.sort(byDays);
  reorder.sort((a, b) => Number(a.noData) - Number(b.noData) || a.supplier.localeCompare(b.supplier) || b.orderUnits - a.orderUnits);
  return { settings: s, gaps, awdToFba, sendNow, reorder };
}
