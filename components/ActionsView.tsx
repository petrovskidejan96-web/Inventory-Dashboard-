"use client";

import { useMemo, useState } from "react";
import { buildPlan, type ActionRow, type RunOut } from "@/lib/plan";
import { DEFAULT_PLAN, type InventoryDoc, type PlanSettings } from "@/lib/types";

const int = (v: number) => Math.round(v).toLocaleString("en-US");
const one = (v: number) => (Math.round(v * 10) / 10).toLocaleString("en-US");
export const shortDate = (d: string | null) =>
  d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "—";
const FLAG: Record<string, string> = { US: "🇺🇸", UK: "🇬🇧", EU: "🇪🇺", CA: "🇨🇦" };

export function arrivalText(ro: RunOut) {
  if (!ro.next) return "nothing on the way";
  const a = ro.next;
  const when = a.date ? `${a.basis === "window" ? "" : "~"}${shortDate(a.date)}` : "date not known yet";
  return `${when} · ${int(a.units)} (${a.ref}, ${a.mode === "AIR" ? "air" : "sea"})`;
}

function Product({ r }: { r: ActionRow }) {
  return (
    <td className="prod">
      <span className="flag">{FLAG[r.country]}</span> {r.child.name}
      <span className="sub">
        {r.countryLabel} · {r.child.asin}
      </span>
    </td>
  );
}

function Section({ title, hint, count, children }: { title: string; hint: string; count: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="act-section">
      <button className="act-head" onClick={() => setOpen(!open)}>
        <span className="chev">{open ? "▾" : "▸"}</span>
        <span className="act-title">{title}</span>
        <span className={`act-count ${count ? "" : "zero"}`}>{count}</span>
        <span className="act-hint">{hint}</span>
      </button>
      {open && (count ? children : <div className="act-empty">Nothing here right now ✓</div>)}
    </section>
  );
}

