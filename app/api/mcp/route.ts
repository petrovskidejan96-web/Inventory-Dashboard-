/**
 * A small MCP server (Streamable HTTP, stateless JSON responses) so Claude — or any MCP client —
 * can read the dashboard and fill in columns. Add it in Claude as a custom connector:
 *   URL:  https://<your-app>/api/mcp
 *   Auth: header  Authorization: Bearer <INGEST_TOKEN>
 *         or, for clients that cannot set headers (Claude custom connectors):
 *         URL  https://<your-app>/api/mcp?token=<INGEST_TOKEN>
 */
import { NextResponse } from "next/server";
import { hasBasicAuth, hasIngestToken, hasIngestTokenInUrl, ingestToken } from "@/lib/auth";
import { monthsAmazon, monthsFba, monthsTotal, otwTotal, packSizeOf, productKey, supplierNewOrder, supplierPools } from "@/lib/formulas";
import { applyUpdates, loadDoc, saveDoc, setArrivals, storageConfigured, validArrival, validateUpdate } from "@/lib/store";
import { runOut } from "@/lib/plan";
import {
  COUNTRY_OTW,
  LEGACY_OTW,
  NUMERIC_FIELDS,
  OTW_LABELS,
  PROBOXX_OTW,
  SUPPLIER_NUMBER_FIELDS,
  SUPPLIER_TEXT_FIELDS,
  legacyOtwTarget,
  type CellUpdate,
  type InventoryDoc,
  type LegacyOtwField,
} from "@/lib/types";

export const dynamic = "force-dynamic";

const SERVER_INFO = { name: "strongest-home-inventory", version: "1.1.0" };
const COUNTRY_ENUM = ["US", "UK", "EU", "CA"];
const OTW_HELP = (Object.keys(COUNTRY_OTW) as (keyof typeof COUNTRY_OTW)[])
  .map((c) => `${c}: ${COUNTRY_OTW[c].map((f) => `${f} (${OTW_LABELS[f]})`).join(", ")}`)
  .join("; ");

