export type CountryId = "US" | "UK" | "EU" | "CA";

/** On-the-way columns. Each country tab shows only its own subset (COUNTRY_OTW). */
export const OTW_FIELDS = [
  "otwFbaSea",
  "otwFbaAir",
  "otwAwdSea",
  "otwAwdAir",
  "otwAwdToFba",
  "otw3plSea",
  "otw3plAir",
  "otw3plToFba",
] as const;
export type OtwField = (typeof OTW_FIELDS)[number];

export const OTW_LABELS: Record<OtwField, string> = {
  otwFbaSea: "OTW - FBA (SEA)",
  otwFbaAir: "OTW - FBA (AIR)",
  otwAwdSea: "OTW - AWD (SEA)",
  otwAwdAir: "OTW - AWD (AIR)",
  otwAwdToFba: "OTW - AWD to FBA",
  otw3plSea: "OTW - 3rd Party Warehouse (SEA)",
  otw3plAir: "OTW - 3rd Party Warehouse (AIR)",
  otw3plToFba: "OTW - 3rd Party Warehouse to FBA",
};

/** Which OTW columns each country tab has, in display order. */
export const COUNTRY_OTW: Record<CountryId, OtwField[]> = {
  US: ["otwAwdSea", "otwAwdAir", "otwAwdToFba"],
  CA: ["otwFbaSea", "otwFbaAir"],
  UK: ["otwFbaSea", "otwFbaAir", "otwAwdSea", "otwAwdAir", "otwAwdToFba"],
  EU: ["otwFbaSea", "otwFbaAir", "otw3plSea", "otw3plAir", "otw3plToFba"],
};

/** Columns filled from Proboxx shipments (sea / air freight). The "… to FBA" transfers are typed in. */
export const PROBOXX_OTW: OtwField[] = ["otwFbaSea", "otwFbaAir", "otwAwdSea", "otwAwdAir", "otw3plSea", "otw3plAir"];

/**
 * Old OTW-1 / OTW-2 names, still accepted from the API and MCP so older scripts keep working.
 * OTW-1 → the country's first OTW column, OTW-2 → its second.
 */
export const LEGACY_OTW = ["otw1", "otw2"] as const;
export type LegacyOtwField = (typeof LEGACY_OTW)[number];
export function legacyOtwTarget(country: CountryId, field: LegacyOtwField): OtwField {
  return COUNTRY_OTW[country][field === "otw1" ? 0 : 1];
}

/** Number columns on the country tabs (USA, UK, DE+FR+IT+ES, Canada). */
export const NUMERIC_FIELDS = [
  "amazon",
  "externalWarehouse",
  "receiving",
  ...OTW_FIELDS,
  "last30",
  "last90",
  "sending",
  "futureOrder",
] as const;

export type NumericField = (typeof NUMERIC_FIELDS)[number];

/** Columns on the Supplier Inventory tab that are typed in. */
/** packSize = single units the supplier makes per Amazon ASIN (2 for a 2 Pack doorstopper). */
export const SUPPLIER_NUMBER_FIELDS = ["ready", "underProduction", "packSize"] as const;
export const SUPPLIER_TEXT_FIELDS = ["supplierName", "supplierLink"] as const;
export type SupplierNumberField = (typeof SUPPLIER_NUMBER_FIELDS)[number];
export type SupplierTextField = (typeof SUPPLIER_TEXT_FIELDS)[number];
export type SupplierField = SupplierNumberField | SupplierTextField;

/** Where each column is filled from automatically. Anything can still be overwritten by hand. */
export function autoSource(country: string, field: NumericField): string | null {
  if (field === "amazon") return "Amazon MCP · FBA available + FC processing";
  if (field === "last30") return "Amazon MCP · units ordered";
  if (field === "last90") return "Amazon MCP · units ordered";
  if (field === "externalWarehouse" && country === "US") return "Amazon MCP · AWD available";
  // USA OTW columns come from Amazon's AWD data via the daily sync, not from Proboxx.
  if (country === "US" && field === "otwAwdSea") return "Amazon MCP · inbound to AWD";
  if (country === "US" && field === "otwAwdToFba") return "Amazon MCP · AWD → FBA shipments";
  // The daily sync fills FBA (SEA/AIR) from Proboxx; the other OTW columns are typed in.
  if (field === "otwFbaSea" || field === "otwFbaAir") return "Proboxx MCP";
  return null;
}

