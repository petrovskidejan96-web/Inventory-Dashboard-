"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  monthsAmazon,
  monthsFba,
  monthsTotal,
  pipeline,
  productKey,
  stockLevel,
  sumChildren,
  packSizeOf,
  supplierNewOrder,
  poolTotalOf,
  supplierPools,
} from "@/lib/formulas";
import {
  autoSource,
  COUNTRY_OTW,
  OTW_LABELS,
  type CellMeta,
  type CellUpdate,
  type Child,
  type Country,
  type InventoryDoc,
  type NumericField,
  type OtwField,
  type SupplierItem,
} from "@/lib/types";
import { RickeyUpload } from "./RickeyUpload";
import { ActionsView, arrivalText, shortDate } from "./ActionsView";
import { buildPlan, runOut } from "@/lib/plan";
import type { PlanSettings } from "@/lib/types";

const DOMAINS: Record<string, string> = { US: "amazon.com", UK: "amazon.co.uk", EU: "amazon.de", CA: "amazon.ca" };

/** Number columns before the two Month-to-stock formulas: stock, the country's OTW columns, sales. */
const columnsFor = (c: Country): NumericField[] => ["amazon", "externalWarehouse", "receiving", ...COUNTRY_OTW[c.id], "last30", "last90"];
const LAST90_LABEL = "Last 90 days sales";

/** The Month to stock formula columns, 30-day ones first, then the same on 90-day sales (÷ 3). USA and UK add the FBA one. */
type MonthCol = { key: string; label: string; src: string; fn: (c: Partial<Child>) => number | null };
const monthColumnsFor = (c: Country): MonthCol[] => {
  const l = c.columnLabels;
  const s90 = `(${LAST90_LABEL} ÷ 3)`;
  const hasFba = c.id === "US" || c.id === "UK";
  const toFba = c.id === "US" ? "(Amazon + OTW - AWD to FBA)" : "(Amazon + OTW - FBA SEA + AIR)";
  const a30: MonthCol = { key: "a30", label: l.monthsAmazon, src: `Amazon ÷ ${l.last30}`, fn: (x) => monthsAmazon(x, 30) };
  const t30: MonthCol = { key: "t30", label: l.monthsTotal, src: `(stock + all OTW) ÷ ${l.last30}`, fn: (x) => monthsTotal(x, 30) };
  const f30: MonthCol = { key: "f30", label: "Month to stock - Current stock + OTW to FBA", src: `${toFba} ÷ ${l.last30}`, fn: (x) => monthsFba(x, c.id, 30) };
  const a90: MonthCol = { key: "a90", label: "Month to stock only Amazon inventory (90 days)", src: `Amazon ÷ ${s90}`, fn: (x) => monthsAmazon(x, 90) };
  const t90: MonthCol = { key: "t90", label: "Month to stock by the last 90 days", src: `(stock + all OTW) ÷ ${s90}`, fn: (x) => monthsTotal(x, 90) };
  const f90: MonthCol = { key: "f90", label: "Month to stock - Current stock + OTW to FBA (90 days)", src: `${toFba} ÷ ${s90}`, fn: (x) => monthsFba(x, c.id, 90) };
  // USA: the FBA column right after "only Amazon". UK keeps it after the total.
  if (c.id === "US") return [a30, f30, t30, a90, f90, t90];
  if (hasFba) return [a30, t30, f30, a90, t90, f90];
  return [a30, t30, a90, t90];
};
const isOtw = (f: NumericField): f is OtwField => f in OTW_LABELS;
const columnLabel = (c: Country, f: NumericField) =>
  isOtw(f) ? OTW_LABELS[f] : f === "last90" ? LAST90_LABEL : String(c.columnLabels[f as keyof Country["columnLabels"]] ?? f);
/** Typed-in columns shown after the two Month-to-stock formulas. */
const AFTER_COLUMNS: { field: NumericField; label: string }[] = [
  { field: "sending", label: "Sending Inventory" },
  { field: "futureOrder", label: "Future order" },
];

const LOCAL_KEY = "inventory-local-edits-v1";
type TabId = Country["id"] | "SUPPLIER" | "ACTIONS";
type CellValue = number | string | null;
type LocalEdits = Record<string, Record<string, CellValue>>;
type SaveFn = (tab: TabId, rowId: string, field: string, value: CellValue) => void;
/** A message shown in a modal. With onConfirm it asks (Save anyway / Cancel); without, it only informs. */
type Popup = { title: string; lines: string[]; onConfirm?: () => void; confirmLabel?: string };

const fmtInt = (v: number | null | undefined) => (typeof v === "number" ? Math.round(v).toLocaleString("en-US") : "");
const fmtMonths = (v: number | null) => (v === null ? "—" : v.toFixed(2));

function readLocal(): LocalEdits {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}") as LocalEdits;
  } catch {
    return {};
  }
}
function writeLocal(edits: LocalEdits) {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(edits));
  } catch {
    /* storage unavailable */
  }
}

function eachRow(doc: InventoryDoc, fn: (row: Child | SupplierItem) => void) {
  for (const c of doc.countries) for (const g of c.groups) for (const ch of g.children) fn(ch);
  for (const g of doc.supplier?.groups ?? []) for (const it of g.children) fn(it);
}

function applyLocal(doc: InventoryDoc, edits: LocalEdits): InventoryDoc {
  if (!Object.keys(edits).length) return doc;
  const copy = structuredClone(doc);
  eachRow(copy, (row) => {
    const e = edits[row.id];
    if (e) Object.assign(row, e);
  });
  return copy;
}