const TOOLS = [
  {
    name: "get_inventory",
    description:
      "Read the inventory dashboard: every parent with its child products, the columns Amazon, External Warehouse, " +
      "receiving, the country's on-the-way (OTW) columns, otwTotal, Last 30 days sales, and the two Month-to-stock formulas " +
      "(total = Amazon + External Warehouse + receiving + all OTW). US and UK rows also have monthsToStockCurrentPlusOtwToFba = " +
      "(Amazon + otwAwdToFba on US, Amazon + otwFbaSea + otwFbaAir on UK) / last30. The ...90 versions use monthly sales = last90 / 3 instead of last30. OTW columns per country — " + OTW_HELP + ".",
    inputSchema: {
      type: "object",
      properties: { country: { type: "string", enum: COUNTRY_ENUM, description: "Limit to one country section." } },
    },
  },
  {
    name: "get_supplier_inventory",
    description:
      "Read the Supplier Inventory tab: per product Ready/Waiting for packing, Under production, Total Inventory Supplier " +
      "(Ready + Under production − Sending Inventory across all marketplaces × units per pack), New Order from Supplier All MP " +
      "(sum of Future order across marketplaces × units per pack; doorstoppers are produced as single units), Supplier Name and Supplier Link.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_low_stock",
    description: "List products whose Month to stock (Amazon only, or total pipeline) is below a threshold.",
    inputSchema: {
      type: "object",
      properties: {
        country: { type: "string", enum: COUNTRY_ENUM },
        months: { type: "number", description: "Threshold in months (default 2)." },
        basis: { type: "string", enum: ["amazon", "total"], description: "Which month-to-stock column (default amazon)." },
      },
    },
  },
  {
    name: "update_inventory",
    description:
      "Write numbers into the dashboard. Identify a row by ASIN (updates every row with that ASIN in the country) " +
      "or by row id. Country tabs (US/UK/EU/CA) take fields: amazon, externalWarehouse, receiving, last30, last90 (units ordered in the last 90 days), sending, futureOrder, " +
      "plus that country's OTW columns — " + OTW_HELP + ". " +
      "Proboxx sea/air freight goes in the (SEA)/(AIR) columns; 'to FBA' columns are transfers from AWD or the 3rd party warehouse into FBA. " +
      "Old names otw1/otw2 still work and go to the country's first/second OTW column. " +
      "country SUPPLIER takes " + [...SUPPLIER_NUMBER_FIELDS, ...SUPPLIER_TEXT_FIELDS].join(", ") + " (names/links as text).",
    inputSchema: {
      type: "object",
      required: ["updates"],
      properties: {
        updates: {
          type: "array",
          items: {
            type: "object",
            required: ["country", "field", "value"],
            properties: {
              country: { type: "string", enum: [...COUNTRY_ENUM, "SUPPLIER"] },
              asin: { type: "string" },
              id: { type: "string" },
              field: { type: "string", enum: [...NUMERIC_FIELDS, ...LEGACY_OTW, ...SUPPLIER_NUMBER_FIELDS, ...SUPPLIER_TEXT_FIELDS] },
              value: { type: ["number", "string", "null"] },
            },
          },
        },
      },
    },
  },
  {
    name: "add_product",
    description:
      "Add a product row (child) under an existing parent on a country tab, e.g. a new ASIN under 'Strip Bumpers' on UK. " +
      "All its numbers start empty; fill them with update_inventory. Refuses if the ASIN is already under that parent.",
    inputSchema: {
      type: "object",
      required: ["country", "parent", "name"],
      properties: {
        country: { type: "string", enum: COUNTRY_ENUM },
        parent: { type: "string", description: "Existing parent name on that tab (case-insensitive), e.g. 'Strip Bumpers'." },
        name: { type: "string", description: "Product name shown in the row." },
        asin: { type: "string" },
      },
    },
  },
  {
    name: "set_arrivals",
    description:
      "Store the shipments on their way to Amazon FBA for one country tab, with their estimated arrival dates. It REPLACES " +
      "every arrival on that tab, so send all open shipments for the tab in one call (an empty list clears them). " +
      "The dashboard uses them for the 'Runs out at Amazon' column and the Action list (runs out before the next shipment). " +
      "One entry per (shipment, ASIN): asin, units, ref (Proboxx shipment number, e.g. SEA-0925), mode SEA|AIR, " +
      "date (YYYY-MM-DD the units should reach the Amazon warehouse, or null if unknown) and basis: " +
      "'window' = start of Proboxx delivery_window; 'port' = port arrival (actual, else planned) + 14 days sea / + 5 days air; " +
      "'departure' = departure (actual, else planned) + 35 days sea / + 10 days air; 'rough' = not departed: today + 50 days sea / + 14 days air.",
    inputSchema: {
      type: "object",
      required: ["country", "arrivals"],
      properties: {
        country: { type: "string", enum: COUNTRY_ENUM },
        arrivals: {
          type: "array",
          items: {
            type: "object",
            required: ["asin", "units", "ref", "mode", "date", "basis"],
            properties: {
              asin: { type: "string" },
              units: { type: "number" },
              ref: { type: "string" },
              mode: { type: "string", enum: ["SEA", "AIR"] },
              date: { type: ["string", "null"], description: "YYYY-MM-DD or null" },
              basis: { type: "string", enum: ["window", "port", "departure", "rough"] },
            },
          },
        },
      },
    },
  },
];

const round = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);

function flatten(doc: InventoryDoc, country?: string) {
  return doc.countries
    .filter((c) => !country || c.id === country)
    .map((c) => ({
      country: c.id,
      label: c.label,
      lastSync: c.sync?.lastSyncedAt ?? null,
      parents: c.groups.map((g) => ({
        parent: g.name,
        children: g.children.map((ch) => ({
          id: ch.id,
          name: ch.name,
          asin: ch.asin,
          amazon: ch.amazon,
          externalWarehouse: ch.externalWarehouse,
          receiving: ch.receiving,
          ...Object.fromEntries(COUNTRY_OTW[c.id].map((f) => [f, ch[f] ?? null])),
          otwTotal: otwTotal(ch),
          last30: ch.last30,
          last90: ch.last90 ?? null,
          monthsToStockAmazon: round(monthsAmazon(ch)),
          monthsToStockTotal: round(monthsTotal(ch)),
          ...(c.id === "US" || c.id === "UK" ? { monthsToStockCurrentPlusOtwToFba: round(monthsFba(ch, c.id)) } : {}),
          monthsToStockAmazon90: round(monthsAmazon(ch, 90)),
          monthsToStockTotal90: round(monthsTotal(ch, 90)),
          ...(c.id === "US" || c.id === "UK" ? { monthsToStockCurrentPlusOtwToFba90: round(monthsFba(ch, c.id, 90)) } : {}),
          sendingInventory: ch.sending ?? null,
          futureOrder: ch.futureOrder ?? null,
          ...(() => {
            if (!ch.asin) return {};
            const ro = runOut(ch, c.id, new Date().toISOString().slice(0, 10));
            return { runsOutAtAmazon: ro.date, daysLeftAtAmazon: ro.daysLeft, nextArrival: ro.next, runOutStatus: ro.status };
          })(),
        })),
      })),
    }));
}

