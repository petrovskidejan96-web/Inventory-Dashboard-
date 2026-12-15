"use client";

import { useRef, useState } from "react";
import { parseRickey, rickeyUpdates, type RickeyPreviewRow } from "@/lib/rickey";
import type { CellUpdate, InventoryDoc } from "@/lib/types";

const fmt = (v: number | null) => (v === null || v === undefined ? "—" : v.toLocaleString("en-US"));

type Preview = {
  fileName: string;
  date: string | null;
  rows: RickeyPreviewRow[];
  updates: CellUpdate[];
  ignored: string[];
  missing: string[];
  errors: string[];
};

/** Supplier Inventory: upload Rickey's weekly inventory list, review the changes, then apply them. */
export function RickeyUpload({ doc, onSaveMany }: { doc: InventoryDoc; onSaveMany: (u: CellUpdate[]) => Promise<boolean> }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const onFile = async (file: File) => {
    setBusy(true);
    setDone(null);
    try {
      const XLSX = await import("xlsx");
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true }) as unknown[][];
      const parsed = parseRickey(rows);
      const { updates, preview: rowsPreview, missing } = rickeyUpdates(doc, parsed);
      setPreview({ fileName: file.name, date: parsed.date, rows: rowsPreview, updates, ignored: parsed.ignored, missing, errors: parsed.errors });
    } catch (e) {
      setPreview({ fileName: file.name, date: null, rows: [], updates: [], ignored: [], missing: [], errors: [`Couldn't read this file: ${e instanceof Error ? e.message : String(e)}`] });
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    const ok = await onSaveMany(preview.updates);
    setBusy(false);
    if (ok) {
      setDone(`Updated from ${preview.fileName}${preview.date ? ` (${preview.date})` : ""}: ${preview.rows.length} Rickey products.`);
      setPreview(null);
    }
  };

  const changed = (r: RickeyPreviewRow) => (r.oldReady ?? 0) !== r.newReady || (r.oldUnder ?? 0) !== r.newUnder;
  const blocking = preview ? preview.errors.length > 0 : false;

  return (
    <div className="upload-bar">
      <button className="btn primary" disabled={busy} onClick={() => input.current?.click()}>
        {busy && !preview ? "Reading…" : "⬆ Upload Rickey's inventory list (.xlsx)"}
      </button>
      <span className="upload-hint">
        Fills Ready/Waiting for packing and Under production for Rickey&apos;s products from the &quot;Ready for packing&quot; and
        &quot;Under making&quot; rows. You&apos;ll see the changes before anything is saved.
      </span>
      {done && <span className="upload-done">✓ {done}</span>}
      <input
        ref={input}
        type="file"
        accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
        }}
      />

      {preview && (
        <div className="modal-backdrop">
          <div className="modal wide" role="dialog" aria-modal="true" aria-label="Review Rickey's inventory list">
            <h2>Rickey&apos;s inventory list{preview.date ? ` — ${preview.date}` : ""}</h2>
            <p className="muted">{preview.fileName}</p>
            {preview.errors.map((e, i) => (
              <p key={i} className="error-line">
                ⚠️ {e}
              </p>
            ))}
            {preview.rows.length > 0 && (
              <div className="preview-wrap">
                <table className="preview">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Column in file</th>
                      <th>Ready/Waiting for packing</th>
                      <th>Under production</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((r) => (
                      <tr key={r.id} className={changed(r) ? "changed" : ""}>
                        <td>
                          {r.name}
                          <span className="muted"> {r.asin}</span>
                        </td>
                        <td className="muted">{r.columns.join(" + ")}</td>
                        <td className="num">
                          {(r.oldReady ?? 0) !== r.newReady ? (
                            <>
                              <s>{fmt(r.oldReady)}</s> → <b>{fmt(r.newReady)}</b>
                            </>
                          ) : (
                            fmt(r.newReady)
                          )}
                        </td>
                        <td className="num">
                          {(r.oldUnder ?? 0) !== r.newUnder ? (
                            <>
                              <s>{fmt(r.oldUnder)}</s> → <b>{fmt(r.newUnder)}</b>
                            </>
                          ) : (
                            fmt(r.newUnder)
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted">
              {preview.rows.filter(changed).length} of {preview.rows.length} products change. Supplier name is set to Rickey on
              these rows. Doorstoppers are single units, shared by all pack sizes.
            </p>
            {preview.missing.length > 0 && <p className="muted">Not on the Supplier tab, skipped: {preview.missing.join(", ")}.</p>}
            {preview.ignored.length > 0 && <p className="muted">Not products, ignored: {preview.ignored.join(", ")}.</p>}
            <div className="modal-actions">
              <button className="btn" onClick={() => setPreview(null)} disabled={busy}>
                Cancel
              </button>
              <button className="btn primary" onClick={apply} disabled={busy || blocking || preview.updates.length === 0} autoFocus>
                {busy ? "Saving…" : preview.updates.length === 0 ? "Nothing to change" : "Apply"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
