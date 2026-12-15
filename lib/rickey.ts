/**
 * Rickey's weekly inventory list (.xlsx) → Supplier Inventory tab.
 *
 * The sheet has one column per item (row 1 = names), a running log of orders and shipments, and near the
 * bottom two summary rows: "Under making" (= Under production supplier) and "Ready for packing"
 * (= Ready/Waiting for packing supplier). Only product columns listed in RICKEY_COLUMNS are read; boxes,
 * pads, labels and cost columns are ignored. Each listed product gets both numbers replaced (blank = 0).
 */
import { supplierPools } from "./formulas";
import type { CellUpdate, InventoryDoc, SupplierItem } from "./types";

/** Column name in Rickey's file (lower case, single spaces) → ASIN of the Supplier Inventory row it fills. */
export const RICKEY_COLUMNS: Record<string, string> = {
  "wall spring bumper": "B0HSWXJYLT", // Spring Wall Black 1 pack
  "golden stopper": "B0H6JB9PJC", // Gold doorstoppers, single units (shared by Gold 1/2 Pack)
  "chrome stopper": "B073TXK7B6", // CHROME doorstoppers, single units (shared by CHROME 1/2/4/6/10 Pack)
  "black stopper": "B07H95YKYG", // BLACK doorstoppers, single units (shared by BLACK 2/4 Pack)
  "big chrome stopper": "B0DG5VTNRL", // XL CHROME doorstoppers, single units (shared by XL 1/2 Pack)
  "4cm 7white pack": "B082WDJVSV", // White 7 pack 1.57"
  "new 8cm white 10pack": "B0HKWYKB48", // White 10 pack 3.15"
  "new 8cm white 12pack": "B0H1HZV5MY", // White 12 pack 3.15" (the file has this column twice: added up)
  "new 8cm white 6pack": "B0F1CWW3FX", // White 6 pack 3.15"
  "8cm 6pack bag": "B0F1CWW3FX", // same product as above: added up
  "new 8cm white 5pack": "B0D2W4SXCW", // White 5 pack 3.15"
  "12.5cm white 2pack": "B0HM75GC8R", // White 2 pack 5"
  "12.5cm white 3pack": "B0DG32T25H", // White 3 pack 5"
  "12.5cm white 6pack": "B0FK3RY8Y5", // White 6 pack 5"
  "17.5cm white 2pack": "B0F2N1W834", // White 2 pack 7"
  "17.5cm white 4pack": "B0H9SF8RL1", // White 4 pack 7"
  "ring bumper (12+8)": "B0GBLSYLCN", // Rings 12+8
  "ring bumper (6+4)": "B0FK3NXPLP", // Rings 6+4
  "5cm clear 6pack": "B08958WBQN", // Clear 6 pack 2"
  "5cm clear 10pack": "B0DSFDSC9Q", // Clear 10 pack 2"
  "5cm clear 20pack": "B0F5753RF6", // Clear 20 pack 2"
  "5cm clear 14pack": "B0FC2C7VHT", // Clear 14 pack 2"
  "new 8cm clear 4pack": "B0B5XZFX8J", // Clear 4 pack 3.15"
  "2cm clear 30 pack": "B0HKT413YJ", // Clear 30 pack 0.8"
  "2cm clear 12 pack": "B0C6265GPG", // Clear 12 pack 0.8"
  "1.2cm clear 125pack": "B0F21XB9DQ", // Cabinet Bumper Clear 125 pack
};

export const RICKEY_SUPPLIER = "Rickey";

const norm = (v: unknown) =>
  String(v ?? "")
    .replace(/[　\s]+/g, " ")
    .trim()
    .toLowerCase();

const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return null; // text like "200(DE)300(USA)" or a blank
};

export interface RickeyParse {
  date: string | null; // date written next to the summary rows
  products: { asin: string; columns: string[]; ready: number; underProduction: number }[];
  ignored: string[]; // non-product columns that were skipped
  errors: string[];
}

