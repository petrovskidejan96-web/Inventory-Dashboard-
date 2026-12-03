/**
 * Proboxx → OTW columns.
 *
 * Proboxx doesn't publish public API docs, so this adapter is written against a generic
 * "list shipments" endpoint and reads the most common field names. Once you have the real
 * response format, only `normalize()` below needs adjusting.
 *
 * Rule used: every open shipment's units go into one column of its destination country, chosen by
 *   freight mode   — AIR when the shipment's mode/method/service mentions "air", otherwise SEA
 *   destination    — AWD / FBA / 3rd party warehouse when the shipment says so, otherwise the
 *                    country's default (USA → AWD, UK / CA / DE+FR+IT+ES → FBA)
 * e.g. a US sea shipment to AWD → "OTW - AWD (SEA)". A destination the country has no column for
 * falls back to the default. The "… to FBA" transfer columns are not filled from Proboxx.
 *
 * Env: PROBOXX_API_URL (full URL of the shipments endpoint), PROBOXX_API_KEY,
 *      PROBOXX_AUTH_HEADER (optional, default "Authorization: Bearer <key>").
 *
 * Alternative without code changes: have Proboxx (or Zapier/Make) POST to /api/ingest.
 */
import { COUNTRY_OTW, type CellUpdate, type Country, type OtwField } from "./types";

export function proboxxConfigured(): boolean {
  return Boolean(process.env.PROBOXX_API_URL && process.env.PROBOXX_API_KEY);
}

interface Shipment {
  country: string; // US | UK | EU | CA
  eta: number; // epoch ms (Infinity when unknown)
  delivered: boolean;
  mode: "SEA" | "AIR";
  destType: "AWD" | "FBA" | "3PL" | null;
  lines: { asin?: string; sku?: string; units: number }[];
}

type Json = Record<string, unknown>;
const pick = (o: Json, ...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);

const COUNTRY_ALIASES: Record<string, Country["id"]> = {
  US: "US", USA: "US", "UNITED STATES": "US",
  CA: "CA", CANADA: "CA",
  UK: "UK", GB: "UK", "UNITED KINGDOM": "UK",
  EU: "EU", DE: "EU", FR: "EU", IT: "EU", ES: "EU", GERMANY: "EU",
};

function normalize(raw: unknown): Shipment[] {
  const list = (Array.isArray(raw) ? raw : (pick(raw as Json, "shipments", "data", "items", "results") as unknown[])) ?? [];
  return list.map((s) => {
    const o = s as Json;
    const status = String(pick(o, "status", "state", "shipmentStatus") ?? "").toLowerCase();
    const eta = Date.parse(String(pick(o, "eta", "estimatedArrival", "estimated_arrival", "arrivalDate", "eta_date") ?? ""));
    const dest = String(pick(o, "destinationCountry", "destination_country", "country", "destination") ?? "").toUpperCase();
    const modeText = String(pick(o, "mode", "shippingMode", "shipping_mode", "transportMode", "transport_mode", "method", "service", "freightType") ?? "");
    const destText = String(
      pick(o, "destinationType", "destination_type", "warehouseType", "destinationWarehouse", "destination_warehouse", "warehouse", "deliverTo", "consignee") ?? "",
    );
    const lines = ((pick(o, "items", "lines", "products", "cargo") as Json[]) ?? []).map((l) => ({
      asin: pick(l, "asin", "ASIN") as string | undefined,
      sku: pick(l, "sku", "SKU", "sellerSku", "seller_sku") as string | undefined,
      units: Number(pick(l, "units", "quantity", "qty", "totalUnits", "total_units") ?? 0),
    }));
    return {
      country: COUNTRY_ALIASES[dest] ?? dest,
      eta: Number.isNaN(eta) ? Infinity : eta,
      delivered: /deliver|received|closed|complete/.test(status),
      mode: /air|express/i.test(modeText) ? "AIR" : "SEA",
      destType: /awd|warehousing and distribution/i.test(destText)
        ? "AWD"
        : /3pl|third|3rd|external/i.test(destText)
          ? "3PL"
          : /fba|amazon/i.test(destText)
            ? "FBA"
            : null,
      lines,
    };
  });
}

const DEFAULT_DEST: Record<Country["id"], "AWD" | "FBA"> = { US: "AWD", UK: "FBA", EU: "FBA", CA: "FBA" };

/** The OTW column a shipment's units belong in, for its destination country. */
export function otwFieldFor(country: Country["id"], destType: Shipment["destType"], mode: Shipment["mode"]): OtwField {
  const wanted = (dest: "AWD" | "FBA" | "3PL"): OtwField =>
    (({ AWD: { SEA: "otwAwdSea", AIR: "otwAwdAir" }, FBA: { SEA: "otwFbaSea", AIR: "otwFbaAir" }, "3PL": { SEA: "otw3plSea", AIR: "otw3plAir" } }) as const)[dest][mode];
  const f = wanted(destType ?? DEFAULT_DEST[country]);
  return COUNTRY_OTW[country].includes(f) ? f : wanted(DEFAULT_DEST[country]);
}

export async function proboxxOtwUpdates(asinBySku: Map<string, string>): Promise<CellUpdate[]> {
  const header = process.env.PROBOXX_AUTH_HEADER || "Authorization";
  const value = header === "Authorization" ? `Bearer ${process.env.PROBOXX_API_KEY}` : process.env.PROBOXX_API_KEY!;
  const res = await fetch(process.env.PROBOXX_API_URL!, { headers: { [header]: value, accept: "application/json" } });
  if (!res.ok) throw new Error(`Proboxx API failed: ${res.status} ${await res.text()}`);
  const shipments = normalize(await res.json()).filter((s) => !s.delivered && s.country in COUNTRY_OTW);

  // country|asin|field → units
  const totals = new Map<string, number>();
  for (const s of shipments) {
    const country = s.country as Country["id"];
    const field = otwFieldFor(country, s.destType, s.mode);
    for (const l of s.lines) {
      const asin = l.asin ?? (l.sku ? asinBySku.get(l.sku) : undefined);
      if (!asin || !l.units) continue;
      const key = `${country}|${asin}|${field}`;
      totals.set(key, (totals.get(key) ?? 0) + l.units);
    }
  }
  return [...totals].map(([key, units]) => {
    const [country, asin, field] = key.split("|") as [Country["id"], string, OtwField];
    return { country, asin, field, value: units };
  });
}
