import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Download, Upload } from "lucide-react";
import { Modal, Spinner } from "./ui";
import { supabase } from "@/lib/supabase";
import { downloadCsv } from "@/lib/csv";
import { inr, qty } from "@/lib/format";
import { toast } from "./toast";

/** CSV import for attendance and expenses.
 *  1. Download the template, fill it in Excel, save as CSV.
 *  2. Choose the file: every row is checked on the server against Masters and for duplicates
 *     (nothing is saved yet) and you see the counts and totals.
 *  3. Import: all rows are saved together. If any row is wrong, NOTHING is saved and each bad
 *     line is listed with the reason. */
export type ImportKind = "attendance" | "expenses";

const SPEC: Record<ImportKind, { title: string; fn: string; cols: string[]; required: string[]; example: string[][]; help: string[]; alias: Record<string, string> }> = {
  attendance: {
    title: "Import attendance (CSV)", fn: "import_attendance",
    cols: ["worker_code", "date", "site", "day_value", "status"], required: ["worker_code", "date", "site"],
    example: [["L-001", "2026-12-21", "3033", "1", ""], ["L-001", "2026-12-22", "3033", "0.5", ""], ["L-001", "2026-12-22", "637", "0.5", ""], ["L-002", "2026-12-21", "3033", "", "leave"], ["L-003", "2026-12-21", "3033", "", "absent"]],
    help: [
      "worker_code: as in Masters → Workers (e.g. L-001).",
      "date: YYYY-MM-DD (e.g. 2026-12-21).",
      "site: the project code or its full name.",
      "day_value: 0.5, 1 or 1.5. A split day is two rows on two different sites (0.5 + 0.5).",
      "status: leave or absent (leave day_value empty), otherwise empty.",
      "The same worker + date + site twice, or one that is already marked, is refused.",
    ],
    alias: { worker: "worker_code", code: "worker_code", employee_code: "worker_code", worker_code: "worker_code", project: "site", site_code: "site", day: "day_value", days: "day_value", value: "day_value", flag: "status", leave_absent: "status" },
  },
  expenses: {
    title: "Import expenses (CSV)", fn: "import_expenses",
    cols: ["date", "category", "project", "account", "mode", "vendor", "bill_no", "gstin", "amount", "gst_rate", "note"], required: ["date", "category", "account", "amount"],
    example: [["2026-12-20", "Food Expense", "3033", "Petty Cash", "cash", "Sri Hotel", "SH-118", "", "450", "0", "Tea and lunch"],
      ["2026-12-20", "Repairs Expense", "", "Main Bank Account", "upi", "Ravi Hardware", "RH-552", "33ABCDE1234F1Z5", "1000", "18", "Drill repair"]],
    help: [
      "date: YYYY-MM-DD.  category: as in Masters → Expense categories.",
      "project: project code or name — empty = company overhead (head office).",
      "account: the paid-from account exactly as in Masters → Accounts.  mode: cash, upi, neft, imps, rtgs, cheque, card or other.",
      "amount: BEFORE GST (taxable value). gst_rate: 0, 5, 12, 18 or 28 — the GST is added on top. A GST rate needs the vendor's GSTIN.",
      "The same vendor + bill no. twice, or one already recorded, is refused.",
    ],
    alias: { paid_from: "account", paid_from_account: "account", account_name: "account", bill: "bill_no", bill_number: "bill_no", invoice_no: "bill_no", vendor_name: "vendor", gst: "gst_rate", gst_percent: "gst_rate", gst_rate_percent: "gst_rate", site: "project", notes: "note", description: "note" },
  },
};

/** Small CSV reader: quotes, commas / semicolons, CRLF, Excel's BOM. */
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^\uFEFF/, "");
  const first = t.split(/\r?\n/)[0] ?? "";
  const sep = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && t[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ""));
}