function supplierView(doc: InventoryDoc) {
  const { totals: t, ofItem } = supplierPools(doc);
  return (doc.supplier?.groups ?? []).map((g) => ({
    parent: g.name,
    children: g.children.map((it) => {
      const sending = t.sending.get(productKey(it)) ?? 0;
      return {
        id: it.id,
        name: it.name,
        asin: it.asin,
        unitsPerPack: packSizeOf(it),
        readyWaitingForPacking: it.ready,
        underProduction: it.underProduction,
        sendingInventoryAllMarketplaces: sending,
        totalInventorySupplier: ofItem.get(it.id)?.total ?? 0,
        sharesUnitsWith: (ofItem.get(it.id)?.members ?? []).filter((m) => m.id !== it.id).map((m) => m.name),
        futureOrderAllMarketplacesPacks: t.futureOrder.get(productKey(it)) ?? 0,
        newOrderFromSupplierAllMarketplaces: supplierNewOrder(it, t.futureOrder.get(productKey(it)) ?? 0),
        supplierName: it.supplierName,
        supplierLink: it.supplierLink,
      };
    }),
  }));
}

async function callTool(name: string, args: Record<string, unknown>) {
  const doc = await loadDoc();
  if (name === "get_inventory") return flatten(doc, args.country as string | undefined);
  if (name === "get_supplier_inventory") return supplierView(doc);
  if (name === "list_low_stock") {
    const limit = typeof args.months === "number" ? args.months : 2;
    const basis = args.basis === "total" ? "total" : "amazon";
    return flatten(doc, args.country as string | undefined).flatMap((c) =>
      c.parents.flatMap((p) =>
        p.children
          .filter((ch) => {
            const m = basis === "total" ? ch.monthsToStockTotal : ch.monthsToStockAmazon;
            return m !== null && m < limit;
          })
          .map((ch) => ({ country: c.country, parent: p.parent, ...ch })),
      ),
    );
  }
  if (name === "update_inventory") {
    if (!storageConfigured()) throw new Error("Dashboard storage is not configured, so updates can't be saved.");
    const updates = args.updates;
    if (!Array.isArray(updates) || !updates.every(validateUpdate)) {
      throw new Error("updates must be [{ country, asin|id, field, value }]");
    }
    // Tag each value with where it came from, so the dashboard shows the right dot,
    // and stamp "last update" on every tab that received data.
    const list = updates as CellUpdate[];
    const sourceOf = (u: CellUpdate) =>
      u.country === "SUPPLIER"
        ? "api"
        : u.field === "amazon" || u.field === "last30" || u.field === "last90" || u.field === "externalWarehouse"
          ? "amazon"
          : (PROBOXX_OTW as string[]).includes(
                (LEGACY_OTW as readonly string[]).includes(u.field) ? legacyOtwTarget(u.country, u.field as LegacyOtwField) : u.field,
              )
            ? "proboxx"
            : "api";
    let applied = 0;
    const notFound: CellUpdate[] = [];
    for (const src of ["amazon", "proboxx", "api"] as const) {
      const part = list.filter((u) => sourceOf(u) === src);
      if (!part.length) continue;
      const r = applyUpdates(doc, part, src);
      applied += r.applied;
      notFound.push(...r.notFound);
    }
    const now = new Date().toISOString();
    for (const c of doc.countries) {
      const mine = list.filter((u) => u.country === c.id);
      if (!mine.length) continue;
      const fields = [...new Set(mine.map((u) => u.field))].join(", ");
      c.sync = { lastSyncedAt: now, status: "ok", message: `Claude updated ${mine.length} values (${fields}).` };
    }
    await saveDoc(doc);
    return { applied, notFound };
  }
  if (name === "set_arrivals") {
    if (!storageConfigured()) throw new Error("Dashboard storage is not configured, so changes can't be saved.");
    const list = Array.isArray(args.arrivals) ? args.arrivals : null;
    if (!list || !list.every(validArrival)) throw new Error("arrivals must be [{ asin, units, ref, mode: SEA|AIR, date: YYYY-MM-DD|null, basis }]");
    const result = setArrivals(doc, String(args.country), list);
    await saveDoc(doc);
    return result;
  }
  if (name === "add_product") {
    if (!storageConfigured()) throw new Error("Dashboard storage is not configured, so changes can't be saved.");
    const country = doc.countries.find((c) => c.id === args.country);
    if (!country) throw new Error(`Unknown country: ${String(args.country)}`);
    const parentName = String(args.parent ?? "").trim().toLowerCase();
    const group = country.groups.find((g) => g.name.trim().toLowerCase() === parentName);
    if (!group) {
      throw new Error(`No parent "${String(args.parent)}" on ${country.id}. Parents: ${country.groups.map((g) => g.name).join(", ")}`);
    }
    const productName = String(args.name ?? "").trim();
    if (!productName) throw new Error("name is required");
    const asin = typeof args.asin === "string" && args.asin.trim() ? args.asin.trim().toUpperCase() : null;
    if (asin && group.children.some((ch) => ch.asin === asin)) {
      throw new Error(`${asin} is already under "${group.name}" on ${country.id}.`);
    }
    const child = {
      id: `${country.id}-n${Date.now().toString(36)}`,
      name: productName,
      asin,
      amazon: null, externalWarehouse: null, receiving: null,
      ...Object.fromEntries(COUNTRY_OTW[country.id].map((f) => [f, null])),
      last30: null, last90: null, sending: null, futureOrder: null,
    };
    group.children.push(child);
    await saveDoc(doc);
    return { added: { country: country.id, parent: group.name, ...child } };
  }
  throw new Error(`Unknown tool: ${name}`);
}