/** rows = the sheet as a 2D array (row 1 first), e.g. from SheetJS sheet_to_json(ws, { header: 1, raw: true }). */
export function parseRickey(rows: unknown[][]): RickeyParse {
  const errors: string[] = [];
  const headerRow = rows.findIndex((r) => (r ?? []).filter((c) => norm(c) in RICKEY_COLUMNS).length >= 5);
  if (headerRow < 0) return { date: null, products: [], ignored: [], errors: ["Couldn't find the row with the item names (e.g. \"Chrome stopper\", \"5cm Clear 6pack\")."] };
  const header = rows[headerRow];
  const findRow = (label: string) => {
    for (let i = rows.length - 1; i > headerRow; i--) {
      const r = rows[i] ?? [];
      if (r.slice(0, 3).some((c) => norm(c).startsWith(label))) return i;
    }
    return -1;
  };
  const underRow = findRow("under making");
  const readyRow = findRow("ready for packing");
  if (underRow < 0) errors.push('No "Under making" row found.');
  if (readyRow < 0) errors.push('No "Ready for packing" row found.');

  const toDate = (v: unknown) => {
    // +12 h: a date cell read in another time zone can land a few hours before midnight of its day
    if (v instanceof Date) return new Date(v.getTime() + 12 * 3600e3).toISOString().slice(0, 10);
    if (typeof v === "number" && v > 30000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10);
    return null;
  };
  const date = toDate((rows[underRow] ?? [])[0]) ?? toDate((rows[readyRow] ?? [])[0]);

  const byAsin = new Map<string, { asin: string; columns: string[]; ready: number; underProduction: number }>();
  const ignored: string[] = [];
  header.forEach((h, col) => {
    const name = norm(h);
    if (!name || name === "date") return;
    const asin = RICKEY_COLUMNS[name];
    if (!asin) {
      ignored.push(String(h).trim());
      return;
    }
    const p = byAsin.get(asin) ?? { asin, columns: [], ready: 0, underProduction: 0 };
    p.columns.push(String(h).trim());
    p.ready += num((rows[readyRow] ?? [])[col]) ?? 0;
    p.underProduction += num((rows[underRow] ?? [])[col]) ?? 0;
    byAsin.set(asin, p);
  });
  if (byAsin.size === 0) errors.push("None of Rickey's product columns were found.");
  return { date, products: [...byAsin.values()], ignored, errors };
}

export interface RickeyPreviewRow {
  id: string;
  name: string;
  asin: string;
  columns: string[];
  oldReady: number | null;
  newReady: number;
  oldUnder: number | null;
  newUnder: number;
}

/**
 * Updates for the Supplier Inventory tab. Doorstopper pools keep their numbers on one row: other pack sizes
 * of the same pool are cleared so nothing is counted twice. Supplier name becomes Rickey on the rows filled.
 */
export function rickeyUpdates(doc: InventoryDoc, parsed: RickeyParse) {
  const items = (doc.supplier?.groups ?? []).flatMap((g) => g.children);
  const { ofItem } = supplierPools(doc);
  const updates: CellUpdate[] = [];
  const preview: RickeyPreviewRow[] = [];
  const missing: string[] = [];
  const set = (it: SupplierItem, field: "ready" | "underProduction" | "supplierName", value: number | string | null) =>
    updates.push({ country: "SUPPLIER", id: it.id, field, value } as CellUpdate);
  for (const p of parsed.products) {
    const it = items.find((i) => i.asin === p.asin);
    if (!it) {
      missing.push(`${p.columns.join(" + ")} (${p.asin})`);
      continue;
    }
    preview.push({ id: it.id, name: it.name, asin: p.asin, columns: p.columns, oldReady: it.ready, newReady: p.ready, oldUnder: it.underProduction, newUnder: p.underProduction });
    if (it.ready !== p.ready) set(it, "ready", p.ready);
    if (it.underProduction !== p.underProduction) set(it, "underProduction", p.underProduction);
    if ((it.supplierName ?? "").trim() !== RICKEY_SUPPLIER) set(it, "supplierName", RICKEY_SUPPLIER);
    for (const other of ofItem.get(it.id)?.members ?? []) {
      if (other.id === it.id) continue;
      if (other.ready) set(other, "ready", null);
      if (other.underProduction) set(other, "underProduction", null);
    }
  }
  return { updates, preview, missing };
}
