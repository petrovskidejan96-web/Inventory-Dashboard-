import { Redis } from "@upstash/redis";
import { defaultPackSize, productKey } from "./formulas";
import seed from "@/data/inventory.seed.json";
import type { Arrival, CellSource, CellUpdate, InventoryDoc, LegacyOtwField } from "./types";
import {
  COUNTRY_OTW,
  LEGACY_OTW,
  NUMERIC_FIELDS,
  SUPPLIER_NUMBER_FIELDS,
  SUPPLIER_TEXT_FIELDS,
  legacyOtwTarget,
} from "./types";

const KEY = "inventory:v1";

function redis(): Redis | null {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return new Redis({ url, token });
}

export function storageConfigured(): boolean {
  return redis() !== null;
}

/**
 * Replace the old OTW-1 / OTW-2 columns with the per-country OTW columns, keeping the numbers:
 * OTW-1 → the country's first OTW column (US: AWD SEA, others: FBA SEA),
 * OTW-2 → its second (US: AWD AIR, others: FBA AIR). Safe to run more than once.
 */
function convertLegacyOtw(doc: InventoryDoc) {
  for (const c of doc.countries) {
    const labels = c.columnLabels as unknown as Record<string, unknown>;
    for (const f of LEGACY_OTW) delete labels[f];
    for (const g of c.groups)
      for (const ch of g.children) {
        const row = ch as unknown as Record<string, unknown>;
        const meta = (ch.meta ?? {}) as Record<string, unknown>;
        for (const f of LEGACY_OTW) {
          if (!(f in row)) continue;
          const target = legacyOtwTarget(c.id, f as LegacyOtwField);
          if (row[target] === undefined || row[target] === null) {
            row[target] = row[f] ?? null;
            if (meta[f]) meta[target] = meta[f];
          }
          delete row[f];
          delete meta[f];
        }
        for (const f of COUNTRY_OTW[c.id]) if (row[f] === undefined) row[f] = null;
        if (ch.meta) ch.meta = meta as typeof ch.meta;
      }
  }
}

function seedDoc(): InventoryDoc {
  const doc = structuredClone(seed) as unknown as InventoryDoc;
  convertLegacyOtw(doc);
  addMissingSupplierRows(doc);
  for (const g of doc.supplier.groups)
    for (const it of g.children) if (it.packSize === undefined) it.packSize = defaultPackSize(g.name, it.name);
  return doc;
}

export async function loadDoc(): Promise<InventoryDoc> {
  const r = redis();
  if (!r) return seedDoc();
  const stored = await r.get<InventoryDoc>(KEY);
  if (stored) return migrate(stored);
  const fresh = seedDoc();
  await r.set(KEY, fresh);
  return fresh;
}

/** Bring data saved by an older version up to date without losing edits. */
function migrate(doc: InventoryDoc): InventoryDoc {
  convertLegacyOtw(doc);
  const fresh = seedDoc();
  const seedChildren = new Map(
    fresh.countries.flatMap((c) => c.groups.flatMap((g) => g.children.map((ch) => [ch.id, ch] as const))),
  );
  for (const c of doc.countries)
    for (const g of c.groups)
      for (const ch of g.children) {
        const s = seedChildren.get(ch.id);
        if (ch.sending === undefined) ch.sending = s?.sending ?? null;
        if (ch.futureOrder === undefined) ch.futureOrder = s?.futureOrder ?? null;
      }
  if (!doc.supplier) doc.supplier = fresh.supplier;
  addMissingSupplierRows(doc);
  for (const g of doc.supplier.groups)
    for (const it of g.children) if (it.packSize === undefined) it.packSize = defaultPackSize(g.name, it.name);
  return doc;
}

const NEW_SUPPLIER_GROUP = { id: "S-added", name: "Added from marketplace tabs" };
const groupKey = (name: string) => name.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Every product with an ASIN on a marketplace tab gets a row on the Supplier Inventory tab.
 * Rows added to a tab later (by hand or with add_product) are put under the supplier group with the
 * same name as their group on that tab, or under "Added from marketplace tabs". Runs on every load;
 * the ids are fixed, so a row is added once.
 */
export function addMissingSupplierRows(doc: InventoryDoc) {
  if (!doc.supplier) return;
  const known = new Set(doc.supplier.groups.flatMap((g) => g.children.map(productKey)));
  for (const c of doc.countries)
    for (const g of c.groups)
      for (const ch of g.children) {
        if (!ch.asin) continue;
        const key = productKey(ch);
        if (known.has(key)) continue;
        known.add(key);
        let group = doc.supplier.groups.find((sg) => groupKey(sg.name) === groupKey(g.name));
        if (!group) {
          group = doc.supplier.groups.find((sg) => sg.id === NEW_SUPPLIER_GROUP.id);
          if (!group) {
            group = { ...NEW_SUPPLIER_GROUP, children: [] };
            doc.supplier.groups.push(group);
          }
        }
        group.children.push({
          id: `S-${c.id}-${ch.asin}`,
          name: ch.name,
          asin: ch.asin,
          ready: null,
          underProduction: null,
          packSize: defaultPackSize(group.name, ch.name),
          supplierName: null,
          supplierLink: null,
        });
      }
}