export function ImportDialog({ kind, open, onClose }: { kind: ImportKind; open: boolean; onClose: () => void }) {
  const spec = SPEC[kind];
  const qc = useQueryClient();
  const [file, setFile] = useState("");
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [check, setCheck] = useState<string[] | null>(null);   // CHECK_OK values
  const [busy, setBusy] = useState(false);
  const reset = () => { setFile(""); setRows([]); setErrors([]); setCheck(null); };
  const close = () => { reset(); onClose(); };

  const run = async (checkOnly: boolean, list = rows) => {
    setBusy(true);
    const { data, error } = await supabase.rpc(spec.fn, { p_rows: list, p_check_only: checkOnly });
    setBusy(false);
    const msg = error?.message ?? "";
    if (checkOnly) {
      const m = /CHECK_OK:([^\s]+)/.exec(msg);
      if (m) { setCheck(m[1].split(":")); setErrors([]); return; }
      setCheck(null); setErrors(msg ? msg.split("\n") : ["The file could not be checked."]);
      return;
    }
    if (error) { setErrors(msg.split("\n")); setCheck(null); return; }
    const r = data as Record<string, number>;
    toast.success(kind === "attendance" ? `Imported ${r.rows} attendance rows (${qty(r.days)} days)` : `Imported ${r.rows} expenses (${inr(r.total)})`);
    qc.invalidateQueries();
    close();
  };

  const onFile = async (f: File | undefined) => {
    reset();
    if (!f) return;
    setFile(f.name);
    const grid = parseCsv(await f.text());
    if (grid.length < 2) { setErrors(["The file has a header row but no data rows."]); return; }
    const head = grid[0].map(h => { const k = h.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""); return spec.alias[k] ?? k; });
    const missing = spec.required.filter(c => !head.includes(c));
    if (missing.length) { setErrors([`Missing column(s): ${missing.join(", ")}. The first row must be the headings: ${spec.cols.join(", ")}.`]); return; }
    const list = grid.slice(1).map((r, i) => {
      const o: Record<string, string> = { line: String(i + 2) };
      head.forEach((h, j) => { if (spec.cols.includes(h)) o[h] = (r[j] ?? "").trim(); });
      return o;
    });
    setRows(list);
    await run(true, list);
  };

  const ok = rows.length > 0 && check && errors.length === 0;
  return (
    <Modal open={open} onClose={close} width="max-w-3xl" title={spec.title}
      footer={<><button className="btn-secondary" onClick={close}>Cancel</button>
        <button className="btn-primary" disabled={!ok || busy} onClick={() => run(false)}>{busy && <Spinner className="text-white" />}Import {rows.length ? `${rows.length} rows` : ""}</button></>}>
      <div className="space-y-4 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn-secondary py-1.5" onClick={() => downloadCsv(`${kind}_import_template`, spec.cols, spec.example)}><Download className="h-4 w-4" /> Download template</button>
          <label className="btn-primary cursor-pointer py-1.5"><Upload className="h-4 w-4" /> Choose CSV file
            <input type="file" accept=".csv,text/csv" className="hidden" data-testid="import-file" onChange={e => { onFile(e.target.files?.[0]); e.target.value = ""; }} /></label>
          {file && <span className="text-ink-500">{file}</span>}
          {busy && <Spinner />}
        </div>
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-ink-600">{spec.help.map(h => <li key={h}>{h}</li>)}
          <li><b>All or nothing:</b> if any row is wrong, nothing is saved — fix the lines listed and choose the file again.</li></ul>
        {errors.length > 0 && (
          <div className="max-h-64 overflow-y-auto rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800" data-testid="import-errors">
            {errors.map((e, i) => <div key={i} className={i === 0 ? "mb-1 font-semibold" : ""}>{e}</div>)}
          </div>
        )}
        {ok && check && (
          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-900" data-testid="import-ok">
            All {check[0]} rows are correct. {kind === "attendance"
              ? <>They add <b>{qty(Number(check[1]))}</b> working days for <b>{check[2]}</b> worker(s).</>
              : <>Total with GST: <b>{inr(Number(check[1]))}</b>.</>} Nothing is saved until you press Import.
          </div>
        )}
        {rows.length > 0 && (
          <div className="max-h-56 overflow-auto rounded-md border border-slate-200">
            <table className="w-full text-xs"><thead><tr className="bg-slate-50"><th className="th">Line</th>{spec.cols.map(c => <th key={c} className="th">{c}</th>)}</tr></thead>
              <tbody>{rows.slice(0, 50).map(r => <tr key={r.line} className="border-t border-slate-100"><td className="px-2 py-1 text-ink-400">{r.line}</td>{spec.cols.map(c => <td key={c} className="px-2 py-1">{r[c]}</td>)}</tr>)}</tbody></table>
            {rows.length > 50 && <div className="px-2 py-1 text-xs text-ink-500">…and {rows.length - 50} more rows</div>}
          </div>
        )}
      </div>
    </Modal>
  );
}