export type CellSource = "sheet" | "amazon" | "proboxx" | "manual" | "api";
export type CellMeta = { source: CellSource; at: string };

export interface Child {
  id: string;
  name: string;
  asin: string | null;
  sourceRow?: number;
  amazon: number | null;
  externalWarehouse: number | null;
  receiving: number | null;
  otwFbaSea?: number | null;
  otwFbaAir?: number | null;
  otwAwdSea?: number | null;
  otwAwdAir?: number | null;
  otwAwdToFba?: number | null;
  otw3plSea?: number | null;
  otw3plAir?: number | null;
  otw3plToFba?: number | null;
  last30: number | null;
  /** Units ordered in the last 90 days (Month to stock 90-day columns use it ÷ 3). */
  last90?: number | null;
  /** Shipments on their way to Amazon with their estimated arrival (filled by the daily sync from Proboxx). */
  arrivals?: Arrival[];
  /** Sending Inventory — typed in. Subtracted from the supplier's stock on the Supplier tab. */
  sending: number | null;
  /** Future order — typed in. Summed over all marketplaces on the Supplier tab. */
  futureOrder: number | null;
  /** Where each value last came from and when. */
  meta?: Partial<Record<NumericField, CellMeta>>;
}

export interface Group {
  id: string;
  name: string;
  sourceRow?: number;
  children: Child[];
}

export interface ColumnLabels {
  items: string;
  asin: string;
  amazon: string;
  externalWarehouse: string;
  receiving: string;
  last30: string;
  monthsAmazon: string;
  monthsTotal: string;
}

export interface SyncState {
  lastSyncedAt?: string;
  status?: "ok" | "partial" | "error";
  message?: string;
  /** Business Report ids (per marketplace) still being generated by Amazon; the next sync collects them. */
  pendingReports?: Record<string, string>;
}

export interface Country {
  id: CountryId;
  label: string;
  marketplaceIds: string[];
  columnLabels: ColumnLabels;
  groups: Group[];
  sync?: SyncState;
}

export interface SupplierItem {
  id: string;
  name: string;
  asin: string | null;
  ready: number | null;
  underProduction: number | null;
  /** Units per pack: Sending Inventory and Future order (Amazon packs) are multiplied by this
   *  to get the single units the supplier produces. 1 for products made as packs. */
  packSize?: number | null;
  supplierName: string | null;
  supplierLink: string | null;
  meta?: Partial<Record<SupplierField, CellMeta>>;
}

export interface SupplierGroup {
  id: string;
  name: string;
  children: SupplierItem[];
}

/** A shipment on its way to an Amazon warehouse (FBA), from Proboxx: when it should arrive and how many units of this product. */
export interface Arrival {
  /** Estimated date the units reach the Amazon warehouse (YYYY-MM-DD), null when not known yet. */
  date: string | null;
  units: number;
  /** Proboxx shipment number, e.g. SEA-0925. */
  ref: string;
  mode: "SEA" | "AIR";
  /** How the date was worked out: Proboxx delivery window, port arrival + 2 weeks, departure + transit, or a rough guess. */
  basis: "window" | "port" | "departure" | "rough";
}

/** Planning settings for the Action list, shared by everyone. */
export interface PlanSettings {
  /** Stock cover to aim for, in months (Amazon + warehouses + on the way). */
  targetMonths: number;
  /** Months from placing a supplier order until it is on sale (production + shipping). */
  leadMonths: number;
  /** USA: move AWD stock to FBA when FBA cover drops below this many months. */
  awdTriggerMonths: number;
}
export const DEFAULT_PLAN: PlanSettings = { targetMonths: 4, leadMonths: 2.5, awdTriggerMonths: 1.5 };

export interface InventoryDoc {
  source: string;
  settings?: PlanSettings;
  sheetLastUpdated: string | null;
  importedAt: string;
  updatedAt?: string;
  countries: Country[];
  supplier: { groups: SupplierGroup[] };
}

/** One cell edit. `country: "SUPPLIER"` targets the Supplier Inventory tab. */
export type CellUpdate =
  | { country: Country["id"]; id?: string; asin?: string; field: NumericField | LegacyOtwField; value: number | null }
  | { country: "SUPPLIER"; id?: string; asin?: string; field: SupplierNumberField; value: number | null }
  | { country: "SUPPLIER"; id?: string; asin?: string; field: SupplierTextField; value: string | null };