export function ActionsView({ doc, today, onSettings }: { doc: InventoryDoc; today: string; onSettings: (s: PlanSettings) => void }) {
  const plan = useMemo(() => buildPlan(doc, today), [doc, today]);
  const s = plan.settings;
  const setting = (key: keyof PlanSettings, label: string, step: number) => (
    <label className="act-setting">
      {label}
      <input
        type="number"
        min={0}
        step={step}
        defaultValue={s[key]}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v) && v >= 0 && v !== s[key]) onSettings({ ...s, [key]: v });
        }}
      />
      months
    </label>
  );

  return (
    <div className="actions">
      <div className="act-settings">
        {setting("targetMonths", "Target stock cover", 0.5)}
        {setting("leadMonths", "Supplier lead time (production + shipping)", 0.5)}
        {setting("awdTriggerMonths", "USA: move AWD → FBA below", 0.5)}
        <span className="act-note">
          Sales rate = the higher of last 30 days and the 90-day average, so out-of-stock weeks don&apos;t hide demand. Defaults:{" "}
          {DEFAULT_PLAN.targetMonths} / {DEFAULT_PLAN.leadMonths} / {DEFAULT_PLAN.awdTriggerMonths} months.
        </span>
      </div>

      <Section
        title="Runs out before the next shipment arrives"
        hint="Amazon stock at today's sales rate vs. the arrival date of the next shipment from Proboxx"
        count={plan.gaps.length}
      >
        <table className="act">
          <thead>
            <tr>
              <th>Product</th>
              <th className="r">Sells / month</th>
              <th className="r">At Amazon</th>
              <th>Runs out</th>
              <th>Next shipment</th>
              <th>Gap</th>
            </tr>
          </thead>
          <tbody>
            {plan.gaps.map((r) => (
              <tr key={r.country + r.child.id}>
                <Product r={r} />
                <td className="r">{int(r.rate)}</td>
                <td className="r">{int(r.ro.fba)}</td>
                <td className={r.ro.daysLeft! <= 14 ? "bad" : "warn"}>
                  {r.ro.daysLeft! <= 0 || r.ro.emptyNow ? <b>out of stock</b> : <b>{shortDate(r.ro.date)}</b>}
                  <span className="sub">{r.ro.daysLeft! > 0 ? `in ${r.ro.daysLeft} days` : ""}</span>
                </td>
                <td>{arrivalText(r.ro)}</td>
                <td>
                  {r.note === "gap" && <span className="pill bad">~{r.ro.gapDays} days without stock</span>}
                  {r.note === "none" && <span className="pill bad">nothing on the way</span>}
                  {r.note === "undated" && <span className="pill warn">on the way, no date yet</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section
        title="USA: move from AWD to FBA"
        hint={`FBA cover (Amazon + AWD → FBA already moving) below ${one(s.awdTriggerMonths)} months while AWD has stock`}
        count={plan.awdToFba.length}
      >
        <table className="act">
          <thead>
            <tr>
              <th>Product</th>
              <th className="r">Sells / month</th>
              <th className="r">At FBA + moving</th>
              <th className="r">FBA cover</th>
              <th className="r">In AWD</th>
              <th className="r">Suggested to move</th>
            </tr>
          </thead>
          <tbody>
            {plan.awdToFba.map((r) => (
              <tr key={r.child.id}>
                <Product r={r} />
                <td className="r">{int(r.rate)}</td>
                <td className="r">{int(r.ro.fba)}</td>
                <td className="r bad">{one(Number(r.extra?.fbaMonths))} mo</td>
                <td className="r">{int(Number(r.extra?.awd))}</td>
                <td className="r">
                  <b>{int(r.qty)}</b> units
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section
        title="Send from supplier now"
        hint={`Total cover (stock + warehouses + on the way + Sending) below ${one(s.targetMonths)} months, and the supplier has stock READY (not still in production)`}
        count={plan.sendNow.length}
      >
        <table className="act">
          <thead>
            <tr>
              <th>Product</th>
              <th className="r">Sells / month</th>
              <th className="r">Total cover</th>
              <th>Supplier</th>
              <th className="r">Ready at supplier (single units)</th>
              <th className="r">Suggested Sending</th>
            </tr>
          </thead>
          <tbody>
            {plan.sendNow.map((r) => (
              <tr key={r.country + r.child.id}>
                <Product r={r} />
                <td className="r">{int(r.rate)}</td>
                <td className={`r ${Number(r.extra?.months) < 2 ? "bad" : "warn"}`}>{one(Number(r.extra?.months))} mo</td>
                <td>{String(r.extra?.supplier ?? "—")}</td>
                <td className="r">{int(Number(r.extra?.readyUnits))} units</td>
                <td className="r">
                  <b>{int(r.qty)}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section
        title="Reorder from supplier"
        hint={`What all marketplaces need for ${one(s.targetMonths + s.leadMonths)} months (target + lead time), minus what the supplier already has`}
        count={plan.reorder.length}
      >
        <table className="act">
          <thead>
            <tr>
              <th>Product</th>
              <th>Supplier</th>
              <th className="r">Needed (units)</th>
              <th className="r">At supplier</th>
              <th className="r">Suggested order</th>
              <th>Needed by</th>
            </tr>
          </thead>
          <tbody>
            {plan.reorder.map((r) => (
              <tr key={r.key}>
                <td className="prod">
                  {r.item.name}
                  {r.members.length > 1 && <span className="sub">shared units: {r.members.join(", ")}</span>}
                </td>
                <td>
                  {r.supplier}
                  {r.noData && <span className="sub">supplier stock not entered</span>}
                </td>
                <td className="r">{int(r.needUnits)}</td>
                <td className="r">{int(r.haveUnits)}</td>
                <td className="r">
                  <b>{int(r.orderUnits)}</b> units
                </td>
                <td className="sub-cell">{r.byMarket.map((m) => `${m.label} ${int(m.units)}`).join(" · ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  );
}
