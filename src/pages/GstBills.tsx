/**
 * Materials → GST bills: every bill and invoice with its GST for a period, so a GST bill is found without opening bill
 * after bill, and a bill with no GST is plainly marked no-GST (Zoho-style GST view). All figures come from the same
 * database views as Reports → GST summary (v_gst_docs / v_gst_lines); the tie-out line proves the two agree.
 */
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useList, type Row } from "@/lib/data";
import { inr, n, fmtDate } from "@/lib/format";
import { MiniField, Select, Input, Badge, cx } from "@/components/ui";
import { DataTable, type Col } from "@/components/DataTable";
import { GstChip, gstLabel, hasGst, noGstSummary } from "@/components/gstChip";
import { useGstLines, summariseGst, GST_SOURCE_LABEL } from "@/lib/gst";
import { stateLabel } from "@/lib/sales";
import { BillDrawer, TxnDrawer } from "./Accounts";
import { PRESETS } from "./Reports";

const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

export function GstBills({ project, supplier }: { project: string; supplier: string }) {
  const nav = useNavigate();
  const [view, setView] = useState<"in" | "out">("in");
  const [preset, setPreset] = useState("This month");
  const [[from, to], setRange] = useState<[string, string]>(() => PRESETS[0][1]());
  const [rate, setRate] = useState("all");
  const [source, setSource] = useState("all");
  const [party, setParty] = useState("");
  const [noGstin, setNoGstin] = useState(false);
  const [bill, setBill] = useState<Row | null>(null);
  const [txnId, setTxnId] = useState<string | null>(null);
  const txn = useList("v_transactions", { eq: { id: txnId }, enabled: !!txnId }).data?.[0] ?? null;

  const docsQ = useList("v_gst_docs", { eq: { project_id: project || undefined }, gte: { doc_date: from }, lte: { doc_date: to }, order: [{ col: "doc_date", asc: false }, { col: "doc_no", asc: false }] });
  const linesQ = useGstLines(from, to, project);
  const sum = useMemo(() => summariseGst(linesQ.data ?? []), [linesQ.data]);
  const all = docsQ.data ?? [];
  const sideDocs = all.filter(d => d.side === view);
  // tie-out: this tab's own total (every document of the period / project, before the filters below) against the GST summary
  const here = { in: r2(all.filter(d => d.side === "in").reduce((s, d) => s + n(d.gst), 0)), out: r2(all.filter(d => d.side === "out").reduce((s, d) => s + n(d.gst), 0)) };
  const summary = { in: sum.input, out: sum.output };
  const diff = r2(here[view] - summary[view]);

  const partyId = view === "in" ? (party || supplier) : party;
  const rates = [...new Set(sideDocs.flatMap(d => ((d.rates ?? []) as unknown[]).map(x => n(x))))].filter(x => x > 0).sort((a, b) => a - b);
  const parties = [...new Map(sideDocs.filter(d => d.party_id).map(d => [d.party_id, d.party_name])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  const rows = sideDocs.filter(d =>
    (!partyId || d.party_id === partyId) &&
    (source === "all" || d.source === source) &&
    (!noGstin || !d.gstin) &&
    (rate === "all" || (rate === "none" ? !hasGst(d) : rate === "igst" ? n(d.igst) > 0 : ((d.rates ?? []) as unknown[]).some(x => n(x) === Number(rate)))));
  const anyIgst = rows.some(r => n(r.igst) > 0);
  const period = `${fmtDate(from)} to ${fmtDate(to)}`;

  const open = (r: Row) => {
    if (r.source === "sales") nav(`/sales?tab=invoices&id=${r.id}`);
    else if (r.source === "expense") setTxnId(r.id);
    else setBill({ id: r.id });
  };
  const money = (k: string, header: string, total = true): Col => ({ key: k, header, money: true, total, value: (r: Row) => n(r[k]) });
  const inCols: Col[] = [
    { key: "doc_date", header: "Date", render: r => fmtDate(r.doc_date), value: r => r.doc_date },
    { key: "doc_no", header: "Bill no.", render: r => <span className="link font-medium">{r.doc_no}</span> },
    { key: "vendor_ref", header: "Supplier bill no.", value: r => r.vendor_ref ?? "", render: r => r.vendor_ref || <span className="text-amber-600">not entered</span> },
    { key: "party_name", header: "Party" },
    { key: "gstin", header: "GSTIN", value: r => r.gstin ?? "", render: r => r.gstin ?? <span className="text-xs text-amber-600">missing</span> },
    { key: "project_code", header: "Project" },
    { key: "source", header: "Source", value: r => GST_SOURCE_LABEL[r.source]?.replace(/s( \(.*\))?$/, "$1") ?? r.source },
    { key: "rate", header: "GST", value: r => gstLabel(r), render: r => <GstChip r={r} /> },
    money("taxable", "Taxable"), money("non_gst", "Non-GST"), money("cgst", "CGST"), money("sgst", "SGST"),
    ...(anyIgst ? [money("igst", "IGST")] : []), { ...money("gst", "Total GST"), render: (r: Row) => <b>{inr(r.gst)}</b> },
    money("round_off", "Round off"), money("total", "Bill value (incl. GST)"),
    { key: "status", header: "Status", value: r => r.status ?? "", render: r => <span className="capitalize">{r.status}</span> },
  ];
  const outCols: Col[] = [
    { key: "doc_date", header: "Date", render: r => fmtDate(r.doc_date), value: r => r.doc_date },
    { key: "doc_no", header: "Invoice no.", render: r => <span className="link font-medium">{r.doc_no}</span> },
    { key: "party_name", header: "Customer" },
    { key: "gstin", header: "GSTIN", value: r => r.gstin ?? "" },
    { key: "b2b", header: "B2B / B2C", value: r => r.gstin ? "B2B" : "B2C" },
    { key: "place_of_supply", header: "Place of supply", value: r => stateLabel(r.place_of_supply) },
    { key: "project_code", header: "Project" },
    { key: "rate", header: "GST", value: r => gstLabel(r), render: r => <GstChip r={r} /> },
    money("taxable", "Taxable"), money("cgst", "CGST"), money("sgst", "SGST"), ...(anyIgst ? [money("igst", "IGST")] : []),
    { ...money("gst", "Total GST"), render: (r: Row) => <b>{inr(r.gst)}</b> },
    money("round_off", "Adjustment"), money("total", "Invoice total"),
    { key: "status", header: "Status", value: r => r.status ?? "", render: r => <span className="capitalize">{r.status}</span> },
  ];
  const loading = docsQ.isLoading || linesQ.isLoading;
  return (
    <div>
      <div className="flex flex-wrap items-end gap-3 border-b border-slate-100 px-6 py-3">
        <div className="inline-flex rounded-md border border-slate-200 p-0.5" role="tablist">
          {([["in", "Bills (input GST)"], ["out", "Sales invoices (output GST)"]] as const).map(([k, l]) =>
            <button key={k} role="tab" aria-selected={view === k} className={cx("rounded px-3 py-1.5 text-sm", view === k ? "bg-brand-600 text-white" : "text-ink-600 hover:bg-slate-50")} onClick={() => { setView(k); setRate("all"); setParty(""); setSource("all"); }}>{l}</button>)}
        </div>
        <MiniField label="Period"><Select className="w-44 py-1.5" value={preset} onChange={e => { setPreset(e.target.value); const p = PRESETS.find(x => x[0] === e.target.value); if (p) setRange(p[1]()); }}>
          {PRESETS.map(([l]) => <option key={l}>{l}</option>)}<option>Custom</option></Select></MiniField>
        <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => { setPreset("Custom"); setRange([e.target.value, to]); }} /></MiniField>
        <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => { setPreset("Custom"); setRange([from, e.target.value]); }} /></MiniField>
        <MiniField label={view === "in" ? "Party" : "Customer"}><Select className="w-52 py-1.5" value={party} onChange={e => setParty(e.target.value)}>
          <option value="">{view === "in" && supplier ? "Supplier chosen above" : "All"}</option>{parties.map(([id, nm]) => <option key={id} value={id}>{nm}</option>)}</Select></MiniField>
        <MiniField label="GST rate"><Select className="w-36 py-1.5" value={rate} onChange={e => setRate(e.target.value)}>
          <option value="all">All</option>{rates.map(x => <option key={x} value={String(x)}>{Number(x.toFixed(2))}%</option>)}<option value="igst">IGST</option><option value="none">No GST</option></Select></MiniField>
        {view === "in" && <MiniField label="Source"><Select className="w-40 py-1.5" value={source} onChange={e => setSource(e.target.value)}>
          <option value="all">All</option><option value="supplier">Supplier bills</option><option value="contractor">Contractor bills</option><option value="expense">Expense shop bills</option></Select></MiniField>}
        <label className="flex items-center gap-1.5 pb-2 text-sm text-ink-600"><input type="checkbox" checked={noGstin} onChange={e => setNoGstin(e.target.checked)} /> GSTIN missing only</label>
      </div>

      {/* header strip: the three GST summary figures + the tie-out */}
      <div className="grid grid-cols-1 gap-3 px-6 py-3 sm:grid-cols-3" data-testid="gst-strip">
        <div className="rounded-lg border border-slate-200 p-3"><div className="text-xs text-ink-500">Output GST (sales)</div><div className="text-lg font-semibold tabular-nums">{inr(sum.output)}</div></div>
        <div className="rounded-lg border border-slate-200 p-3"><div className="text-xs text-ink-500">Input GST (bills & expenses)</div><div className="text-lg font-semibold tabular-nums">{inr(sum.input)}</div></div>
        <div className="rounded-lg border border-slate-200 p-3"><div className="text-xs text-ink-500">{sum.output - sum.input >= 0 ? "Net GST payable (approx.)" : "Input credit carried forward"}</div><div className="text-lg font-semibold tabular-nums">{inr(Math.abs(r2(sum.output - sum.input)))}</div></div>
      </div>
      {!loading && <div className={cx("mx-6 mb-3 rounded-md px-3 py-1.5 text-xs", Math.abs(diff) < 0.005 ? "bg-emerald-50 text-emerald-800" : "bg-red-50 font-medium text-red-700")} data-testid="gst-tieout">
        {view === "in" ? "Input" : "Output"} GST here {inr(here[view])} {Math.abs(diff) < 0.005 ? "=" : "≠"} Reports → GST summary {inr(summary[view])}{Math.abs(diff) >= 0.005 && ` — difference ${inr(diff)}`}
        {project ? " · this project only" : ""}
      </div>}

      <DataTable rows={rows} cols={view === "in" ? inCols : outCols} loading={loading} onRowClick={open} defaultSort={undefined}
        rowClass={r => !hasGst(r) ? "bg-slate-50 text-ink-500" : undefined}
        exportName={view === "in" ? "gst_bills_input" : "gst_invoices_output"} printTitle={view === "in" ? "GST bills — input GST" : "GST invoices — output GST"}
        printSubtitle={[period, project ? "one project" : ""].filter(Boolean).join(" · ")}
        emptyTitle={view === "in" ? "No bills in this period" : "No sent invoices in this period"} />
      {rows.length > 0 && <div className="border-t border-slate-100 px-6 py-2 text-xs text-ink-500" data-testid="gst-footer">
        {view === "in" ? noGstSummary(rows, "bills", "suppliers") : noGstSummary(rows, "invoices", "customers").replace(/ \(add it in Masters\)/, " (B2C)")}
      </div>}
      <div className="px-6 pb-4 text-xs text-ink-500">Same figures as Reports → GST summary: output = sent sales invoices by invoice date; input = supplier, contractor and expense shop bills by bill date. No-GST bills stay in the list, greyed, so a 0% bill is never taken for a missing rate. <Badge tone="gray">Click a row</Badge> to open the bill or invoice.</div>
      <BillDrawer bill={bill} onClose={() => setBill(null)} />
      <TxnDrawer txn={txn} onClose={() => setTxnId(null)} />
    </div>
  );
}