export async function saveDoc(doc: InventoryDoc): Promise<void> {
  const r = redis();
  if (!r) throw new Error("Storage is not configured (set KV_REST_API_URL and KV_REST_API_TOKEN).");
  doc.updatedAt = new Date().toISOString();
  await r.set(KEY, doc);
}

/** Replace stored data with the spreadsheet import (used by "Reset to sheet"). */
export async function resetToSeed(): Promise<InventoryDoc> {
  const fresh = seedDoc();
  await saveDoc(fresh);
  return fresh;
}

export function validateUpdate(u: unknown): u is CellUpdate {
  if (!u || typeof u !== "object") return false;
  const x = u as Record<string, unknown>;
  if (typeof x.country !== "string" || !(typeof x.id === "string" || typeof x.asin === "string")) return false;
  if (typeof x.field !== "string") return false;
  const isNumber = x.value === null || (typeof x.value === "number" && Number.isFinite(x.value));
  if (x.country === "SUPPLIER") {
    if ((SUPPLIER_NUMBER_FIELDS as readonly string[]).includes(x.field)) return isNumber;
    if ((SUPPLIER_TEXT_FIELDS as readonly string[]).includes(x.field))
      return x.value === null || (typeof x.value === "string" && x.value.length <= 2000);
    return false;
  }
  return ([...NUMERIC_FIELDS, ...LEGACY_OTW] as readonly string[]).includes(x.field) && isNumber;
}

/** Apply cell edits in place. An ASIN update hits every row with that ASIN on that tab. */
export function applyUpdates(doc: InventoryDoc, updates: CellUpdate[], source: CellSource) {
  const at = new Date().toISOString();
  let applied = 0;
  const notFound: CellUpdate[] = [];
  for (const raw of updates) {
    // Old OTW-1 / OTW-2 names land in the country's first / second OTW column.
    const u =
      raw.country !== "SUPPLIER" && (LEGACY_OTW as readonly string[]).includes(raw.field)
        ? ({ ...raw, field: legacyOtwTarget(raw.country, raw.field as LegacyOtwField) } as CellUpdate)
        : raw;
    // An OTW column the country doesn't have (e.g. 3rd Party Warehouse on USA) is refused.
    if (u.country !== "SUPPLIER" && u.field.startsWith("otw") && !(COUNTRY_OTW[u.country] as string[]).includes(u.field)) {
      notFound.push(raw);
      continue;
    }
    let hit = false;
    const groups =
      u.country === "SUPPLIER"
        ? doc.supplier?.groups ?? []
        : doc.countries.find((c) => c.id === u.country)?.groups ?? [];
    for (const g of groups) {
      for (const row of g.children) {
        const match = u.id ? row.id === u.id : row.asin === u.asin;
        if (!match) continue;
        const value = typeof u.value === "string" ? u.value.trim() || null : u.value;
        (row as unknown as Record<string, unknown>)[u.field] = value;
        row.meta = { ...(row.meta ?? {}), [u.field]: { source, at } };
        hit = true;
        applied++;
      }
    }
    if (!hit) notFound.push(raw);
  }
  return { applied, notFound };
}

/**
 * Replace the shipments on their way (with arrival dates) for every row of one marketplace tab.
 * Rows whose ASIN isn't in `arrivals` get an empty list. Returns the ASINs that aren't on the tab.
 */
export function setArrivals(doc: InventoryDoc, country: string, arrivals: (Arrival & { asin: string })[]): { rows: number; notFound: string[] } {
  const c = doc.countries.find((x) => x.id === country);
  if (!c) return { rows: 0, notFound: arrivals.map((a) => a.asin) };
  const byAsin = new Map<string, Arrival[]>();
  for (const a of arrivals) {
    const list = byAsin.get(a.asin) ?? [];
    list.push({ date: a.date, units: a.units, ref: a.ref, mode: a.mode, basis: a.basis });
    byAsin.set(a.asin, list);
  }
  const seen = new Set<string>();
  let rows = 0;
  for (const g of c.groups)
    for (const ch of g.children) {
      if (!ch.asin) continue;
      ch.arrivals = (byAsin.get(ch.asin) ?? []).slice().sort((x, y) => (x.date ?? "9") < (y.date ?? "9") ? -1 : 1);
      if (byAsin.has(ch.asin)) { seen.add(ch.asin); rows++; }
    }
  doc.updatedAt = new Date().toISOString();
  return { rows, notFound: [...byAsin.keys()].filter((a) => !seen.has(a)) };
}

export function validArrival(x: unknown): x is Arrival & { asin: string } {
  const a = x as Record<string, unknown>;
  return (
    !!a && typeof a.asin === "string" && typeof a.units === "number" && Number.isFinite(a.units) &&
    typeof a.ref === "string" && (a.mode === "SEA" || a.mode === "AIR") &&
    (a.date === null || (typeof a.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.date))) &&
    ["window", "port", "departure", "rough"].includes(a.basis as string)
  );
}