function timeAgo(iso?: string) {
  if (!iso) return "never";
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB");
}

export default function Dashboard() {
  const [doc, setDoc] = useState<InventoryDoc | null>(null);
  const [persistent, setPersistent] = useState(true);
  const [amazonReady, setAmazonReady] = useState<Record<string, boolean>>({});
  const [tab, setTab] = useState<TabId>("ACTIONS");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [lowOnly, setLowOnly] = useState<null | "low" | "mid">(null);
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<null | Popup>(null);
  const backdropDown = useRef(false);
  // Esc closes a popup (= Cancel), wherever the focus is.
  useEffect(() => {
    if (!blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBlocked(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [blocked]);
  const [error, setError] = useState<string | null>(null);

  const flash = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/inventory", { cache: "no-store" });
      if (!res.ok) throw new Error(`Couldn't load inventory (${res.status})`);
      const json = (await res.json()) as { doc: InventoryDoc; persistent: boolean; amazon: Record<string, boolean> };
      setPersistent(json.persistent);
      setAmazonReady(json.amazon);
      setDoc(json.persistent ? json.doc : applyLocal(json.doc, readLocal()));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save: SaveFn = useCallback(
    async (tabId, rowId, field, value) => {
      if (!doc) return;
      const next = structuredClone(doc);
      eachRow(next, (row) => {
        if (row.id !== rowId) return;
        (row as unknown as Record<string, unknown>)[field] = value;
        row.meta = { ...(row.meta ?? {}), [field]: { source: "manual", at: new Date().toISOString() } } as never;
      });
      setDoc(next);

      if (!persistent) {
        const edits = readLocal();
        edits[rowId] = { ...(edits[rowId] ?? {}), [field]: value };
        writeLocal(edits);
        return;
      }
      const res = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ updates: [{ country: tabId, id: rowId, field, value }] }),
      });
      if (!res.ok) {
        flash("Couldn't save that change — reloading.");
        load();
      }
    },
    [doc, persistent, flash, load],
  );

  /** Several cells at once (e.g. a supplier file upload). Returns true when saved. */
  const saveMany = useCallback(
    async (updates: CellUpdate[]): Promise<boolean> => {
      if (!doc || updates.length === 0) return true;
      if (!persistent) {
        const next = structuredClone(doc);
        const edits = readLocal();
        for (const u of updates) {
          if (!u.id) continue;
          eachRow(next, (row) => {
            if (row.id !== u.id) return;
            (row as unknown as Record<string, unknown>)[u.field] = u.value;
          });
          edits[u.id] = { ...(edits[u.id] ?? {}), [u.field]: u.value as CellValue };
        }
        writeLocal(edits);
        setDoc(next);
        return true;
      }
      const res = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ updates }),
      });
      if (!res.ok) {
        flash("Couldn't save the upload — nothing was changed.");
        return false;
      }
      const json = (await res.json()) as { doc: InventoryDoc };
      setDoc(json.doc);
      return true;
    },
    [doc, persistent, flash],
  );

  const country = tab === "SUPPLIER" || tab === "ACTIONS" ? null : (doc?.countries.find((c) => c.id === tab) ?? null);
  const today = new Date().toISOString().slice(0, 10);
  const plan = useMemo(() => (doc ? buildPlan(doc, today) : null), [doc, today]);

  /** Planning settings of the Action list, shared through the store. */
  const saveSettings = useCallback(
    async (settings: PlanSettings) => {
      if (!doc) return;
      setDoc({ ...doc, settings });
      if (!persistent) return;
      const res = await fetch("/api/inventory", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ settings }),
      });
      if (!res.ok) flash("Couldn't save the settings.");
    },
    [doc, persistent, flash],
  );

  /**
   * Sending Inventory can't exceed what the supplier still has. Returns a message when it would,
   * using the same maths as the Supplier Inventory tab (units per pack, all marketplaces).
   */
  const checkSending = useCallback(
    (countryLabel: string, child: Child, next: number | null): null | { title: string; lines: string[] } => {
      if (!doc || next === null || next <= (child.sending ?? 0)) return null; // lowering is always fine
      const key = productKey(child);
      const item = doc.supplier?.groups.flatMap((g) => g.children).find((i) => productKey(i) === key);
      if (!item) return null; // no supplier row for this product
      const { ofItem } = supplierPools(doc);
      const pool = ofItem.get(item.id);
      if (!pool) return null;
      const pack = packSizeOf(item);
      const stockUnits = pool.units;
      const otherSendingUnits = pool.sendingUnits - (child.sending ?? 0) * pack;
      const availableUnits = stockUnits - otherSendingUnits;
      const shared = pool.members.length > 1 ? pool.members.map((m) => m.name).join(", ") : null;
      const neededUnits = next * pack;
      if (neededUnits <= availableUnits) return null;
      const availablePacks = Math.max(0, Math.floor(availableUnits / pack));
      return {
        title: "Not enough supplier inventory",
        lines: [
          `You entered ${fmtInt(next)} for ${child.name} (${countryLabel}), but the supplier only has ${fmtInt(availablePacks)} available.`,
          pack > 1
            ? `That's ${fmtInt(Math.max(0, availableUnits))} single units ÷ ${pack} per pack; ${fmtInt(next)} packs would need ${fmtInt(neededUnits)} units.`
            : "",
          `Total Inventory Supplier: ${fmtInt(stockUnits)} ready + under production` +
            (otherSendingUnits > 0 ? ` − ${fmtInt(otherSendingUnits)} already being sent from other rows/marketplaces.` : ".") +
            (shared ? ` Units are shared by ${shared}.` : ""),
          "The value was not saved.",
        ].filter(Boolean),
      };
    },
    [doc],
  );

  /**
   * Future order: when the supplier already has stock for this product (Ready/Waiting for packing or
   * Under production), say how much before saving a higher number. Only a warning — the user can save anyway.
   */
  const checkFuture = useCallback(
    (countryLabel: string, child: Child, next: number | null): null | Popup => {
      if (!doc || next === null || next <= (child.futureOrder ?? 0)) return null; // lowering is always fine
      const key = productKey(child);
      const item = doc.supplier?.groups.flatMap((g) => g.children).find((i) => productKey(i) === key);
      if (!item) return null;
      const { ofItem, totals } = supplierPools(doc);
      const pool = ofItem.get(item.id);
      const members = pool?.members ?? [item];
      const ready = members.reduce((s, m) => s + (m.ready ?? 0), 0);
      const production = members.reduce((s, m) => s + (m.underProduction ?? 0), 0);
      if (ready + production <= 0) return null; // nothing at the supplier: no need to warn
      const pack = packSizeOf(item);
      const available = pool ? pool.total : ready + production; // after Sending Inventory, all MP
      const otherFutureUnits =
        members.reduce((s, m) => s + (totals.futureOrder.get(productKey(m)) ?? 0) * packSizeOf(m), 0) -
        (child.futureOrder ?? 0) * pack;
      const packs = (units: number) => Math.max(0, Math.floor(units / pack));
      const asPacks = (units: number) =>
        pack > 1 ? `${fmtInt(units)} single units (= ${fmtInt(packs(units))} × ${pack} pack)` : fmtInt(units);
      const shared = members.length > 1 ? members.map((m) => m.name).join(", ") : null;
      return {
        title: "Supplier already has stock",
        lines: [
          `You entered a Future order of ${fmtInt(next)} for ${child.name} (${countryLabel}).`,
          `The supplier already has: Ready/Waiting for packing ${asPacks(ready)} · Under production ${asPacks(production)}.`,
          `Total Inventory Supplier after Sending Inventory (all marketplaces): ${asPacks(available)}.`,
          otherFutureUnits > 0 ? `Future orders already entered on other rows/marketplaces: ${asPacks(otherFutureUnits)}.` : "",
          shared ? `These units are shared by ${shared}.` : "",
          "Save this Future order anyway?",
        ].filter(Boolean),
        confirmLabel: "Save anyway",
      };
    },
    [doc],
  );

  const runSync = useCallback(async () => {
    if (!country) return;
    setSyncing(true);
    flash(`Syncing ${country.label} from Amazon${country.id === "EU" ? " (4 marketplaces)" : ""}…`);
    try {
      const res = await fetch(`/api/sync?country=${country.id}`, { method: "POST" });
      const json = (await res.json()) as { doc?: InventoryDoc; error?: string };
      if (json.doc) setDoc(json.doc);
      const c = json.doc?.countries.find((x) => x.id === country.id);
      flash(json.error ?? c?.sync?.message ?? "Sync finished");
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncing(false);
    }
  }, [country, flash]);

  if (error)
    return (
      <div className="page">
        <div className="notice error">{error}</div>
      </div>
    );
  if (!doc)
    return (
      <div className="page">
        <div className="empty">Loading inventory…</div>
      </div>
    );

  const actionCount = plan ? plan.gaps.length + plan.awdToFba.length + plan.sendNow.length + plan.reorder.length : 0;
  const tabs: { id: TabId; label: string }[] = [
    { id: "ACTIONS", label: "Action list" },
    ...doc.countries.map((c) => ({ id: c.id as TabId, label: c.label })),
    { id: "SUPPLIER", label: "Supplier Inventory" },
  ];
  const visibleGroupIds =
    tab === "SUPPLIER" ? (doc.supplier?.groups ?? []).map((g) => g.id) : (country?.groups ?? []).map((g) => g.id);
  const allOpen = visibleGroupIds.length > 0 && visibleGroupIds.every((id) => open.has(id));

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="page">
      <div className="topbar">
        <div className="title">
          <h1>Inventory</h1>
          <div className="sub">
            Strongest Home · Sheet {doc.sheetLastUpdated ?? "import"}
            {doc.updatedAt ? ` · last change ${timeAgo(doc.updatedAt)}` : ""}
          </div>
        </div>
        <div className="actions">
          <input
            className="search"
            placeholder="Search product, ASIN or supplier"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button className="btn" onClick={() => setOpen(allOpen ? new Set() : new Set(visibleGroupIds))}>
            {allOpen ? "Collapse all" : "Expand all"}
          </button>
          {country && persistent && amazonReady[country.id] && (
            <button
              className="btn"
              onClick={runSync}
              disabled={syncing}
              title="Optional: pull numbers now with the app's own SP-API keys"
            >
              {syncing ? "Syncing…" : `Sync ${country.label}`}
            </button>
          )}
        </div>
      </div>

      {!persistent && (
        <div className="notice">
          Showing the numbers imported from the spreadsheet. Shared storage isn&apos;t connected yet, so any edits you make are
          saved in this browser only. Connect Upstash Redis in Vercel to share edits and enable automatic syncing.
        </div>
      )}

      <div className="tabs">
        {tabs.map((t) => (
          <button
            key={t.id}
            className={`tab ${t.id === tab ? "active" : ""} ${t.id === "SUPPLIER" ? "supplier" : ""} ${t.id === "ACTIONS" ? "actions-tab" : ""}`}
            onClick={() => {
              setTab(t.id);
              setLowOnly(null);
            }}
          >
            {t.label}
            {t.id === "ACTIONS" && actionCount > 0 && <span className="badge">{actionCount}</span>}
          </button>
        ))}
      </div>

      {country ? (
        <CountryView
          today={today}
          country={country}
          query={query}
          lowOnly={lowOnly}
          setLowOnly={setLowOnly}
          open={open}
          setOpen={setOpen}
          toggle={toggle}
          onSave={save}
          checkSending={checkSending}
          checkFuture={checkFuture}
          onBlocked={setBlocked}
        />
      ) : tab === "ACTIONS" ? (
        <ActionsView doc={doc} today={today} onSettings={saveSettings} />
      ) : (
        <SupplierView doc={doc} query={query} open={open} toggle={toggle} onSave={save} onSaveMany={saveMany} />
      )}

      <div className="legend">
        <span>
          <span className="sw" style={{ background: "var(--low)" }} />
          under 2 months
        </span>
        <span>
          <span className="sw" style={{ background: "var(--mid)" }} />
          2–4 months
        </span>
        <span>
          <span className="sw" style={{ background: "var(--ok)" }} />
          4+ months
        </span>
        <span>
          <span className="d" style={{ background: "var(--auto)" }} />
          filled by Amazon (MCP)
        </span>
        <span>
          <span className="d" style={{ background: "var(--proboxx)" }} />
          filled by Proboxx (MCP)
        </span>
        <span>
          <span className="d" style={{ background: "#f29900" }} />
          edited by hand
        </span>
        <span>Click any number to edit it.</span>
      </div>

      {toast && <div className="toast">{toast}</div>}
      {blocked && (
        <div
          className="modal-backdrop"
          // A click outside closes only an info popup, and only when the click started outside too:
          // the popup opens on blur, often in the middle of a click on another cell.
          onMouseDown={(e) => {
            backdropDown.current = e.target === e.currentTarget;
          }}
          onClick={(e) => {
            if (!blocked.onConfirm && backdropDown.current && e.target === e.currentTarget) setBlocked(null);
            backdropDown.current = false;
          }}
        >
          <div className="modal" role="alertdialog" aria-modal="true">
            <h2>⚠️ {blocked.title}</h2>
            {blocked.lines.map((l, i) => (
              <p key={i}>{l}</p>
            ))}
            <div className="modal-actions">
              {blocked.onConfirm ? (
                <>
                  <button className="btn" onClick={() => setBlocked(null)}>
                    Cancel
                  </button>
                  <button
                    className="btn primary"
                    autoFocus
                    onClick={() => {
                      const go = blocked.onConfirm!;
                      setBlocked(null);
                      go();
                    }}
                  >
                    {blocked.confirmLabel ?? "Save"}
                  </button>
                </>
              ) : (
                <button className="btn primary" autoFocus onClick={() => setBlocked(null)}>
                  OK
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Country tabs ───────────────────────────────────────────────────────────────

function CountryView({
  today,
  country,
  query,
  lowOnly,
  setLowOnly,
  open,
  setOpen,
  toggle,
  onSave,
  checkSending,
  checkFuture,
  onBlocked,
}: {
  today: string;
  country: Country;
  query: string;
  lowOnly: null | "low" | "mid";
  setLowOnly: (v: null | "low" | "mid") => void;
  open: Set<string>;
  setOpen: (s: Set<string>) => void;
  toggle: (id: string) => void;
  onSave: SaveFn;
  checkSending: (countryLabel: string, child: Child, next: number | null) => null | Popup;
  checkFuture: (countryLabel: string, child: Child, next: number | null) => null | Popup;
  onBlocked: (msg: Popup) => void;
}) {
  const labels = country.columnLabels;
  const COLUMNS = columnsFor(country);
  const otwCount = COUNTRY_OTW[country.id].length;
  const MONTHS = monthColumnsFor(country);
  const colCount = 2 + COLUMNS.length + MONTHS.length + 1 + AFTER_COLUMNS.length;
  const q = query.trim().toLowerCase();
  const filtering = Boolean(q || lowOnly);

  const groups = useMemo(
    () =>
      country.groups
        .map((g) => {
          let children = g.children;
          if (q && !g.name.toLowerCase().includes(q))
            children = children.filter(
              (c) => c.name.toLowerCase().includes(q) || (c.asin ?? "").toLowerCase().includes(q),
            );
          if (lowOnly) children = children.filter((c) => stockLevel(monthsTotal(c)) === lowOnly);
          return { ...g, children, all: g.children };
        })
        .filter((g) => g.children.length > 0 || !filtering),
    [country, q, lowOnly, filtering],
  );

  const stats = useMemo(() => {
    const kids = country.groups.flatMap((g) => g.children).filter((c) => c.asin);
    const t = sumChildren(kids);
    const levels = kids.map((c) => stockLevel(monthsTotal(c)));
    return {
      amazon: t.amazon,
      pipe: kids.reduce((s, c) => s + pipeline(c), 0),
      last30: t.last30,
      months: t.last30 > 0 ? t.amazon / t.last30 : null,
      low: levels.filter((l) => l === "low").length,
      mid: levels.filter((l) => l === "mid").length,
      skus: kids.length,
    };
  }, [country]);

  const save = (rowId: string, field: string, value: CellValue) => {
    if (field === "sending") {
      const child = country.groups.flatMap((g) => g.children).find((c) => c.id === rowId);
      const problem = child ? checkSending(country.label, child, value as number | null) : null;
      if (problem) {
        onBlocked(problem);
        return;
      }
    }
    if (field === "futureOrder") {
      const child = country.groups.flatMap((g) => g.children).find((c) => c.id === rowId);
      const notice = child ? checkFuture(country.label, child, value as number | null) : null;
      if (notice) {
        onBlocked({ ...notice, onConfirm: () => onSave(country.id, rowId, field, value) });
        return;
      }
    }
    onSave(country.id, rowId, field, value);
  };

  return (
    <>
      <div className="cards">
        <div className="card">
          <div className="label">{labels.amazon}</div>
          <div className="value">{fmtInt(stats.amazon)}</div>
          <div className="hint">units at Amazon · {stats.skus} products</div>
        </div>
        <div className="card">
          <div className="label">Total pipeline</div>
          <div className="value">{fmtInt(stats.pipe)}</div>
          <div className="hint">Amazon + warehouses + on the way</div>
        </div>
        <div className="card">
          <div className="label">{labels.last30}</div>
          <div className="value">{fmtInt(stats.last30)}</div>
          <div className="hint">units sold</div>
        </div>
        <div className={`card ${stockLevel(stats.months)}`}>
          <div className="label">{labels.monthsAmazon}</div>
          <div className="value">{fmtMonths(stats.months)}</div>
          <div className="hint">whole country</div>
        </div>
        <div
          className="card low clickable"
          onClick={() => {
            setLowOnly(lowOnly === "low" ? null : "low");
            setOpen(new Set(country.groups.map((g) => g.id)));
          }}
        >
          <div className="label">Under 2 months (total)</div>
          <div className="value">{stats.low}</div>
          <div className="hint">{lowOnly === "low" ? "showing only these · click to clear" : "click to filter"}</div>
        </div>
        <div
          className="card mid clickable"
          onClick={() => {
            setLowOnly(lowOnly === "mid" ? null : "mid");
            setOpen(new Set(country.groups.map((g) => g.id)));
          }}
        >
          <div className="label">2–4 months (total)</div>
          <div className="value">{stats.mid}</div>
          <div className="hint">{lowOnly === "mid" ? "showing only these · click to clear" : "click to filter"}</div>
        </div>
      </div>

      <div className="syncline">
        Updated by Claude via MCP (Amazon Selling Partner + Proboxx) every day at 8:58 AM ET · last update:{" "}
        <b>{timeAgo(country.sync?.lastSyncedAt)}</b>
        {country.sync?.message ? ` — ${country.sync.message}` : ""}
      </div>

      <div className="sheet-wrap">
        <table className="sheet wide" style={{ minWidth: 980 + COLUMNS.length * 92 }}>
          <colgroup>
            <col style={{ width: 250 }} />
            <col style={{ width: 104 }} />
            {COLUMNS.map((f) => (
              <col key={f} style={{ width: isOtw(f) ? 96 : 88 }} />
            ))}
            {MONTHS.map((m) => (
              <col key={m.key} style={{ width: 104 }} />
            ))}
            <col style={{ width: 150 }} />
            {AFTER_COLUMNS.map((c) => (
              <col key={c.field} style={{ width: 88 }} />
            ))}
          </colgroup>
          <thead>
            <tr className="group-head">
              <th className="items" rowSpan={2}>
                {labels.items}
              </th>
              <th rowSpan={2}>{labels.asin}</th>
              <th colSpan={3} className="band">
                In stock
              </th>
              <th colSpan={otwCount} className="band otw">
                On the way
              </th>
              <th colSpan={2 + MONTHS.length} className="band formula">
                Sales &amp; month to stock
              </th>
              <th className="band runout-band">Run-out</th>
              <th colSpan={AFTER_COLUMNS.length} className="band manual">
                Planning
              </th>
            </tr>
            <tr>
              {COLUMNS.map((f) => {
                const src = autoSource(country.id, f);
                return (
                  <th key={f} className={isOtw(f) ? "otw" : undefined}>
                    {columnLabel(country, f)}
                    <span className="src">{src ?? (isOtw(f) ? "entered manually" : "")}</span>
                  </th>
                );
              })}
              {MONTHS.map((m) => (
                <th key={m.key} className={`formula ${m.key.endsWith("90") ? "d90" : ""}`}>
                  {m.label}
                  <span className="src">{m.src}</span>
                </th>
              ))}
              <th className="runout-h">
                Runs out at Amazon
                <span className="src">{country.id === "US" ? "Amazon + AWD → FBA" : "Amazon"} at the higher of 30-day / 90-day sales · next shipment</span>
              </th>
              {AFTER_COLUMNS.map((c) => (
                <th key={c.field} className="manual">
                  {c.label}
                  <span className="src">entered manually</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.length === 0 && (
              <tr>
                <td colSpan={colCount} className="empty">
                  No products match.
                </td>
              </tr>
            )}
            {groups.map((g) => {
              const isOpen = open.has(g.id) || filtering;
              const tot = sumChildren(g.all.filter((c) => c.asin));
              const totChild = tot as unknown as Child;
              return (
                <Fragment key={g.id}>
                  <tr className={`parent ${isOpen ? "open" : ""}`} onClick={() => toggle(g.id)}>
                    <td className="items">
                      <span className="chev">▸</span> {g.name}
                      <span className="count">{g.all.length} items</span>
                    </td>
                    <td />
                    {COLUMNS.map((f) => (
                      <td key={f} className={`num ${isOtw(f) ? "otw-col" : ""}`}>
                        {fmtInt(tot[f])}
                      </td>
                    ))}
                    {MONTHS.map((m) => {
                      const v = m.fn(totChild);
                      return (
                        <td key={m.key} className={`m ${stockLevel(v)}`}>
                          {fmtMonths(v)}
                        </td>
                      );
                    })}
                    <td />
                    {AFTER_COLUMNS.map((c) => (
                      <td key={c.field} className="num">
                        {fmtInt(tot[c.field]) || ""}
                      </td>
                    ))}
                  </tr>
                  {isOpen &&
                    g.children.map((ch) => {
                      return (
                        <tr className="child" key={ch.id}>
                          <td className="items">{ch.name}</td>
                          <td className="asin">
                            <AsinLink asin={ch.asin} domain={DOMAINS[country.id]} />
                          </td>
                          {COLUMNS.map((f) => (
                            <td key={f} className={`num ${isOtw(f) ? "otw-col" : ""}`}>
                              <NumberCell
                                rowId={ch.id}
                                field={f}
                                label={`${ch.name} ${columnLabel(country, f)}`}
                                value={ch[f] ?? null}
                                meta={ch.meta?.[f]}
                                auto={autoSource(country.id, f)}
                                onSave={save}
                              />
                            </td>
                          ))}
                          {MONTHS.map((m) => {
                            const v = m.fn(ch);
                            return (
                              <td key={m.key} className={`m ${stockLevel(v)}`}>
                                {ch.asin ? fmtMonths(v) : ""}
                              </td>
                            );
                          })}
                          <RunOutCell child={ch} country={country.id} today={today} />
                          {AFTER_COLUMNS.map((c) => (
                            <td key={c.field} className="num manual-col">
                              <NumberCell
                                rowId={ch.id}
                                field={c.field}
                                label={ch.name}
                                value={ch[c.field] ?? null}
                                meta={ch.meta?.[c.field]}
                                auto={null}
                                onSave={save}
                              />
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ── Supplier Inventory tab ─────────────────────────────────────────────────────

function SupplierView({
  doc,
  query,
  open,
  toggle,
  onSave,
  onSaveMany,
}: {
  doc: InventoryDoc;
  query: string;
  open: Set<string>;
  toggle: (id: string) => void;
  onSave: SaveFn;
  onSaveMany: (updates: CellUpdate[]) => Promise<boolean>;
}) {
  const { ofItem, pools, totals } = useMemo(() => supplierPools(doc), [doc]);
  const q = query.trim().toLowerCase();
  const sendingOf = (it: SupplierItem) => totals.sending.get(productKey(it)) ?? 0;
  const futureOf = (it: SupplierItem) => totals.futureOrder.get(productKey(it)) ?? 0;
  const newOrderOf = (it: SupplierItem) => supplierNewOrder(it, futureOf(it));

  const groups = useMemo(
    () =>
      (doc.supplier?.groups ?? [])
        .map((g) => {
          const children =
            q && !g.name.toLowerCase().includes(q)
              ? g.children.filter(
                  (c) =>
                    c.name.toLowerCase().includes(q) ||
                    (c.asin ?? "").toLowerCase().includes(q) ||
                    (c.supplierName ?? "").toLowerCase().includes(q),
                )
              : g.children;
          return { ...g, children, all: g.children };
        })
        .filter((g) => g.children.length > 0 || !q),
    [doc.supplier, q],
  );

  const all = (doc.supplier?.groups ?? []).flatMap((g) => g.children);
  const sum = (items: SupplierItem[], f: (i: SupplierItem) => number) => items.reduce((s, i) => s + f(i), 0);
  const stats = {
    ready: sum(all, (i) => i.ready ?? 0),
    production: sum(all, (i) => i.underProduction ?? 0),
    total: pools.reduce((s, p) => s + p.total, 0),
    newOrder: sum(all, newOrderOf),
    suppliers: new Set(all.map((i) => (i.supplierName ?? "").trim().toLowerCase()).filter(Boolean)).size,
  };
  const save = (rowId: string, field: string, value: CellValue) => onSave("SUPPLIER", rowId, field, value);

  return (
    <>
      <div className="cards">
        <div className="card">
          <div className="label">Ready / Waiting for packing</div>
          <div className="value">{fmtInt(stats.ready)}</div>
          <div className="hint">units at suppliers</div>
        </div>
        <div className="card">
          <div className="label">Under production</div>
          <div className="value">{fmtInt(stats.production)}</div>
          <div className="hint">units being made</div>
        </div>
        <div className={`card ${stats.total < 0 ? "low" : ""}`}>
          <div className="label">Total Inventory Supplier</div>
          <div className="value">{fmtInt(stats.total)}</div>
          <div className="hint">after Sending Inventory, all MP</div>
        </div>
        <div className="card">
          <div className="label">New Order from Supplier All MP</div>
          <div className="value">{fmtInt(stats.newOrder)}</div>
          <div className="hint">units: Future order × units per pack</div>
        </div>
        <div className="card">
          <div className="label">Suppliers</div>
          <div className="value">{stats.suppliers}</div>
          <div className="hint">{all.length} products</div>
        </div>
      </div>

      <RickeyUpload doc={doc} onSaveMany={onSaveMany} />

      <div className="syncline">
        Doorstoppers are produced as single units: Sending Inventory and Future order (entered in Amazon packs on the
        marketplace tabs) are multiplied by <b>Units per pack</b> — e.g. 1,000 × CHROME (2 Pack) = 2,000 units. Total
        Inventory Supplier = Ready + Under production − Sending × units per pack; pack sizes of the same doorstopper
        (e.g. CHROME 1/2/4/6/10 Pack) share one pool of units, marked &quot;shared units&quot;. New Order = SUM(Future order,
        all MP) × units per pack. Sending Inventory above what the supplier has is refused with a warning.
      </div>

      <div className="sheet-wrap">
        <table className="sheet">
          <colgroup>
            <col style={{ width: "21%" }} />
            <col style={{ width: "8.5%" }} />
            <col style={{ width: "6%" }} />
            <col style={{ width: "9%" }} />
            <col style={{ width: "9%" }} />
            <col style={{ width: "10%" }} />
            <col style={{ width: "10%" }} />
            <col style={{ width: "11%" }} />
            <col style={{ width: "18%" }} />
          </colgroup>
          <thead>
            <tr>
              <th className="items">Items</th>
              <th>ASIN</th>
              <th className="manual">
                Units per pack<span className="src">single units in 1 ASIN</span>
              </th>
              <th className="manual">
                Ready/Waiting for packing supplier<span className="src">entered manually</span>
              </th>
              <th className="manual">
                Under production supplier<span className="src">entered manually</span>
              </th>
              <th className="formula">
                Total Inventory Supplier<span className="src">Ready + Under production − Sending (all MP) × units per pack</span>
              </th>
              <th className="formula">
                New Order from Supplier All MP<span className="src">SUM of Future order, all MP × units per pack</span>
              </th>
              <th className="manual">
                Supplier Name<span className="src">entered manually</span>
              </th>
              <th className="manual">
                Supplier Link<span className="src">entered manually</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {groups.length === 0 && (
              <tr>
                <td colSpan={9} className="empty">
                  No products match.
                </td>
              </tr>
            )}
            {groups.map((g) => {
              const isOpen = open.has(g.id) || Boolean(q);
              const ready = sum(g.all, (i) => i.ready ?? 0);
              const prod = sum(g.all, (i) => i.underProduction ?? 0);
              const total = poolTotalOf(g.all, ofItem);
              const newOrder = sum(g.all, newOrderOf);
              const names = [...new Set(g.all.map((i) => i.supplierName?.trim()).filter(Boolean))];
              return (
                <Fragment key={g.id}>
                  <tr className={`parent ${isOpen ? "open" : ""}`} onClick={() => toggle(g.id)}>
                    <td className="items">
                      <span className="chev">▸</span> {g.name}
                      <span className="count">{g.all.length} items</span>
                    </td>
                    <td />
                    <td />
                    <td className="num">{fmtInt(ready)}</td>
                    <td className="num">{fmtInt(prod)}</td>
                    <td className={`m total ${total < 0 ? "low" : ""}`}>{fmtInt(total)}</td>
                    <td className="m total">{fmtInt(newOrder)}</td>
                    <td className="text-muted">{names.join(", ")}</td>
                    <td />
                  </tr>
                  {isOpen &&
                    g.children.map((it) => {
                      const sending = sendingOf(it);
                      const pool = ofItem.get(it.id);
                      const total = pool?.total ?? 0;
                      const shared = pool && pool.members.length > 1 ? pool.members : null;
                      const newOrder = newOrderOf(it);
                      return (
                        <tr className="child" key={it.id}>
                          <td className="items">{it.name}</td>
                          <td className="asin">
                            <AsinLink asin={it.asin} domain={DOMAINS.US} />
                          </td>
                          <td className="num manual-col">
                            <NumberCell
                              rowId={it.id}
                              field="packSize"
                              label={it.name}
                              value={packSizeOf(it)}
                              meta={it.meta?.packSize}
                              auto={null}
                              onSave={save}
                            />
                          </td>
                          <td className="num manual-col">
                            <NumberCell
                              rowId={it.id}
                              field="ready"
                              label={it.name}
                              value={it.ready}
                              meta={it.meta?.ready}
                              auto={null}
                              onSave={save}
                            />
                          </td>
                          <td className="num manual-col">
                            <NumberCell
                              rowId={it.id}
                              field="underProduction"
                              label={it.name}
                              value={it.underProduction}
                              meta={it.meta?.underProduction}
                              auto={null}
                              onSave={save}
                            />
                          </td>
                          <td
                            className={`m total ${total < 0 ? "low" : ""}`}
                            title={
                              shared
                                ? `Shared single units for ${shared.map((m) => m.name).join(", ")}: ` +
                                  `${fmtInt(pool!.units)} ready + in production − ${fmtInt(pool!.sendingUnits)} units being sent (all packs, all MP)`
                                : `${fmtInt(it.ready ?? 0)} ready + ${fmtInt(it.underProduction ?? 0)} in production − ${fmtInt(sending)} sending × ${packSizeOf(it)} units per pack`
                            }
                          >
                            {fmtInt(total)}
                            {shared && <span className="shared">shared units</span>}
                          </td>
                          <td
                            className="m total"
                            title={`${fmtInt(futureOf(it))} Future order (all MP) × ${packSizeOf(it)} units per pack`}
                          >
                            {fmtInt(newOrder)}
                          </td>
                          <td className="manual-col">
                            <TextCell
                              rowId={it.id}
                              field="supplierName"
                              label={it.name}
                              value={it.supplierName}
                              placeholder=""
                              onSave={save}
                            />
                          </td>
                          <td className="manual-col">
                            <TextCell
                              rowId={it.id}
                              field="supplierLink"
                              label={it.name}
                              value={it.supplierLink}
                              placeholder="paste link"
                              link
                              onSave={save}
                            />
                          </td>
                        </tr>
                      );
                    })}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ── Cells ─────────────────────────────────────────────────────────────────────

function AsinLink({ asin, domain }: { asin: string | null; domain: string }) {
  if (!asin) return null;
  return (
    <a href={`https://www.${domain}/dp/${asin}`} target="_blank" rel="noreferrer">
      {asin}
    </a>
  );
}

function sourceTitle(meta: CellMeta | undefined, auto: string | null) {
  if (meta)
    return `${meta.source === "manual" ? "Edited" : `From ${meta.source}`} · ${new Date(meta.at).toLocaleString("en-GB")}`;
  return auto ? `From spreadsheet · auto-filled by ${auto} after sync` : "From spreadsheet";
}

function NumberCell({
  rowId,
  field,
  label,
  value,
  meta,
  auto,
  onSave,
}: {
  rowId: string;
  field: string;
  label: string;
  value: number | null;
  meta?: CellMeta;
  auto: string | null;
  onSave: (rowId: string, field: string, value: CellValue) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const dotClass =
    meta?.source === "amazon" ? "dot" : meta?.source === "proboxx" ? "dot proboxx" : meta ? "dot manual" : null;

  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(null);
      return;
    }
    if (draft === null) return;
    const trimmed = draft.replace(/,/g, "").trim();
    const next = trimmed === "" ? null : Number(trimmed);
    setDraft(null);
    if (next !== null && !Number.isFinite(next)) return;
    if (next === value) return;
    onSave(rowId, field, next);
  };

  return (
    <div className="cell" title={sourceTitle(meta, auto)}>
      {dotClass && <span className={dotClass} />}
      <input
        inputMode="numeric"
        value={draft ?? fmtInt(value)}
        onFocus={(e) => {
          const start = value === null ? "" : String(value);
          setDraft(start);
          const el = e.target;
          // Select the old number so typing replaces it — but not if typing already started,
          // or the first digit would be selected and overwritten (1000 → 000).
          requestAnimationFrame(() => {
            if (el.value === start) el.select();
          });
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            // Stop this Enter from also pressing a button in a popup that the save may open.
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === "Escape") {
            cancelled.current = true;
            (e.target as HTMLInputElement).blur();
          }
        }}
        aria-label={`${label} ${field}`}
      />
    </div>
  );
}

function TextCell({
  rowId,
  field,
  label,
  value,
  placeholder,
  link,
  onSave,
}: {
  rowId: string;
  field: string;
  label: string;
  value: string | null;
  placeholder: string;
  link?: boolean;
  onSave: (rowId: string, field: string, value: CellValue) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const href = link && value ? (/^https?:\/\//i.test(value) ? value : `https://${value}`) : null;

  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(null);
      return;
    }
    if (draft === null) return;
    const next = draft.trim() === "" ? null : draft.trim();
    setDraft(null);
    if (next === value) return;
    onSave(rowId, field, next);
  };

  return (
    <div className={`cell text ${link ? "link" : ""}`}>
      <input
        value={draft ?? value ?? ""}
        placeholder={placeholder}
        onFocus={() => setDraft(value ?? "")}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            // Stop this Enter from also pressing a button in a popup that the save may open.
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === "Escape") {
            cancelled.current = true;
            (e.target as HTMLInputElement).blur();
          }
        }}
        aria-label={`${label} ${field}`}
      />
      {href && draft === null && (
        <a className="open-link" href={href} target="_blank" rel="noreferrer" title="Open link">
          ↗
        </a>
      )}
    </div>
  );
}

/** Marketplace tabs: when Amazon stock runs out, and the next shipment. */
function RunOutCell({ child, country, today }: { child: Child; country: Country["id"]; today: string }) {
  if (!child.asin) return <td />;
  const ro = runOut(child, country, today);
  if (ro.status === "idle") return <td className="runout muted">no sales</td>;
  const out = (ro.daysLeft !== null && ro.daysLeft <= 0) || ro.emptyNow;
  const cls = ro.status === "gap" || out ? "gap" : ro.status === "none" && (ro.daysLeft ?? 999) < 75 ? "none" : "";
  const next =
    ro.status === "awd" ? `AWD can refill: ${ro.awd.toLocaleString("en-US")}` : ro.status === "none" ? "nothing on the way" : arrivalText(ro);
  return (
    <td className={`runout ${cls}`} title={next}>
      <b>{out ? "out of stock" : (ro.daysLeft ?? 0) > 365 ? "over a year" : shortDate(ro.date)}</b>
      {!out && ro.daysLeft !== null && ro.daysLeft <= 365 && <span className="muted"> · {ro.daysLeft}d</span>}
      <span className="sub">
        {ro.emptyNow && ro.movingIn > 0 ? `${ro.movingIn.toLocaleString("en-US")} moving in from AWD · ` : ""}
        {ro.status === "gap" ? `⚠ ~${ro.gapDays}d gap · ` : ""}
        {next}
      </span>
    </td>
  );
}