type RpcMessage = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: Record<string, unknown> };

async function handle(msg: RpcMessage) {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: (msg.params?.protocolVersion as string) || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Inventory dashboard for Strongest Home. Use get_inventory to read it and update_inventory to fill in columns.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name as string;
      const args = (msg.params?.arguments as Record<string, unknown>) ?? {};
      try {
        const data = await callTool(name, args);
        return reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { result: data } });
      } catch (err) {
        return reply({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
      }
    }
    default:
      return error(-32601, `Method not found: ${msg.method}`);
  }
}

export async function POST(req: Request) {
  if (!hasIngestToken(req.headers) && !hasIngestTokenInUrl(req.url) && !(process.env.DASHBOARD_PASSWORD && hasBasicAuth(req.headers))) {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, { status: 401 });
  }
  const body = (await req.json().catch(() => null)) as RpcMessage | RpcMessage[] | null;
  if (!body) return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });

  const messages = Array.isArray(body) ? body : [body];
  const requests = messages.filter((m) => m.id !== undefined && m.id !== null);
  if (!requests.length) return new Response(null, { status: 202 }); // notifications only
  const responses = await Promise.all(requests.map(handle));
  return NextResponse.json(Array.isArray(body) ? responses : responses[0]);
}

/** Explains a rejected token without revealing it: only whether it is set and the lengths. */
function notAcceptedReason(url: string): string {
  const expected = ingestToken();
  let given = "";
  try {
    given = new URL(url).searchParams.get("token")?.trim() ?? "";
  } catch {}
  if (!expected) return "Token not accepted: INGEST_TOKEN is not set for this deployment (add it in Vercel for Production, then redeploy).";
  if (!given) return "Token not accepted: no ?token= in the URL.";
  return `Token not accepted: the URL token has ${given.length} characters, INGEST_TOKEN in Vercel has ${expected.length} and starts with "${expected.slice(0, 3)}". Copy the value again exactly.`;
}

export async function GET(req: Request) {
  // Also a quick browser check for the connector URL: says whether the token is accepted.
  const ok = hasIngestToken(req.headers) || hasIngestTokenInUrl(req.url);
  const msg = ok
    ? "Token OK. This MCP endpoint accepts POST (Streamable HTTP, JSON responses)."
    : notAcceptedReason(req.url);
  return new Response(msg, { status: ok ? 405 : 401, headers: { allow: "POST" } });
}

export async function DELETE() {
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}
