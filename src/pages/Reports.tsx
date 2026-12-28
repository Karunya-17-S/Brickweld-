import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { Printer, Download, BarChart3, BookOpen, Clock, Users, ShoppingCart, HardHat, Receipt, Wallet, CalendarDays, Package, Landmark, FileText } from "lucide-react";
import { useList, type Row } from "@/lib/data";
import { useAuth } from "@/lib/auth";
import { can } from "@/lib/perms";
import { inr, n, qty, fmtDate, todayISO, monthStart, monthEnd, addDays, parseISO, toISO, CATEGORY_LABEL, MODE_LABEL } from "@/lib/format";
import { downloadCsv } from "@/lib/csv";
import { Select, Input, MiniField, Loading, Empty, cx } from "@/components/ui";
import { ProjectSelect, PartySelect, AccountSelect, CategorySelect, useProjects, useAccounts, useEmployees, useTeams, useCategories, projectLabel } from "@/components/pickers";
import { gstSplit } from "@/components/gst";
import { groupWageBatches } from "@/lib/batches";
import { balanceBefore, countsInBalance, withRunning } from "@/lib/accountBal";
import { useBrand } from "@/components/Layout";
import { stateLabel, STATUS_LABEL, statementLines, partyStatementLines, r2 } from "@/lib/sales";
import { statementHtml, openPrint as openStatement } from "@/lib/salesPrint";

type Key = "sales_customer" | "sales_item" | "sales_register" | "payments_rcvd" | "cust_balances" | "ar_ageing" | "cust_statement" | "gst" | "pnl" | "daybook" | "account" | "payables" | "receivables" | "wages" | "purchases" | "contractor" | "party" | "expenses" | "attendance" | "materials" | "advances" | "salary";
interface Def { key: Key; label: string; icon: ReactNode; fin: boolean; group: string }
const REPORTS: Def[] = [
  { key: "pnl", label: "Profit & loss by project", icon: <BarChart3 className="h-4 w-4" />, fin: true, group: "Business" },
  { key: "receivables", label: "Project contract vs received", icon: <Landmark className="h-4 w-4" />, fin: true, group: "Business" },
  { key: "gst", label: "GST summary (output − input)", icon: <Receipt className="h-4 w-4" />, fin: true, group: "Business" },
  { key: "sales_customer", label: "Sales by customer", icon: <BarChart3 className="h-4 w-4" />, fin: true, group: "Sales" },
  { key: "sales_item", label: "Sales by item", icon: <Package className="h-4 w-4" />, fin: true, group: "Sales" },
  { key: "sales_register", label: "Sales register (GSTR-1)", icon: <FileText className="h-4 w-4" />, fin: true, group: "Sales" },
  { key: "payments_rcvd", label: "Payments received", icon: <Wallet className="h-4 w-4" />, fin: true, group: "Sales" },
  { key: "cust_balances", label: "Customer balances", icon: <Users className="h-4 w-4" />, fin: true, group: "Receivables" },
  { key: "ar_ageing", label: "Receivables ageing", icon: <Clock className="h-4 w-4" />, fin: true, group: "Receivables" },
  { key: "cust_statement", label: "Customer statement", icon: <BookOpen className="h-4 w-4" />, fin: true, group: "Receivables" },
  { key: "daybook", label: "Day book", icon: <BookOpen className="h-4 w-4" />, fin: true, group: "Money" },
  { key: "account", label: "Bank / petty cash statement", icon: <Wallet className="h-4 w-4" />, fin: true, group: "Money" },
  { key: "expenses", label: "Expenses by category", icon: <Receipt className="h-4 w-4" />, fin: true, group: "Money" },
  { key: "payables", label: "Payables ageing", icon: <Clock className="h-4 w-4" />, fin: true, group: "Suppliers & contractors" },
  { key: "party", label: "Supplier / contractor statement", icon: <BookOpen className="h-4 w-4" />, fin: true, group: "Suppliers & contractors" },
  { key: "purchases", label: "Purchase register", icon: <ShoppingCart className="h-4 w-4" />, fin: true, group: "Suppliers & contractors" },
  { key: "contractor", label: "Contractor work orders", icon: <HardHat className="h-4 w-4" />, fin: true, group: "Suppliers & contractors" },
  { key: "wages", label: "Wage register", icon: <Users className="h-4 w-4" />, fin: true, group: "Labour" },
  { key: "salary", label: "Salary register (office staff)", icon: <Wallet className="h-4 w-4" />, fin: true, group: "Labour" },
  { key: "advances", label: "Wage advances", icon: <Wallet className="h-4 w-4" />, fin: true, group: "Labour" },
  { key: "attendance", label: "Attendance summary", icon: <CalendarDays className="h-4 w-4" />, fin: false, group: "Labour" },
  { key: "materials", label: "Materials received", icon: <Package className="h-4 w-4" />, fin: false, group: "Site" },
];

const PRESETS: [string, () => [string, string]][] = [
  ["This month", () => [monthStart(), monthEnd()]],
  ["Last month", () => { const d = parseISO(monthStart()); d.setDate(0); const e = toISO(d); return [monthStart(e), e]; }],
  ["This quarter", () => { const d = new Date(); const q = Math.floor(d.getMonth() / 3) * 3; const s = toISO(new Date(d.getFullYear(), q, 1)); const e = toISO(new Date(d.getFullYear(), q + 3, 0)); return [s, e]; }],
  ["This financial year", () => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return [`${y}-04-01`, `${y + 1}-03-31`]; }],
  ["Last 7 days", () => [addDays(todayISO(), -6), todayISO()]],
  ["All time", () => ["2000-01-01", "2100-12-31"]],
];

export function ReportsPage() {
  const { role } = useAuth();
  const brand = useBrand();
  const fin = can.money(role);
  const [sp, setSp] = useSearchParams();
  const list = REPORTS.filter(r => fin || !r.fin);
  const key = (list.find(r => r.key === sp.get("r"))?.key ?? list[0].key) as Key;
  const def = list.find(r => r.key === key)!;
  const [preset, setPreset] = useState(fin ? "This month" : "This month");
  const [[from, to], setRange] = useState<[string, string]>(() => PRESETS[0][1]());
  const [project, setProject] = useState("");
  const [party, setParty] = useState("");
  const [account, setAccount] = useState("");
  const [team, setTeam] = useState("");
  const [category, setCategory] = useState("");   // expense category id
  const [ttype, setTtype] = useState("");         // entry type (txn category)
  const [accType, setAccType] = useState("");     // bank / petty_cash
  const [detail, setDetail] = useState(false);    // expenses: summary or every entry
  const [customer, setCustomer] = useState("");   // sales reports
  const [basis, setBasis] = useState<"invoiced" | "received">("invoiced"); // P&L income basis
  const [gstMode, setGstMode] = useState<"excl" | "incl">("excl");         // P&L with / without GST
  const [csv, setCsv] = useState<{ headers: string[]; rows: (string | number | null)[][] } | null>(null);
  const needsRange = !["receivables", "payables", "contractor", "cust_balances", "ar_ageing", "advances"].includes(key);
  const groups = [...new Set(list.map(r => r.group))];
  const props = { from, to, project, party, account, team, category, ttype, accType, detail, customer, basis, gstMode, setCsv };
  return (
    <div className="flex min-h-[calc(100vh-56px)]">
      <aside className="no-print w-64 shrink-0 border-r border-slate-200 bg-white py-4">
        <div className="px-5 pb-2 text-lg font-semibold">Reports</div>
        {groups.map(g => (
          <div key={g} className="mt-3">
            <div className="px-5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-400">{g}</div>
            {list.filter(r => r.group === g).map(r => (
              <button key={r.key} onClick={() => setSp({ r: r.key })}
                className={cx("flex w-full items-center gap-2.5 px-5 py-2 text-left text-sm", r.key === key ? "bg-brand-50 font-medium text-brand-700" : "text-ink-700 hover:bg-slate-50")}>
                <span className={r.key === key ? "text-brand-600" : "text-ink-400"}>{r.icon}</span>{r.label}
              </button>
            ))}
          </div>
        ))}
      </aside>
      <div className="min-w-0 flex-1">
        <div className="no-print flex flex-wrap items-end gap-3 border-b border-slate-200 bg-white px-6 py-3">
          {needsRange && <>
            <MiniField label="Period"><Select className="w-44 py-1.5" value={preset} onChange={e => { setPreset(e.target.value); const p = PRESETS.find(x => x[0] === e.target.value); if (p) setRange(p[1]()); }}>
              {PRESETS.map(([l]) => <option key={l}>{l}</option>)}<option>Custom</option></Select></MiniField>
            <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => { setPreset("Custom"); setRange([e.target.value, to]); }} /></MiniField>
            <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => { setPreset("Custom"); setRange([from, e.target.value]); }} /></MiniField>
          </>}
          {key === "pnl" && <>
            <MiniField label="Income"><Select className="w-52 py-1.5" value={basis} onChange={e => setBasis(e.target.value as "invoiced")}><option value="invoiced">Invoiced (sales, like Zoho)</option><option value="received">Cash received</option></Select></MiniField>
            <MiniField label="GST"><Select className="w-44 py-1.5" value={basis === "received" ? "incl" : gstMode} disabled={basis === "received"} onChange={e => setGstMode(e.target.value as "excl")}><option value="excl">Excluding GST</option><option value="incl">Including GST</option></Select></MiniField>
          </>}
          {["sales_customer", "sales_item", "sales_register", "payments_rcvd", "cust_statement", "ar_ageing"].includes(key) &&
            <MiniField label="Customer"><CustomerPick value={customer} onChange={setCustomer} required={key === "cust_statement"} /></MiniField>}
          {["sales_register", "ar_ageing"].includes(key) && <MiniField label="Show"><Select className="w-44 py-1.5" value={detail ? "d" : "s"} onChange={e => setDetail(e.target.value === "d")}>
            {key === "sales_register" ? <><option value="s">One row per invoice</option><option value="d">HSN / SAC summary</option></> : <><option value="s">By customer</option><option value="d">Every invoice</option></>}</Select></MiniField>}
          {["daybook", "expenses", "wages", "purchases", "gst", "attendance", "materials", "contractor", "payables", "sales_customer", "sales_item", "sales_register", "payments_rcvd"].includes(key) &&
            <MiniField label="Project"><ProjectSelect className="w-56 py-1.5" value={project} onChange={setProject} placeholder="All projects" /></MiniField>}
          {key === "party" && <MiniField label="Supplier / contractor"><PartyPick value={party} onChange={setParty} /></MiniField>}
          {key === "account" && <MiniField label="Account"><AccountSelect className="w-60 py-1.5" value={account} onChange={setAccount} placeholder="Choose account" showBalance={false} /></MiniField>}
          {key === "advances" && <MiniField label="Show"><Select className="w-44 py-1.5" value={detail ? "d" : "s"} onChange={e => setDetail(e.target.value === "d")}><option value="s">By worker</option><option value="d">Every advance</option></Select></MiniField>}
          {["wages", "attendance", "advances"].includes(key) && <MiniField label="Team"><TeamPick value={team} onChange={setTeam} /></MiniField>}
          {["daybook", "expenses"].includes(key) && <>
            <MiniField label="Account type"><Select className="w-36 py-1.5" value={accType} onChange={e => { setAccType(e.target.value); setAccount(""); }}><option value="">Bank & petty</option><option value="bank">Bank only</option><option value="petty_cash">Petty cash only</option></Select></MiniField>
            <MiniField label="Account"><AccountSelect className="w-56 py-1.5" value={account} onChange={setAccount} placeholder="All accounts" showBalance={false} /></MiniField>
          </>}
          {key === "daybook" && <MiniField label="Entry type"><Select className="w-48 py-1.5" value={ttype} onChange={e => setTtype(e.target.value)}><option value="">All types</option>{Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></MiniField>}
          {(key === "expenses" || (key === "daybook" && (ttype === "" || ttype === "expense"))) && <MiniField label="Expense category"><CategorySelect className="w-60" value={category} onChange={setCategory} emptyLabel="All categories" /></MiniField>}
          {key === "purchases" && <MiniField label="Show"><Select className="w-36 py-1.5" value={detail ? "d" : "s"} onChange={e => setDetail(e.target.value === "d")}><option value="s">One row per bill</option><option value="d">Item lines (HSN)</option></Select></MiniField>}
          {key === "expenses" && <MiniField label="Show"><Select className="w-40 py-1.5" value={detail ? "d" : "s"} onChange={e => setDetail(e.target.value === "d")}><option value="s">Summary by category</option><option value="d">Every entry</option></Select></MiniField>}
          <div className="flex-1" />
          <button className="btn-secondary" disabled={!csv} onClick={() => csv && downloadCsv(`${key}_${from}_${to}`, csv.headers, csv.rows)}><Download className="h-4 w-4" /> Excel (CSV)</button>
          <button className="btn-secondary" onClick={() => window.print()}><Printer className="h-4 w-4" /> Print / PDF</button>
        </div>
        <div className="p-6 print:p-0">
          <div className="rounded-lg border border-slate-200 bg-white print:border-0" data-print-title={`${def.label} · ${needsRange ? (from === "2000-01-01" ? "All time" : `${fmtDate(from)} to ${fmtDate(to)}`) : `As on ${fmtDate(todayISO())}`}`}>
            <div className="border-b border-slate-200 px-6 py-5 text-center">
              <div className="text-xs font-semibold uppercase tracking-wider text-ink-500">{brand.name}</div>
              <div className="mt-1 text-xl font-semibold">{def.label}</div>
              <div className="mt-0.5 text-sm text-ink-500">{needsRange ? (from === "2000-01-01" ? "All time" : `${fmtDate(from)} to ${fmtDate(to)}`) : `As on ${fmtDate(todayISO())}`}</div>
            </div>
            <div className="p-0" data-print={["wages", "pnl", "attendance"].includes(key) ? "landscape" : undefined}>
              {key === "pnl" && <PnL {...props} />}
              {key === "sales_customer" && <SalesByCustomer {...props} />}
              {key === "sales_item" && <SalesByItem {...props} />}
              {key === "sales_register" && <SalesRegister {...props} />}
              {key === "payments_rcvd" && <PaymentsReceived {...props} />}
              {key === "cust_balances" && <CustomerBalances {...props} />}
              {key === "ar_ageing" && <ArAgeing {...props} />}
              {key === "cust_statement" && <CustomerStatementR {...props} />}
              {key === "receivables" && <ReceivablesR {...props} />}
              {key === "daybook" && <DayBook {...props} />}
              {key === "account" && <AccountStatement {...props} />}
              {key === "expenses" && <ExpensesR {...props} />}
              {key === "payables" && <Ageing {...props} />}
              {key === "party" && <PartyStatement {...props} />}
              {key === "purchases" && <Purchases {...props} />}
              {key === "gst" && <GstSummary {...props} />}
              {key === "contractor" && <ContractorWO {...props} />}
              {key === "wages" && <WageRegister {...props} />}
              {key === "attendance" && <AttendanceSummary {...props} />}
              {key === "advances" && <AdvancesR {...props} />}
              {key === "salary" && <SalaryRegister {...props} />}
              {key === "materials" && <MaterialsR {...props} />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PartyPick({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [t, setT] = useState<"supplier" | "contractor">("supplier");
  return <div className="flex gap-1"><Select className="w-32 py-1.5" value={t} onChange={e => { setT(e.target.value as "supplier"); onChange(""); }}><option value="supplier">Supplier</option><option value="contractor">Contractor</option></Select><PartySelect type={t} className="w-56 py-1.5" value={value} onChange={onChange} /></div>;
}
function CustomerPick({ value, onChange, required }: { value: string; onChange: (v: string) => void; required?: boolean }) {
  const list = useList("parties", { select: "id,name", eq: { type: "client" }, order: [{ col: "name" }] });
  return <Select className="w-60 py-1.5" value={value} onChange={e => onChange(e.target.value)}><option value="">{required ? "Choose customer" : "All customers"}</option>{(list.data ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>;
}
function TeamPick({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const teams = useTeams();
  return <Select className="w-44 py-1.5" value={value} onChange={e => onChange(e.target.value)}><option value="">All teams</option>{(teams.data ?? []).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>;
}

type P = { from: string; to: string; project: string; party: string; account: string; team: string; category: string; ttype: string; accType: string; detail: boolean;
  customer: string; basis: "invoiced" | "received"; gstMode: "excl" | "incl"; setCsv: (c: { headers: string[]; rows: (string | number | null)[][] } | null) => void };

// ---- generic report table -------------------------------------------------
/** Shorter column headings on paper so tables fit A4 without headings wrapping (screen keeps the full words). */
const SHORT: Record<string, string> = {
  "Opening balance": "Opening", "Closing balance": "Closing", "Advance to recover": "Adv. to recover", "Sites (days · wages)": "Sites",
  "Allowances": "Allow.", "Deductions": "Deduct.", "Taxable value": "Taxable", "Invoice number": "Invoice no", "Invoice date": "Date",
  "Supplier invoice no.": "Supp. inv no", "Place of supply": "POS", "Customer GSTIN": "GSTIN", "Supplier GSTIN": "GSTIN", "Round off / adj.": "Round off",
  "Transport & allowances": "Transport", "Other expenses": "Other exp.", "Contract value": "Contract", "Sales (invoiced, excl. GST)": "Sales (excl. GST)",
  "Labour (wages)": "Labour", "Profit / loss": "Profit", "Recovered in period": "Recovered", "Given in period": "Given",
};
export function PrintHead({ h, ph }: { h: string; ph?: string }) {
  const p = ph ?? SHORT[h];
  return p && p !== h ? <><span className="print:hidden">{h}</span><span className="hidden print:inline">{p}</span></> : <>{h}</>;
}
interface RCol { h: string; ph?: string; v: (r: Row) => string | number | null | undefined; money?: boolean; num?: boolean; total?: boolean; bold?: boolean; cls?: (r: Row) => string | undefined }
function RTable({ cols, rows, setCsv, empty = "No data for this period", footer, rowCls }: { cols: RCol[]; rows: Row[]; setCsv: P["setCsv"]; empty?: string; footer?: ReactNode; rowCls?: (r: Row) => string | undefined }) {
  const sig = JSON.stringify([cols.map(c => c.h), rows]);
  useEffect(() => { setCsv({ headers: cols.map(c => c.h), rows: rows.map(r => cols.map(c => { const v = c.v(r); return v === undefined ? null : v; })) }); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sig]);
  if (!rows.length) return <Empty title={empty} />;
  const right = (c: RCol) => c.money || c.num;
  return (
    <div className="overflow-x-auto print:overflow-visible">
    <table className="w-full text-[13px] print:text-[11px] [&_td]:px-3 [&_th]:px-3">
      <thead><tr className="bg-slate-50">{cols.map(c => <th key={c.h} className={cx("th", right(c) && "text-right")}><PrintHead h={c.h} ph={c.ph} /></th>)}</tr></thead>
      <tbody>{rows.map((r, i) => (
        <tr key={i} className={cx("border-t border-slate-100 break-inside-avoid", rowCls?.(r))}>
          {cols.map(c => { const v = c.v(r); return <td key={c.h} className={cx("px-4 py-2", (right(c) || c.h === "Date") && "whitespace-nowrap", right(c) && "text-right tabular-nums", c.bold && "font-semibold", c.cls?.(r))}>{c.money ? (v === null || v === undefined || v === "" ? "" : inr(v as number)) : c.num ? qty(v as number) : (v ?? "")}</td>; })}
        </tr>))}
      </tbody>
      {cols.some(c => c.total) && <tfoot><tr className="border-t-2 border-slate-300 bg-slate-50 font-semibold">{cols.map((c, i) => (
        <td key={c.h} className={cx("px-4 py-2.5", right(c) && "text-right tabular-nums")}>{c.total ? (c.money ? inr(rows.reduce((s, r) => s + n(c.v(r)), 0)) : qty(rows.reduce((s, r) => s + n(c.v(r)), 0))) : i === 0 ? "Total" : ""}</td>))}</tr></tfoot>}
      {footer}
    </table>
    </div>
  );
}

// ---- P&L ------------------------------------------------------------------
function PnL({ from, to, basis, gstMode: gm, setCsv }: P) {
  const gstMode = basis === "received" ? "incl" : gm;
  const projects = useProjects();
  const fin = useList("project_financials", { select: "project_id,contract_value", order: [{ col: "project_id" }] });
  const tx = useList("v_transactions", { select: "id,category,amount,project_id,is_void,txn_date", gte: { txn_date: from }, lte: { txn_date: to }, inList: { category: ["expense", "other_income"] } });
  const sales = useList("sales_docs", { select: "id,doc_no,project_id,subtotal,tax_amount,adjustment,total,doc_date,status,is_void", eq: { doc_type: "invoice" }, gte: { doc_date: from }, lte: { doc_date: to }, enabled: basis === "invoiced" });
  const rcpts = useList("v_project_receipts", { select: "project_id,amount,txn_date,transaction_id", gte: { txn_date: from }, lte: { txn_date: to }, order: [{ col: "txn_date" }], enabled: basis === "received" });
  const expIds = (tx.data ?? []).filter(t => t.category === "expense" && !t.is_void).map(t => t.id);
  const expTax = useList("expense_items", { select: "transaction_id,tax", inList: { transaction_id: expIds }, enabled: gstMode === "excl" && expIds.length > 0 });
  const bills = useList("v_bill_balances", { select: "id,bill_type,project_id,subtotal,tax_amount,total,retention,other_deductions,is_void,bill_date,balance", gte: { bill_date: from }, lte: { bill_date: to } });
  const wages = useList("v_wage_lines", { select: "id,project_id,wage,day_value,work_date", gte: { work_date: from }, lte: { work_date: to } });
  const adj = useList("wage_adjustments", { select: "id,project_id,kind,amount,adj_date", gte: { adj_date: from }, lte: { adj_date: to } });
  // office salaries: the month's slip (full salary − deductions), counted in the month it is for
  const slips = useList("salary_slips", { select: "id,project_id,month,net", gte: { month: from }, lte: { month: to }, order: [{ col: "month" }] });
  // advances are tracked on their own: each advance with what is recovered from wages and what is still outstanding
  const adv = useList("v_advances", { select: "advance_id,advance_source,employee_id,project_id,adv_date,amount,recovered,outstanding", order: [{ col: "adv_date" }] });
  const setoffs = useList("v_advance_setoffs", { select: "id,project_id,setoff_date,amount", gte: { setoff_date: from }, lte: { setoff_date: to }, order: [{ col: "setoff_date" }] });
  const loading = [tx, bills, wages, adj, slips, projects, adv, setoffs, sales, rcpts, expTax].some(q => q.isLoading && q.fetchStatus !== "idle");
  const rows = useMemo(() => {
    const taxOf = new Map<string, number>();
    for (const i of expTax.data ?? []) taxOf.set(i.transaction_id, (taxOf.get(i.transaction_id) ?? 0) + n(i.tax));
    const m = new Map<string, Row>();
    const get = (id: string | null) => { const k = id ?? "none"; if (!m.has(k)) { const p = (projects.data ?? []).find(x => x.id === id); m.set(k, { id: k, name: p ? `${p.name}` : "Company overhead (no project)", code: p?.code ?? "", kind: p?.kind ?? "office", contract: n((fin.data ?? []).find(f => f.project_id === id)?.contract_value), income: 0, material: 0, contractor: 0, labour: 0, expense: 0 }); } return m.get(k)!; };
    for (const t of tx.data ?? []) { if (t.is_void) continue; const r = get(t.project_id); if (t.category === "expense") r.expense += n(t.amount) - (gstMode === "excl" ? taxOf.get(t.id) ?? 0 : 0); else r.income += n(t.amount); }
    // income: invoices (accrual, like Zoho) or cash received
    if (basis === "invoiced") for (const d of sales.data ?? []) { if (d.is_void || d.status === "draft") continue; const r = get(d.project_id); r.income += gstMode === "excl" ? n(d.subtotal) + n(d.adjustment) : n(d.total); }
    else for (const x of rcpts.data ?? []) { const r = get(x.project_id); r.income += n(x.amount); }
    // costs on accrual: gross bill value (retention is still a cost, just paid later)
    for (const b of bills.data ?? []) { if (b.is_void) continue; const r = get(b.project_id); const v = n(b.subtotal) + (gstMode === "excl" ? 0 : n(b.tax_amount)) - n(b.other_deductions); if (b.bill_type === "supplier") r.material += v; else r.contractor += v; }
    for (const w of wages.data ?? []) { const r = get(w.project_id); r.wages = n(r.wages) + n(w.wage); r.labour += n(w.wage); }
    for (const sl of slips.data ?? []) { const r = get(sl.project_id); r.salary = n(r.salary) + n(sl.net); r.wages = n(r.wages) + n(sl.net); r.labour += n(sl.net); }
    // transport allowance etc. (less deductions): its own column, still part of labour cost
    for (const a of adj.data ?? []) { const r = get(a.project_id); const v = a.kind === "allowance" ? n(a.amount) : -n(a.amount); r.allow = n(r.allow) + v; r.labour += v; }
    return [...m.values()].map(r => ({ ...r, cost: r.material + r.contractor + r.labour + r.expense, profit: r.income - (r.material + r.contractor + r.labour + r.expense) } as Row))
      .filter(r => r.income || r.material || r.contractor || r.labour || r.expense)
      .sort((a, b) => (a.kind === "office" ? 1 : 0) - (b.kind === "office" ? 1 : 0) || b.income - a.income);
  }, [tx.data, bills.data, wages.data, adj.data, slips.data, projects.data, fin.data, sales.data, rcpts.data, expTax.data, basis, gstMode]);
  if (loading) return <Loading />;
  const sites = rows.filter(r => r.kind !== "office");
  const office = rows.filter(r => r.kind === "office");
  const sum = (list: Row[], k: string) => list.reduce((s, r) => s + n(r[k]), 0);
  const siteProfit = sum(sites, "profit"), officeCost = sum(office, "cost") - sum(office, "income");
  const advAll = adv.data ?? [];
  const inPeriod = (d: string) => d >= from && d <= to;
  const advGiven = advAll.reduce((t, x) => t + n(x.amount), 0);
  const advRecovered = advAll.reduce((t, x) => t + n(x.recovered), 0);
  const advOutstanding = advAll.reduce((t, x) => t + n(x.outstanding), 0);
  const advGivenPeriod = advAll.filter(x => x.advance_source === "txn" && inPeriod(x.adv_date)).reduce((t, x) => t + n(x.amount), 0);
  const advRecPeriod = (setoffs.data ?? []).reduce((t, x) => t + n(x.amount), 0);
  // by site: given and recovered in the period, still to recover to date
  const advBySite = new Map<string, { given: number; rec: number; open: number }>();
  const slot = (k: string) => { const c = advBySite.get(k) ?? { given: 0, rec: 0, open: 0 }; advBySite.set(k, c); return c; };
  for (const x of advAll) { const c = slot(x.project_id ?? (x.advance_source === "opening" ? "opening" : "none")); if (x.advance_source === "txn" && inPeriod(x.adv_date)) c.given += n(x.amount); c.open += n(x.outstanding); }
  for (const x of setoffs.data ?? []) slot(x.project_id ?? "opening").rec += n(x.amount);
  const pname = (id: string) => id === "opening" ? "Opening advances (before the app)" : id === "none" ? "No site recorded (older entries)" : (projects.data ?? []).find(x => x.id === id)?.name ?? "Removed site";
  const advMemo = [...advBySite.entries()].filter(([, c]) => c.given > 0.009 || c.rec > 0.009 || c.open > 0.009).sort((a, b) => b[1].open - a[1].open);
  // head office & overhead, part by part
  const hoParts: [string, number][] = [["Office salaries (salary slips)", sum(office, "salary")], ["Labour (wages)", sum(office, "wages") - sum(office, "salary")], ["Transport & allowances", sum(office, "allow")], ["Other expenses", sum(office, "expense")],
    ["Material", sum(office, "material")], ["Contractors", sum(office, "contractor")], [basis === "invoiced" ? "Less: income (sales / other income not linked to a site)" : "Less: money received not linked to a site", -sum(office, "income")]];
  const noSiteSales = basis === "invoiced" ? (sales.data ?? []).filter(d => !d.is_void && d.status !== "draft" && !d.project_id) : [];
  const noSiteAmt = noSiteSales.reduce((t, d) => t + (gstMode === "excl" ? n(d.subtotal) + n(d.adjustment) : n(d.total)), 0);
  return (
    <div>
      <RTable rows={sites} setCsv={setCsv} empty="No income or cost in this period"
        cols={[
          { h: "Project", v: r => r.code && r.code.toLowerCase() !== String(r.name).toLowerCase() ? `${r.name} (${r.code})` : r.name, bold: true },
          { h: basis === "invoiced" ? `Sales (invoiced${gstMode === "excl" ? ", excl. GST" : ", incl. GST"})` : "Received from client", v: r => r.income, money: true, total: true },
          { h: "Material", v: r => r.material, money: true, total: true },
          { h: "Contractors", v: r => r.contractor, money: true, total: true },
          { h: "Labour (wages)", v: r => n(r.wages), money: true, total: true },
          { h: "Transport & allowances", v: r => n(r.allow), money: true, total: true },
          { h: "Other expenses", v: r => r.expense, money: true, total: true },
          { h: "Total cost", v: r => r.cost, money: true, total: true },
          { h: "Profit / loss", v: r => r.profit, money: true, total: true, bold: true, cls: r => r.profit < 0 ? "text-red-600" : "text-emerald-700" },
          { h: "Margin", v: r => r.income ? `${Math.round(r.profit / r.income * 100)}%` : "—", num: false },
          { h: "Contract value", v: r => r.contract || null, money: true },
        ]} />
      <div className="flex flex-col gap-6 border-t border-slate-200 p-6 text-sm md:flex-row md:items-start md:justify-between">
      <div className="max-w-md space-y-4">
      <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-4">
        <div className="mb-2 font-semibold text-ink-900">Wage advances <span className="font-normal text-ink-500">(to date)</span></div>
        <div className="flex justify-between"><span>Given</span><span className="tabular-nums">{inr(advGiven)}</span></div>
        <div className="flex justify-between"><span>Recovered against wages</span><span className="tabular-nums">− {inr(advRecovered)}</span></div>
        <div className="flex justify-between border-t border-amber-200 pt-1 font-semibold"><span>Still to recover</span><span className="tabular-nums">{inr(advOutstanding)}</span></div>
        <div className="mt-1 text-xs text-ink-500">In this period: given {inr(advGivenPeriod)} · recovered {inr(advRecPeriod)}</div>
        <div className="mt-2 text-xs text-ink-600">"Recovered" is only what was actually set off against wages when paying (or recorded as recovered) — not worked out from the worker's balance. An advance is cash paid out early, so it is <b>not a cost</b>: the wages it pays for are already in Labour.</div>
      </div>
      {advMemo.length > 0 && (
        <div className="rounded-lg border border-slate-200 p-4">
          <div className="mb-2 font-semibold text-ink-900">Memo: advances recoverable from wages, by site <span className="font-normal text-ink-500">(not a cost)</span></div>
          <table className="w-full text-[13px]"><thead><tr className="text-left text-xs text-ink-500"><th className="py-1">Site</th><th className="py-1 text-right">Given in period</th><th className="py-1 text-right">Recovered in period</th><th className="py-1 text-right">Still to recover</th></tr></thead>
            <tbody>{advMemo.map(([pid, c]) => <tr key={pid} className="border-t border-slate-100"><td className={cx("py-1", pid === "none" && "text-amber-700")}>{pname(pid)}</td>
              <td className="py-1 text-right tabular-nums">{inr(c.given)}</td><td className="py-1 text-right tabular-nums">{inr(c.rec)}</td><td className="py-1 text-right tabular-nums">{inr(c.open)}</td></tr>)}</tbody></table>
          <div className="mt-1 text-[11px] text-ink-500">Per worker: Reports → Wage advances.</div>
        </div>
      )}
      </div>
      <div className="w-full max-w-md space-y-1.5">
        <div className="flex justify-between"><span>Profit from sites</span><span className="tabular-nums">{inr(siteProfit)}</span></div>
        {officeCost >= 0
          ? <div className="flex justify-between"><span>Less: Head office & overhead (net cost)</span><span className="tabular-nums">− {inr(officeCost)}</span></div>
          : <div className="flex justify-between"><span>Add: Head office (net income{noSiteAmt > 0 ? ", incl. sales with no site" : ""})</span><span className="tabular-nums">+ {inr(-officeCost)}</span></div>}
        {hoParts.some(([, v]) => Math.abs(v) > 0.009) && <div className="ml-4 space-y-0.5 border-l-2 border-slate-200 pl-3 text-xs text-ink-600" data-testid="ho-parts">
          {hoParts.filter(([, v]) => Math.abs(v) > 0.009).map(([l, v]) => <div key={l} className="flex justify-between"><span>{l}</span><span className="tabular-nums">{v < 0 ? `− ${inr(-v)}` : inr(v)}</span></div>)}
        </div>}
        <div className={cx("flex justify-between border-t border-slate-300 pt-2 text-base font-semibold", siteProfit - officeCost < 0 ? "text-red-600" : "text-emerald-700")}><span>Net profit / loss</span><span className="tabular-nums">{inr(siteProfit - officeCost)}</span></div>
        <div className="pt-2 text-xs text-ink-500">{basis === "invoiced"
          ? <>Income is invoices dated in the period (sent, not void; drafts left out){gstMode === "excl" ? ", without GST — GST collected belongs to the government. Costs are also without the GST you can claim back" : ", with GST"}. </>
          : <>Income is money received from customers in the period (incl. TDS deducted by them; including GST). </>}
          Material and contractor costs are bills dated in the period (including retention).
          {noSiteSales.length > 0 && <div className="no-print mt-2 rounded-md bg-red-50 px-3 py-2 font-medium text-red-700">{noSiteSales.length} invoice(s) worth {inr(noSiteAmt)} have no project, so their sales show under Head office instead of the site ({noSiteSales.map(d => d.doc_no).slice(0, 8).join(", ")}{noSiteSales.length > 8 ? "…" : ""}). Open each in Sales → Invoices → Edit and choose the project.</div>} Labour is wages earned from attendance (split by site when a worker works at two sites in a day); transport and other allowances are shown separately. MD investment, drawings and transfers are not income or cost.</div>
      </div>
      </div>
    </div>
  );
}

function ReceivablesR({ setCsv }: P) {
  const list = useList("v_project_summary", { eq: { kind: "site" }, order: [{ col: "name" }] });
  if (list.isLoading) return <Loading />;
  return <RTable rows={(list.data ?? []).filter(r => n(r.contract_value) || n(r.received))} setCsv={setCsv}
    cols={[{ h: "Project", v: r => `${r.name} (${r.code})`, bold: true }, { h: "Client", v: r => r.client_name }, { h: "Status", v: r => r.status },
      { h: "Contract", v: r => r.base_contract, money: true, total: true }, { h: "Variations", v: r => r.variations, money: true, total: true },
      { h: "Total value", v: r => r.contract_value, money: true, total: true }, { h: "Received", v: r => r.received, money: true, total: true },
      { h: "To receive", v: r => r.receivable, money: true, total: true, bold: true }]} />;
}

/** Wage payments made for a week: how much of the worker's (or team's) pay that week was allowances, so the
 *  cash book shows where transport allowance was paid. Only a note — the payment amount is unchanged. */
function useWeekAllowances(rows: Row[]) {
  const weeks = rows.filter(r => r.category === "wage_payment" && r.week_start).map(r => String(r.week_start)).sort();
  const q = useList("wage_adjustments", { select: "employee_id,adj_date,amount", eq: { kind: "allowance" }, gte: { adj_date: weeks[0] }, lte: { adj_date: weeks.length ? addDays(weeks[weeks.length - 1], 6) : undefined },
    order: [{ col: "adj_date" }], enabled: weeks.length > 0 });
  return (r: Row) => {
    if (r.category !== "wage_payment" || !r.week_start || !q.data) return "";
    const emps = new Set(((r.lines as Row[] | undefined) ?? [r]).filter(x => !x.is_void).map(x => x.employee_id));
    const end = addDays(r.week_start, 6);
    const v = q.data.filter(a => emps.has(a.employee_id) && a.adj_date >= r.week_start && a.adj_date <= end).reduce((t, a) => t + n(a.amount), 0);
    return v > 0 ? `incl. allowances ${inr(v)}` : "";
  };
}

function DayBook({ from, to, project, account, accType, ttype, category, setCsv }: P) {
  const list = useList("v_transactions", { gte: { txn_date: from }, lte: { txn_date: to },
    eq: { project_id: project || undefined, account_id: account || undefined, account_type: accType || undefined, category: ttype || undefined, expense_category_id: category || undefined },
    order: [{ col: "txn_date" }, { col: "created_at" }] });
  const rows = groupWageBatches((list.data ?? []).filter(r => !r.is_void));   // a team wage payment = one line
  const allowNote = useWeekAllowances(rows);
  if (list.isLoading) return <Loading />;
  return <RTable rows={rows} setCsv={setCsv}
    cols={[{ h: "Date", v: r => fmtDate(r.txn_date) }, { h: "No.", v: r => r.txn_no }, { h: "Type", v: r => CATEGORY_LABEL[r.category] },
      { h: "Party / worker / category", v: r => r.party_name ?? r.employee_name ?? r.expense_category ?? r.team_name ?? "" }, { h: "Project", v: r => r.project_code },
      { h: "Account", v: r => r.account_name }, { h: "Mode", v: r => MODE_LABEL[r.mode] }, { h: "Notes", v: r => [r.description, allowNote(r)].filter(Boolean).join(" · ") },
      { h: "In", v: r => r.direction === "in" ? n(r.amount) : null, money: true, total: true, cls: () => "text-emerald-700" },
      { h: "Out", v: r => r.direction === "out" ? n(r.amount) : null, money: true, total: true }]} />;
}

function AccountStatement({ from, to, account, setCsv }: P) {
  const accounts = useAccounts();
  const acc = (accounts.data ?? []).find(a => a.id === account);
  const all = useList("v_transactions", { select: "id,txn_no,txn_date,category,direction,amount,is_void,party_name,employee_name,expense_category,description,project_code,reference,created_at,batch_id,team_name,week_start,employee_code,employee_id", eq: { account_id: account }, lte: { txn_date: to }, order: [{ col: "txn_date" }, { col: "created_at" }], enabled: !!account });
  const live = (all.data ?? []).filter(r => !r.is_void);
  // same rule as Bank & cash and the cash book: opening balance + entries from the opening date on
  const opening = balanceBefore(acc, live, from);
  // entries dated before the account's opening date are already inside the opening balance: not listed (totals tie)
  const rows = withRunning(acc, opening, groupWageBatches(live.filter(r => r.txn_date >= from && countsInBalance(acc, r.txn_date)))).map(r => ({ ...r, bal: r.running }) as Row);
  const bal = [...rows].reverse().find(r => r.bal != null)?.bal ?? opening;
  const allowNote = useWeekAllowances(rows);
  if (!account) return <Empty title="Choose a bank or petty cash account" />;
  if (all.isLoading || !acc) return <Loading />;
  return (
    <div>
      <div className="flex justify-between border-b border-slate-100 bg-slate-50 px-6 py-2 text-sm"><span>{acc.name} — opening balance</span><b className="tabular-nums">{inr(opening)}</b></div>
      <RTable rows={rows} setCsv={setCsv} empty="No entries in this period"
        cols={[{ h: "Date", v: r => fmtDate(r.txn_date) }, { h: "No.", v: r => r.txn_no }, { h: "Type", v: r => CATEGORY_LABEL[r.category] },
          { h: "Detail", v: r => [r.party_name ?? r.employee_name ?? r.expense_category, r.description, allowNote(r)].filter(Boolean).join(" — ") }, { h: "Project", v: r => r.project_code },
          { h: "In", v: r => r.direction === "in" ? n(r.amount) : null, money: true, total: true }, { h: "Out", v: r => r.direction === "out" ? n(r.amount) : null, money: true, total: true },
          { h: "Balance", v: r => r.bal, money: true, bold: true }]} />
      <div className="flex justify-between border-t border-slate-200 px-6 py-3 text-sm font-semibold"><span>Closing balance</span><span className="tabular-nums">{inr(bal)}</span></div>
    </div>
  );
}

function ExpensesR({ from, to, project, account, accType, category, detail, setCsv }: P) {
  const list = useList("v_transactions", { select: "id,txn_no,txn_date,expense_category,amount,is_void,project_code,project_name,account_name,description,mode",
    eq: { category: "expense", project_id: project || undefined, account_id: account || undefined, account_type: accType || undefined, expense_category_id: category || undefined },
    gte: { txn_date: from }, lte: { txn_date: to }, order: [{ col: "txn_date" }, { col: "created_at" }] });
  // allowances from the wage sheet (transport etc.): paid to the worker with his wages, not from a separate voucher.
  // Left out when an account is chosen, because they are not paid from one account on their own.
  const withAllow = !account && !accType;
  const allow = useList("wage_adjustments", { select: "id,employee_id,project_id,adj_date,label,amount,expense_category_id", eq: { kind: "allowance", project_id: project || undefined, expense_category_id: category || undefined },
    gte: { adj_date: from }, lte: { adj_date: to }, order: [{ col: "adj_date" }], enabled: withAllow });
  const cats = useCategories(); const emps = useEmployees(); const projects = useProjects();
  const live = useMemo(() => (list.data ?? []).filter(t => !t.is_void), [list.data]);
  const allowRows = useMemo(() => (withAllow ? allow.data ?? [] : []).map(a => {
    const p = (projects.data ?? []).find(x => x.id === a.project_id);
    return { id: "adj:" + a.id, txn_no: "Wage sheet", txn_date: a.adj_date, expense_category: (cats.data ?? []).find(c => c.id === a.expense_category_id)?.name ?? "Allowance (no category)",
      amount: n(a.amount), project_code: p ? projectLabel(p) : "", account_name: "With wages", mode: null, is_allow: true,
      description: `${(emps.data ?? []).find(e => e.id === a.employee_id)?.name ?? ""} — ${a.label}` } as Row;
  }), [withAllow, allow.data, cats.data, emps.data, projects.data]);
  const eitems = useList("expense_items", { select: "transaction_id,description,qty,unit,sort_order", inList: { transaction_id: live.map(t => t.id) }, order: [{ col: "sort_order" }], enabled: detail && live.length > 0 });
  const itemsOf = (id: string) => (eitems.data ?? []).filter(i => i.transaction_id === id).map(i => `${i.description} ${qty(i.qty)}${i.unit ? " " + i.unit : ""}`).join(", ");
  const rows = useMemo(() => {
    const m = new Map<string, Row>();
    for (const t of [...live, ...allowRows]) {
      const k = (t.expense_category ?? "Other") + (t.is_allow ? " — paid with wages" : "");
      const r = m.get(k) ?? { cat: k, count: 0, amount: 0 }; r.count++; r.amount += n(t.amount); m.set(k, r);
    }
    return [...m.values()].sort((a, b) => b.amount - a.amount);
  }, [live, allowRows]);
  if (list.isLoading || (withAllow && allow.isLoading)) return <Loading />;
  const note = withAllow && allowRows.length > 0
    ? <div className="px-6 py-3 text-xs text-ink-500">Rows marked "paid with wages" are allowances entered on the wage sheet. The cash for them leaves in the wage payment (in the cash book as Wage payment), so they are not a separate voucher. They are already in the P&L under Transport & allowances.</div>
    : null;
  if (detail) return <div><RTable rows={[...live, ...allowRows].sort((a, b) => String(a.txn_date).localeCompare(String(b.txn_date)))} setCsv={setCsv} empty="No expenses for these filters"
    cols={[{ h: "Date", v: r => fmtDate(r.txn_date) }, { h: "No.", v: r => r.txn_no }, { h: "Category", v: r => r.expense_category, bold: true }, { h: "Project", v: r => r.project_code },
      { h: "Paid from", v: r => r.account_name }, { h: "Mode", v: r => r.mode ? MODE_LABEL[r.mode] : "" }, { h: "Items", v: r => r.is_allow ? r.description : itemsOf(r.id) || r.description }, { h: "Amount", v: r => n(r.amount), money: true, total: true }]} />{note}</div>;
  const total = rows.reduce((s, r) => s + r.amount, 0);
  return <div><RTable rows={rows} setCsv={setCsv} empty="No expenses for these filters" cols={[{ h: "Category", v: r => r.cat, bold: true }, { h: "Entries", v: r => r.count, num: true, total: true },
    { h: "Amount", v: r => r.amount, money: true, total: true }, { h: "Share", v: r => total ? `${(r.amount / total * 100).toFixed(1)}%` : "" }]} />{note}</div>;
}
function Ageing({ project, setCsv }: P) {
  const list = useList("v_bill_balances", { eq: { project_id: project || undefined }, order: [{ col: "bill_date" }] });
  const rows = useMemo(() => {
    const today = todayISO();
    const m = new Map<string, Row>();
    for (const b of list.data ?? []) {
      if (b.is_void || n(b.balance) <= 0.001) continue;
      const due = b.due_date ?? b.bill_date;
      const days = Math.floor((parseISO(today).getTime() - parseISO(due).getTime()) / 86400000);
      const bucket = days <= 0 ? "current" : days <= 30 ? "d30" : days <= 60 ? "d60" : days <= 90 ? "d90" : "d90p";
      const r = m.get(b.party_id) ?? { name: b.party_name, type: b.bill_type, current: 0, d30: 0, d60: 0, d90: 0, d90p: 0, total: 0 };
      r[bucket] += n(b.balance); r.total += n(b.balance); m.set(b.party_id, r);
    }
    return [...m.values()].sort((a, b) => b.total - a.total);
  }, [list.data]);
  if (list.isLoading) return <Loading />;
  return <RTable rows={rows} setCsv={setCsv} empty="Nothing pending — all bills are paid"
    cols={[{ h: "Supplier / contractor", v: r => r.name, bold: true }, { h: "Type", v: r => r.type }, { h: "Not yet due", v: r => r.current || null, money: true, total: true },
      { h: "1–30 days", v: r => r.d30 || null, money: true, total: true }, { h: "31–60 days", v: r => r.d60 || null, money: true, total: true },
      { h: "61–90 days", v: r => r.d90 || null, money: true, total: true }, { h: "Over 90 days", v: r => r.d90p || null, money: true, total: true, cls: () => "text-red-600" },
      { h: "Total due", v: r => r.total, money: true, total: true, bold: true }]} />;
}

function PartyStatement({ from, to, party, setCsv }: P) {
  const bills = useList("v_bill_balances", { select: "id,bill_no,bill_date,total,is_void,project_code,vendor_ref,party_name,retention", eq: { party_id: party }, lte: { bill_date: to }, enabled: !!party });
  const pays = useList("v_transactions", { select: "id,txn_no,txn_date,amount,is_void,category,account_name,reference,project_code", eq: { party_id: party }, lte: { txn_date: to }, enabled: !!party });
  const pRow = useList("parties", { select: "id,name,address,gstin,type", eq: { id: party }, enabled: !!party }).data?.[0];
  const company = useList("company_settings", { order: [{ col: "id" }] }).data?.[0];
  if (!party) return <Empty title="Choose a supplier or contractor" />;
  if (bills.isLoading || pays.isLoading) return <Loading />;
  // same lines and arithmetic as the supplier / contractor drawer statement
  const all = partyStatementLines(bills.data ?? [], pays.data ?? []);
  const opening = r2(all.filter(l => l.date < from).reduce((s, l) => s + l.debit - l.credit, 0));
  const lines = all.filter(l => l.date >= from);
  let bal = opening;
  const rows = lines.map(l => { bal = r2(bal + l.debit - l.credit); return { ...l, bal } as Row; });
  const retention = (bills.data ?? []).filter(b => !b.is_void).reduce((s, b) => s + n(b.retention), 0);
  const name = pRow?.name ?? (bills.data ?? [])[0]?.party_name ?? "";
  const printStatement = () => openStatement(statementHtml({ company: company ?? {}, customer: { ...(pRow ?? {}), name }, from, to, opening, lines,
    kind: pRow?.type === "contractor" ? "contractor" : "supplier", retention }));
  return (
    <div>
      <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50 px-6 py-2 text-sm"><span>{name} — opening balance <b className="ml-2 tabular-nums">{inr(opening)}</b></span>
        <button className="btn-secondary no-print py-1 text-xs" onClick={printStatement} disabled={!company}><Printer className="h-3.5 w-3.5" /> Print statement (A4)</button></div>
      <RTable rows={rows} setCsv={setCsv} empty="No bills or payments in this period"
        cols={[{ h: "Date", v: r => fmtDate(r.date) }, { h: "Document", v: r => r.ref }, { h: "Type", v: r => r.type }, { h: "Details", v: r => r.details },
          { h: "Billed", v: r => r.debit || null, money: true, total: true }, { h: "Paid", v: r => r.credit || null, money: true, total: true },
          { h: "Balance", v: r => r.bal, money: true, bold: true }]} />
      <div className="flex justify-between border-t border-slate-200 px-6 py-3 text-sm font-semibold"><span>{bal >= 0 ? "Balance payable" : "Advance with party"}</span><span className="tabular-nums">{inr(Math.abs(bal))}</span></div>
      {retention > 0 && <div className="px-6 pb-3 text-xs text-ink-500">Retention held {inr(retention)} is not in this balance — it becomes payable when released.</div>}
    </div>
  );
}

function Purchases({ from, to, project, detail, setCsv }: P) {
  const list = useList("v_bill_balances", { eq: { bill_type: "supplier", project_id: project || undefined }, gte: { bill_date: from }, lte: { bill_date: to }, order: [{ col: "bill_date" }] });
  const ids = (list.data ?? []).map(b => b.id);
  const types = useList("bills", { select: "id,gst_type", inList: { id: ids }, enabled: ids.length > 0 });
  const items = useList("bill_items", { select: "id,bill_id,description,hsn,unit,qty,rate,gst_percent,amount,tax,sort_order", inList: { bill_id: ids }, order: [{ col: "sort_order" }], enabled: ids.length > 0 });
  const parties = useList("parties", { select: "id,gstin", eq: { type: "supplier" } });
  if (list.isLoading || types.isLoading || items.isLoading) return <Loading />;
  const t = (id: string) => (types.data ?? []).find(x => x.id === id)?.gst_type ?? "intra";
  const gstin = (pid: string) => (parties.data ?? []).find(x => x.id === pid)?.gstin ?? "";
  const live = (list.data ?? []).filter(b => !b.is_void);
  if (detail) {
    const rows = live.flatMap(b => (items.data ?? []).filter(i => i.bill_id === b.id).map(i => ({ ...i, bill: b, ...gstSplit(n(i.tax), t(b.id)) } as Row)));
    return <RTable rows={rows} setCsv={setCsv} empty="No supplier bills in this period"
      cols={[{ h: "Date", v: r => fmtDate(r.bill.bill_date) }, { h: "Bill", v: r => r.bill.bill_no }, { h: "Supplier bill no.", v: r => r.bill.vendor_ref }, { h: "Supplier", v: r => r.bill.party_name },
        { h: "GSTIN", v: r => gstin(r.bill.party_id) }, { h: "Item", v: r => r.description, bold: true }, { h: "HSN", v: r => r.hsn }, { h: "Qty", v: r => `${qty(r.qty)} ${r.unit ?? ""}` },
        { h: "Rate", v: r => n(r.rate), money: true }, { h: "Taxable", v: r => n(r.amount), money: true, total: true }, { h: "GST %", v: r => `${n(r.gst_percent)}%` },
        { h: "CGST", v: r => r.cgst, money: true, total: true }, { h: "SGST", v: r => r.sgst, money: true, total: true }, { h: "IGST", v: r => r.igst, money: true, total: true },
        { h: "Line total", v: r => n(r.amount) + n(r.tax), money: true, total: true, bold: true }]} />;
  }
  const rows = live.map(b => {
    const its = (items.data ?? []).filter(i => i.bill_id === b.id);
    const withGst = its.filter(i => n(i.gst_percent) > 0), noGst = its.filter(i => n(i.gst_percent) === 0);
    const rates = [...new Set(withGst.map(i => n(i.gst_percent)))].sort((a, c) => a - c);
    const half = (g: number) => (g / 2).toString().replace(/\.0$/, "");
    const rateText = rates.length === 0 ? "No GST" : rates.map(g => t(b.id) === "inter" ? `IGST ${g}%` : `${half(g)}% + ${half(g)}%`).join(", ");
    return { ...b, ...gstSplit(n(b.tax_amount), t(b.id)), gstin: gstin(b.party_id), rateText,
      taxable_gst: withGst.reduce((x, i) => x + n(i.amount), 0), non_gst: noGst.reduce((x, i) => x + n(i.amount), 0) } as Row;
  });
  const noRef = rows.filter(r => !r.vendor_ref).length;
  const noGstin = [...new Set(rows.filter(r => !r.gstin).map(r => r.party_name))];
  return (
    <div>
      {(noRef > 0 || noGstin.length > 0) && (
        <div className="no-print mx-6 mt-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {noRef > 0 && <div>{noRef} bill{noRef > 1 ? "s have" : " has"} no supplier bill no. — open the bill (Accounts & Cash → Bills, or Materials → Supplier bills) and type it in, or enter it when receiving goods.</div>}
          {noGstin.length > 0 && <div>No GSTIN for: <b>{noGstin.join(", ")}</b> — add it in Masters → Suppliers (leave empty only if the supplier is not GST-registered).</div>}
        </div>
      )}
      <RTable rows={rows} setCsv={setCsv} empty="No supplier bills in this period"
        cols={[{ h: "Date", v: r => fmtDate(r.bill_date) }, { h: "Bill", v: r => r.bill_no }, { h: "Supplier bill no.", v: r => r.vendor_ref ?? "not entered", cls: r => r.vendor_ref ? undefined : "text-amber-600" }, { h: "Supplier", v: r => r.party_name },
          { h: "GSTIN", v: r => r.gstin || "not entered", cls: r => r.gstin ? undefined : "text-amber-600" }, { h: "Project", v: r => r.project_code }, { h: "GST rate", v: r => r.rateText },
          { h: "Taxable @GST", v: r => r.taxable_gst, money: true, total: true }, { h: "Non-GST", v: r => r.non_gst, money: true, total: true },
          { h: "CGST", v: r => r.cgst, money: true, total: true }, { h: "SGST", v: r => r.sgst, money: true, total: true }, { h: "IGST", v: r => r.igst, money: true, total: true },
          { h: "Round off", v: r => n(r.round_off), money: true, total: true },
          { h: "Total", v: r => r.total, money: true, total: true, bold: true }, { h: "Paid", v: r => r.paid, money: true, total: true }, { h: "Balance", v: r => r.balance, money: true, total: true }]} />
      <div className="px-6 py-3 text-xs text-ink-500">"Round off" changes only the amount payable — taxable value and GST (input credit) are as the supplier billed. "GST rate" shows CGST + SGST for within-state bills and IGST for other-state bills. "Non-GST" is the part of a bill with 0% GST (e.g. transport), so GST is worked on "Taxable @GST" only. Choose "Item lines (HSN)" for each item with its HSN.</div>
    </div>
  );
}

function GstSummary({ from, to, project, setCsv }: P) {
  const bills = useList("v_bill_balances", { select: "id,bill_type,bill_date,project_id,is_void", eq: { project_id: project || undefined }, gte: { bill_date: from }, lte: { bill_date: to } });
  const bids = (bills.data ?? []).filter(b => !b.is_void).map(b => b.id);
  const btypes = useList("bills", { select: "id,gst_type", inList: { id: bids }, enabled: bids.length > 0 });
  const bitems = useList("bill_items", { select: "id,bill_id,gst_percent,amount,tax", inList: { bill_id: bids }, enabled: bids.length > 0 });
  const exps = useList("v_transactions", { select: "id,txn_date,project_id,is_void", eq: { category: "expense", project_id: project || undefined }, gte: { txn_date: from }, lte: { txn_date: to } });
  const eids = (exps.data ?? []).filter(e => !e.is_void).map(e => e.id);
  const eitems = useList("expense_items", { select: "id,transaction_id,gst_percent,amount,tax", inList: { transaction_id: eids }, enabled: eids.length > 0 });
  const ebills = useList("expense_bills", { select: "transaction_id,gst_type", inList: { transaction_id: eids }, order: [{ col: "transaction_id" }], enabled: eids.length > 0 });
  const invs = useInvoices(from, to, project, "");
  const iids = (invs.data ?? []).map(d => d.id);
  const iitems = useList("sales_doc_items", { select: "id,doc_id,qty,rate,discount_percent,gst_percent,amount,tax", inList: { doc_id: iids }, enabled: iids.length > 0 });
  const loading = [bills, btypes, bitems, exps, eitems, ebills, invs, iitems].some(q => q.isLoading && q.fetchStatus !== "idle");
  const { rows, bySource, net } = useMemo(() => {
    const m = new Map<string, Row>(); const src = new Map<string, Row>();
    const net = { out: { cgst: 0, sgst: 0, igst: 0 }, in: { cgst: 0, sgst: 0, igst: 0 } };
    const add = (side: "out" | "in", date: string, source: string, rate: number, taxable: number, tax: number, type: string) => {
      const month = date.slice(0, 7); const k = `${side}|${month}|${rate}`;
      const sp = gstSplit(tax, type);
      const r = m.get(k) ?? { side, month, rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, gst: 0 };
      r.taxable += taxable; r.cgst += sp.cgst; r.sgst += sp.sgst; r.igst += sp.igst; r.gst += tax; m.set(k, r);
      const s2 = src.get(source) ?? { side, source, taxable: 0, cgst: 0, sgst: 0, igst: 0, gst: 0 };
      s2.taxable += taxable; s2.cgst += sp.cgst; s2.sgst += sp.sgst; s2.igst += sp.igst; s2.gst += tax; src.set(source, s2);
      net[side].cgst += sp.cgst; net[side].sgst += sp.sgst; net[side].igst += sp.igst;
    };
    for (const i of iitems.data ?? []) {
      const d = (invs.data ?? []).find(x => x.id === i.doc_id); if (!d || n(i.gst_percent) === 0) continue;
      add("out", d.doc_date, "Sales invoices", n(i.gst_percent), n(i.amount), n(i.tax), d.gst_type);
    }
    for (const i of bitems.data ?? []) {
      const b = (bills.data ?? []).find(x => x.id === i.bill_id); if (!b || n(i.gst_percent) === 0) continue;
      add("in", b.bill_date, b.bill_type === "supplier" ? "Supplier bills" : "Contractor bills", n(i.gst_percent), n(i.amount), n(i.tax), (btypes.data ?? []).find(x => x.id === b.id)?.gst_type ?? "intra");
    }
    for (const i of eitems.data ?? []) {
      const e = (exps.data ?? []).find(x => x.id === i.transaction_id); if (!e || n(i.gst_percent) === 0) continue;
      add("in", e.txn_date, "Expenses (shop bills)", n(i.gst_percent), n(i.amount), n(i.tax), (ebills.data ?? []).find(x => x.transaction_id === e.id)?.gst_type ?? "intra");
    }
    return { rows: [...m.values()].sort((a, b) => (a.side === b.side ? 0 : a.side === "out" ? -1 : 1) || a.month.localeCompare(b.month) || a.rate - b.rate), bySource: [...src.values()], net };
  }, [bills.data, btypes.data, bitems.data, exps.data, eitems.data, ebills.data, invs.data, iitems.data]);
  if (loading) return <Loading />;
  const monthName = (m: string) => parseISO(m + "-01").toLocaleDateString("en-IN", { month: "long", year: "numeric" });
  const pay = { cgst: r2(net.out.cgst - net.in.cgst), sgst: r2(net.out.sgst - net.in.sgst), igst: r2(net.out.igst - net.in.igst) };
  return (
    <div>
      <RTable rows={rows} setCsv={setCsv} empty="No GST on sales, bills or expenses in this period" rowCls={r => r.side === "out" ? "bg-emerald-50/40" : undefined}
        cols={[{ h: "GST", v: r => r.side === "out" ? "Output (sales)" : "Input (purchases)", bold: true }, { h: "Month", v: r => monthName(r.month) }, { h: "GST rate", v: r => `${r.rate}%` },
          { h: "Taxable value", v: r => r.taxable, money: true }, { h: "CGST", v: r => r.cgst, money: true }, { h: "SGST", v: r => r.sgst, money: true }, { h: "IGST", v: r => r.igst, money: true },
          { h: "Total GST", v: r => r.gst, money: true, bold: true }]} />
      <div className="grid gap-6 border-t border-slate-200 px-6 py-4 lg:grid-cols-2">
        <div>
          <div className="mb-2 text-sm font-semibold">By source</div>
          <table className="w-full text-[13px]">
            <thead><tr className="bg-slate-50"><th className="th">Source</th><th className="th text-right">Taxable</th><th className="th text-right">CGST</th><th className="th text-right">SGST</th><th className="th text-right">IGST</th><th className="th text-right">Total GST</th></tr></thead>
            <tbody>{bySource.map(r => <tr key={r.source} className="border-t border-slate-100"><td className="px-3 py-2">{r.source}</td>{["taxable", "cgst", "sgst", "igst", "gst"].map(k => <td key={k} className="px-3 py-2 text-right tabular-nums">{inr(r[k])}</td>)}</tr>)}</tbody>
          </table>
        </div>
        <div className="rounded-lg border border-slate-200 p-4 text-sm">
          <div className="mb-2 font-semibold">GST to pay for the period (output − input credit)</div>
          <table className="w-full"><thead><tr><th className="th" /><th className="th text-right">CGST</th><th className="th text-right">SGST</th><th className="th text-right">IGST</th></tr></thead>
            <tbody>
              <tr><td className="px-3 py-1.5">Output GST on sales</td>{(["cgst", "sgst", "igst"] as const).map(k => <td key={k} className="px-3 py-1.5 text-right tabular-nums">{inr(net.out[k])}</td>)}</tr>
              <tr><td className="px-3 py-1.5">Less: input GST credit</td>{(["cgst", "sgst", "igst"] as const).map(k => <td key={k} className="px-3 py-1.5 text-right tabular-nums">− {inr(net.in[k])}</td>)}</tr>
              <tr className="border-t border-slate-300 font-semibold"><td className="px-3 py-1.5">Net</td>{(["cgst", "sgst", "igst"] as const).map(k => <td key={k} className={cx("px-3 py-1.5 text-right tabular-nums", pay[k] < 0 && "text-emerald-700")}>{inr(pay[k])}</td>)}</tr>
            </tbody></table>
          <div className={cx("mt-3 flex justify-between border-t border-slate-200 pt-2 text-base font-semibold", pay.cgst + pay.sgst + pay.igst < 0 && "text-emerald-700")}>
            <span>{pay.cgst + pay.sgst + pay.igst >= 0 ? "Approx. GST payable" : "Input credit carried forward"}</span><span className="tabular-nums">{inr(Math.abs(pay.cgst + pay.sgst + pay.igst))}</span></div>
          <div className="mt-2 text-xs text-ink-500">An estimate to discuss with your auditor before filing GSTR-3B: IGST credit is set off first against IGST, then CGST and SGST; eligibility of input credit (e.g. blocked credits) is not checked here.</div>
        </div>
      </div>
      <div className="px-6 pb-4 text-xs text-ink-500">Output GST: sent sales invoices by invoice date (drafts and void left out). Input GST: supplier bills, contractor bills and expense shop bills by bill date. Lines at 0% GST are left out.</div>
    </div>
  );
}

// ---- sales -----------------------------------------------------------------
function useInvoices(from: string, to: string, project: string, customer: string) {
  const q = useList("v_sales_docs", { select: "id,doc_no,doc_date,due_date,customer_id,customer_name,customer_gstin,place_of_supply,gst_type,project_code,project_id,subtotal,tax_amount,adjustment,total,paid,balance_due,display_status,status,is_void,reference_no",
    eq: { doc_type: "invoice", project_id: project || undefined, customer_id: customer || undefined }, gte: { doc_date: from }, lte: { doc_date: to }, order: [{ col: "doc_date" }, { col: "doc_no" }] });
  return { ...q, data: q.data?.filter(d => !d.is_void && d.status !== "draft") };
}

function SalesByCustomer({ from, to, project, customer, setCsv }: P) {
  const invs = useInvoices(from, to, project, customer);
  if (invs.isLoading) return <Loading />;
  const m = new Map<string, Row>();
  for (const d of invs.data ?? []) {
    const r = m.get(d.customer_id) ?? { name: d.customer_name, count: 0, sales: 0, gst: 0, total: 0, due: 0 };
    r.count++; r.sales += n(d.subtotal) + n(d.adjustment); r.gst += n(d.tax_amount); r.total += n(d.total); r.due += n(d.balance_due); m.set(d.customer_id, r);
  }
  return <RTable rows={[...m.values()].sort((a, b) => b.total - a.total)} setCsv={setCsv} empty="No invoices in this period"
    cols={[{ h: "Customer", v: r => r.name, bold: true }, { h: "Invoices", v: r => r.count, num: true, total: true }, { h: "Sales (excl. GST)", v: r => r.sales, money: true, total: true },
      { h: "GST", v: r => r.gst, money: true, total: true }, { h: "Sales with tax", v: r => r.total, money: true, total: true, bold: true }, { h: "Still due", v: r => r.due, money: true, total: true }]} />;
}

function SalesByItem({ from, to, project, customer, setCsv }: P) {
  const invs = useInvoices(from, to, project, customer);
  const ids = (invs.data ?? []).map(d => d.id);
  const items = useList("sales_doc_items", { select: "id,doc_id,name,hsn,unit,qty,rate,discount_percent,gst_percent,amount,tax", inList: { doc_id: ids }, enabled: ids.length > 0 });
  if (invs.isLoading || (items.isLoading && items.fetchStatus !== "idle")) return <Loading />;
  const m = new Map<string, Row>();
  for (const i of items.data ?? []) {
    const k = `${i.name.trim().toLowerCase()}|${i.unit ?? ""}`;
    const r = m.get(k) ?? { name: i.name, hsn: i.hsn, unit: i.unit, qty: 0, amount: 0, tax: 0 };
    r.qty += n(i.qty); r.amount += n(i.amount); r.tax += n(i.tax); if (!r.hsn && i.hsn) r.hsn = i.hsn; m.set(k, r);
  }
  return <RTable rows={[...m.values()].sort((a, b) => b.amount - a.amount)} setCsv={setCsv} empty="No items sold in this period"
    cols={[{ h: "Item", v: r => r.name, bold: true }, { h: "HSN/SAC", v: r => r.hsn ?? "" }, { h: "Quantity sold", v: r => `${qty(r.qty)} ${r.unit ?? ""}` },
      { h: "Amount (excl. GST)", v: r => r.amount, money: true, total: true }, { h: "Average price", v: r => r.qty ? r2(r.amount / r.qty) : 0, money: true },
      { h: "GST", v: r => r.tax, money: true, total: true }, { h: "With tax", v: r => r.amount + r.tax, money: true, total: true }]} />;
}

function SalesRegister({ from, to, project, customer, detail, setCsv }: P) {
  const invs = useInvoices(from, to, project, customer);
  const ids = (invs.data ?? []).map(d => d.id);
  const items = useList("sales_doc_items", { select: "id,doc_id,name,hsn,unit,qty,rate,discount_percent,gst_percent,amount,tax", inList: { doc_id: ids }, enabled: detail && ids.length > 0 });
  if (invs.isLoading || (items.isLoading && items.fetchStatus !== "idle")) return <Loading />;
  if (detail) {
    const m = new Map<string, Row>();
    for (const i of items.data ?? []) {
      const d = (invs.data ?? []).find(x => x.id === i.doc_id)!;
      const k = `${i.hsn ?? ""}|${n(i.gst_percent)}|${i.unit ?? ""}`;
      const r = m.get(k) ?? { hsn: i.hsn ?? "", rate: n(i.gst_percent), unit: i.unit ?? "", qty: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
      const sp = gstSplit(n(i.tax), d.gst_type);
      r.qty += n(i.qty); r.taxable += n(i.amount); r.cgst += sp.cgst; r.sgst += sp.sgst; r.igst += sp.igst; m.set(k, r);
    }
    const rows = [...m.values()].sort((a, b) => a.hsn.localeCompare(b.hsn) || a.rate - b.rate);
    return <div>
      <RTable rows={rows} setCsv={setCsv} empty="No invoices in this period"
        cols={[{ h: "HSN/SAC", v: r => r.hsn || "(missing)", bold: true, cls: r => r.hsn ? undefined : "text-red-600" }, { h: "UQC", v: r => r.unit }, { h: "Total quantity", v: r => r.qty, num: true },
          { h: "Rate", v: r => `${r.rate}%` }, { h: "Taxable value", v: r => r.taxable, money: true, total: true }, { h: "IGST", v: r => r.igst, money: true, total: true },
          { h: "CGST", v: r => r.cgst, money: true, total: true }, { h: "SGST", v: r => r.sgst, money: true, total: true }, { h: "Total value", v: r => r.taxable + r.cgst + r.sgst + r.igst, money: true, total: true }]} />
      {rows.some(r => !r.hsn) && <div className="px-6 py-3 text-xs text-red-600">Some lines have no HSN/SAC. Add it on the item (Sales → Items) and edit those invoices.</div>}
    </div>;
  }
  const rows = invs.data ?? [];
  const noGstin = rows.filter(d => !d.customer_gstin).length;
  return <div>
    <RTable rows={rows} setCsv={setCsv} empty="No invoices in this period"
      cols={[{ h: "Date", v: r => fmtDate(r.doc_date) }, { h: "Invoice#", v: r => r.doc_no, bold: true }, { h: "Customer", v: r => r.customer_name },
        { h: "GSTIN", v: r => r.customer_gstin ?? "" }, { h: "Type", v: r => r.customer_gstin ? "B2B" : "B2C" }, { h: "Place of supply", v: r => stateLabel(r.place_of_supply) },
        { h: "Project", v: r => r.project_code ?? "" },
        { h: "Taxable value", v: r => n(r.subtotal), money: true, total: true },
        { h: "CGST", v: r => gstSplit(r.tax_amount, r.gst_type).cgst, money: true, total: true }, { h: "SGST", v: r => gstSplit(r.tax_amount, r.gst_type).sgst, money: true, total: true },
        { h: "IGST", v: r => gstSplit(r.tax_amount, r.gst_type).igst, money: true, total: true }, { h: "Round off / adj.", v: r => n(r.adjustment) || null, money: true, total: true },
        { h: "Invoice total", v: r => n(r.total), money: true, total: true, bold: true }, { h: "Balance due", v: r => n(r.balance_due), money: true, total: true },
        { h: "Status", v: r => STATUS_LABEL[r.display_status] ?? r.display_status }]} />
    {noGstin > 0 && <div className="px-6 py-3 text-xs text-ink-500">{noGstin} invoice(s) to customers without a GSTIN are shown as B2C.</div>}
  </div>;
}

function PaymentsReceived({ from, to, project, customer, setCsv }: P) {
  const list = useList("v_transactions", { eq: { category: "client_receipt", party_id: customer || undefined, project_id: project || undefined }, gte: { txn_date: from }, lte: { txn_date: to }, order: [{ col: "txn_date" }, { col: "txn_no" }] });
  if (list.isLoading) return <Loading />;
  return <RTable rows={(list.data ?? []).filter(t => !t.is_void)} setCsv={setCsv} empty="No payments received in this period"
    cols={[{ h: "Date", v: r => fmtDate(r.txn_date) }, { h: "Payment#", v: r => r.txn_no, bold: true }, { h: "Customer", v: r => r.party_name ?? r.project_name ?? "" },
      { h: "Reference", v: r => r.reference ?? "" }, { h: "Mode", v: r => MODE_LABEL[r.mode] }, { h: "Deposit to", v: r => r.account_name }, { h: "Invoices", v: r => r.invoice_nos ?? "Advance" },
      { h: "Amount received", v: r => n(r.amount), money: true, total: true, bold: true }, { h: "TDS", v: r => n(r.tds_amount) || null, money: true, total: true },
      { h: "Unused (credit)", v: r => n(r.unapplied) || null, money: true, total: true }]} />;
}

function CustomerBalances({ setCsv }: P) {
  const list = useList("v_customer_balances", { order: [{ col: "name" }] });
  if (list.isLoading) return <Loading />;
  return <RTable rows={(list.data ?? []).filter(r => n(r.total_invoiced) || n(r.total_received) || n(r.unused_credits))} setCsv={setCsv} empty="No customer activity yet"
    cols={[{ h: "Customer", v: r => r.name, bold: true }, { h: "GSTIN", v: r => r.gstin ?? "" }, { h: "Invoiced", v: r => n(r.total_invoiced), money: true, total: true },
      { h: "Received (incl. TDS)", v: r => n(r.total_received) + n(r.total_tds), money: true, total: true }, { h: "Invoice balance", v: r => n(r.receivables), money: true, total: true },
      { h: "Overdue", v: r => n(r.overdue) || null, money: true, total: true, cls: () => "text-red-600" }, { h: "Unused credits", v: r => n(r.unused_credits) || null, money: true, total: true },
      { h: "Net balance", v: r => n(r.receivables) - n(r.unused_credits), money: true, total: true, bold: true }]} />;
}

function ArAgeing({ customer, detail, setCsv }: P) {
  const list = useList("v_sales_docs", { select: "id,doc_no,doc_date,due_date,customer_id,customer_name,balance_due,total,status,is_void,project_code", eq: { doc_type: "invoice", customer_id: customer || undefined }, order: [{ col: "due_date" }] });
  if (list.isLoading) return <Loading />;
  const today = todayISO();
  const days = (d: string) => Math.round((parseISO(today).getTime() - parseISO(d).getTime()) / 86400000);
  const bucket = (d: Row) => { const x = days(d.due_date ?? d.doc_date); return x <= 0 ? "current" : x <= 15 ? "b15" : x <= 30 ? "b30" : x <= 45 ? "b45" : "b45p"; };
  const open = (list.data ?? []).filter(d => !d.is_void && d.status !== "draft" && n(d.balance_due) > 0.001);
  const B: [string, string][] = [["current", "Current"], ["b15", "1-15 days"], ["b30", "16-30 days"], ["b45", "31-45 days"], ["b45p", "> 45 days"]];
  if (detail) return <RTable rows={open.map(d => ({ ...d, age: Math.max(0, days(d.due_date ?? d.doc_date)), b: bucket(d) }))} setCsv={setCsv} empty="Nothing due"
    cols={[{ h: "Customer", v: r => r.customer_name, bold: true }, { h: "Invoice#", v: r => r.doc_no }, { h: "Date", v: r => fmtDate(r.doc_date) }, { h: "Due date", v: r => fmtDate(r.due_date) },
      { h: "Project", v: r => r.project_code ?? "" }, { h: "Days overdue", v: r => r.age || "—" }, { h: "Bucket", v: r => B.find(b => b[0] === r.b)![1] },
      { h: "Invoice total", v: r => n(r.total), money: true, total: true }, { h: "Balance due", v: r => n(r.balance_due), money: true, total: true, bold: true }]} />;
  const m = new Map<string, Row>();
  for (const d of open) { const r = m.get(d.customer_id) ?? { name: d.customer_name, current: 0, b15: 0, b30: 0, b45: 0, b45p: 0, total: 0 }; r[bucket(d)] += n(d.balance_due); r.total += n(d.balance_due); m.set(d.customer_id, r); }
  return <RTable rows={[...m.values()].sort((a, b) => b.total - a.total)} setCsv={setCsv} empty="Nothing due"
    cols={[{ h: "Customer", v: r => r.name, bold: true }, ...B.map(([k, l]) => ({ h: l, v: (r: Row) => n(r[k]) || null, money: true, total: true, cls: () => k === "current" ? undefined : "text-red-600" })),
      { h: "Total", v: r => r.total, money: true, total: true, bold: true }]} />;
}

function CustomerStatementR({ from, to, customer, setCsv }: P) {
  const docs = useList("v_sales_docs", { select: "id,doc_type,doc_no,doc_date,due_date,total,status,is_void,project_code", eq: { customer_id: customer, doc_type: "invoice" }, enabled: !!customer });
  const pays = useList("v_transactions", { select: "id,txn_no,txn_date,amount,tds_amount,invoice_nos,is_void", eq: { category: "client_receipt", party_id: customer }, enabled: !!customer });
  useEffect(() => { if (!customer) setCsv(null); }, [customer, setCsv]);
  if (!customer) return <Empty title="Choose a customer" hint="Pick the customer above to see their statement of accounts." />;
  if (docs.isLoading || pays.isLoading) return <Loading />;
  const all = statementLines(docs.data ?? [], pays.data ?? []);
  const opening = r2(all.filter(l => l.date < from).reduce((s, l) => s + l.debit - l.credit, 0));
  let bal = opening;
  const rows = [{ date: from, type: "Opening balance", ref: "", details: "", debit: opening, credit: 0, bal: opening },
    ...all.filter(l => l.date >= from && l.date <= to).map(l => { bal = r2(bal + l.debit - l.credit); return { ...l, bal }; })];
  return <RTable rows={rows} setCsv={setCsv}
    cols={[{ h: "Date", v: r => fmtDate(r.date) }, { h: "Transaction", v: r => r.type, bold: true }, { h: "Ref", v: r => r.ref }, { h: "Details", v: r => r.details },
      { h: "Amount", v: r => r.debit || null, money: true }, { h: "Payments", v: r => r.credit || null, money: true }, { h: "Balance", v: r => r.bal, money: true, bold: true }]} />;
}

function ContractorWO({ project, setCsv }: P) {
  const wos = useList("work_orders", { eq: { project_id: project || undefined }, order: [{ col: "wo_date" }] });
  const bills = useList("v_bill_balances", { select: "work_order_id,subtotal,tax_amount,paid,balance,retention,is_void", eq: { bill_type: "contractor" } });
  const projects = useProjects();
  const parties = useList("parties", { select: "id,name", eq: { type: "contractor" } });
  if (wos.isLoading || bills.isLoading) return <Loading />;
  const rows = (wos.data ?? []).filter(w => w.status !== "cancelled").map(w => {
    const b = (bills.data ?? []).filter(x => x.work_order_id === w.id && !x.is_void);
    const billed = b.reduce((s, x) => s + n(x.subtotal) + n(x.tax_amount), 0);
    return { ...w, contractor: (parties.data ?? []).find(p => p.id === w.contractor_id)?.name, project: (projects.data ?? []).find(p => p.id === w.project_id)?.code,
      billed, paid: b.reduce((s, x) => s + n(x.paid), 0), due: b.reduce((s, x) => s + n(x.balance), 0), retention: b.reduce((s, x) => s + n(x.retention), 0), unbilled: Math.max(0, n(w.amount) - billed) };
  });
  return <RTable rows={rows} setCsv={setCsv} empty="No work orders"
    cols={[{ h: "WO", v: r => r.wo_no }, { h: "Contractor", v: r => r.contractor, bold: true }, { h: "Project", v: r => r.project }, { h: "Work", v: r => r.description }, { h: "Status", v: r => r.status },
      { h: "WO value", v: r => r.amount, money: true, total: true }, { h: "Billed", v: r => r.billed, money: true, total: true }, { h: "Yet to bill", v: r => r.unbilled, money: true, total: true },
      { h: "Paid", v: r => r.paid, money: true, total: true }, { h: "Retention held", v: r => r.retention, money: true, total: true }, { h: "Due now", v: r => r.due, money: true, total: true, bold: true }]} />;
}

function WageRegister({ from, to, project, team, setCsv }: P) {
  const emps = useEmployees();
  const teams = useTeams();
  const projects = useProjects();
  // everything up to the end of the period, so the opening balance includes earlier months
  const lines = useList("v_wage_lines", { select: "id,employee_id,project_id,day_value,wage,work_date", lte: { work_date: to } });
  const adj = useList("wage_adjustments", { select: "id,employee_id,kind,amount,project_id,adj_date", lte: { adj_date: to } });
  const tx = useList("v_transactions", { select: "id,employee_id,category,amount,is_void,txn_date", inList: { category: ["wage_payment", "labour_advance"] }, lte: { txn_date: to } });
  const opens = useList("employee_openings", { select: "employee_id,opening_balance,opening_advance,opening_date", order: [{ col: "employee_id" }] });
  const recs = useList("v_advance_setoffs", { select: "id,employee_id,setoff_date,amount", lte: { setoff_date: to }, order: [{ col: "setoff_date" }] });
  const siteName = (id: string) => { const p = (projects.data ?? []).find(p => p.id === id); return p ? (p.name || p.code) : "?"; };
  const rows = useMemo(() => (emps.data ?? []).filter(e => e.wage_type !== "monthly" && (!team || e.team_id === team)).map(e => {
    const L = (lines.data ?? []).filter(x => x.employee_id === e.id), A = (adj.data ?? []).filter(x => x.employee_id === e.id), T = (tx.data ?? []).filter(x => x.employee_id === e.id && !x.is_void);
    const inP = (d: string) => d >= from && d <= to;
    const sgn = (a: Row) => a.kind === "allowance" ? n(a.amount) : -n(a.amount);
    // the worker's own opening balance (money from before the app) counts from its date
    const ob = (opens.data ?? []).find(x => x.employee_id === e.id && x.opening_date <= to);
    const opening = n(ob?.opening_balance) - n(ob?.opening_advance)
      + L.filter(x => x.work_date < from).reduce((s, x) => s + n(x.wage), 0) + A.filter(x => x.adj_date < from).reduce((s, x) => s + sgn(x), 0)
      - T.filter(x => x.txn_date < from).reduce((s, x) => s + n(x.amount), 0);
    const advOut = n(ob?.opening_advance) + T.filter(x => x.category === "labour_advance").reduce((s, x) => s + n(x.amount), 0)
      - (recs.data ?? []).filter(x => x.employee_id === e.id).reduce((s, x) => s + n(x.amount), 0);
    const LP = L.filter(x => inP(x.work_date)), AP = A.filter(x => inP(x.adj_date)), TP = T.filter(x => inP(x.txn_date));
    const LS = project ? LP.filter(x => x.project_id === project) : LP;   // site filter: that site's days & earnings
    const bySite = new Map<string, { d: number; w: number }>();
    for (const x of LP) { const c = bySite.get(x.project_id) ?? { d: 0, w: 0 }; c.d += n(x.day_value); c.w += n(x.wage); bySite.set(x.project_id, c); }
    const sites = [...bySite.entries()].filter(([, c]) => c.d > 0.0001 || Math.abs(c.w) > 0.009).sort((a, b) => b[1].d - a[1].d).map(([pid, c]) => `${siteName(pid)} ${qty(c.d)}d ${inr(c.w)}`).join(" · ");
    const earned = LS.reduce((s, x) => s + n(x.wage), 0), earnedAll = LP.reduce((s, x) => s + n(x.wage), 0);
    const allow = AP.filter(x => x.kind === "allowance").reduce((s, x) => s + n(x.amount), 0), ded = AP.filter(x => x.kind === "deduction").reduce((s, x) => s + n(x.amount), 0);
    const adv = TP.filter(x => x.category === "labour_advance").reduce((s, x) => s + n(x.amount), 0), paid = TP.filter(x => x.category === "wage_payment").reduce((s, x) => s + n(x.amount), 0);
    return { code: e.code, name: e.name, team: (teams.data ?? []).find(x => x.id === e.team_id)?.name ?? "", sites, days: LS.reduce((s, x) => s + n(x.day_value), 0), earned,
      opening, allow, ded, adv, paid, closing: opening + earnedAll + allow - ded - adv - paid, advOut, active: LS.length > 0 || (!project && (AP.length > 0 || TP.length > 0)) };
  }).filter(r => r.active || (!project && (Math.abs(r.closing) > 0.009 || r.advOut > 0.009))), [emps.data, teams.data, lines.data, adj.data, tx.data, opens.data, recs.data, team, project, from, to, projects.data]);
  if (lines.isLoading || emps.isLoading || tx.isLoading || opens.isLoading || recs.isLoading) return <Loading />;
  return (
    <div>
      <RTable rows={rows} setCsv={setCsv} empty="No wages in this period"
        cols={[{ h: "Code", v: r => r.code }, { h: "Worker", v: r => r.name, bold: true }, { h: "Team", v: r => r.team }, { h: "Sites (days · wages)", v: r => r.sites },
          { h: "Opening balance", v: r => r.opening, money: true, total: true, cls: r => r.opening < 0 ? "text-amber-700" : "text-ink-500" },
          { h: project ? "Days (this site)" : "Days", v: r => r.days, num: true, total: true },
          { h: project ? "Earned (this site)" : "Earned", v: r => r.earned, money: true, total: true },
          { h: "Allowances", v: r => r.allow, money: true, total: true }, { h: "Deductions", v: r => r.ded, money: true, total: true },
          { h: "Advances", v: r => r.adv, money: true, total: true }, { h: "Paid", v: r => r.paid, money: true, total: true },
          { h: "Closing balance", v: r => r.closing, money: true, total: true, bold: true, cls: r => r.closing < 0 ? "text-amber-700" : undefined },
          { h: "Advance to recover", v: r => r.advOut, money: true, total: true, cls: r => r.advOut > 0.009 ? "text-amber-700" : "text-ink-300" }]} />
      <div className="px-6 py-3 text-xs text-ink-500">Closing balance = opening balance + earned (all sites) + allowances − deductions − advances − paid. A minus balance means the worker has taken more than earned. Opening balance carries earlier months and the worker's own opening balance, so this period is never mixed with them. "Advance to recover" is the advance not yet set off against wages on the To date — it is already inside the closing balance, shown on its own so it is never lost.{project ? " Days and earnings are for the chosen site; balances are for the whole worker, because a worker is paid as one person." : ""}</div>
    </div>
  );
}

function SalaryRegister({ from, to, team, setCsv }: P) {
  const m0 = from.slice(0, 7) + "-01";
  const slips = useList("salary_slips", { select: "id,employee_id,month,monthly_salary,days_in_month,days_paid,lop_amount,deductions,deduction_note,net,source", gte: { month: m0 }, lte: { month: to }, order: [{ col: "month" }] });
  const pays = useList("v_transactions", { select: "id,employee_id,amount,is_void,txn_date,week_start", eq: { category: "salary_payment" }, order: [{ col: "txn_date" }] });
  const bal = useList("v_labour_balances", { select: "employee_id,balance", eq: { wage_type: "monthly" }, order: [{ col: "employee_id" }] });
  const emps = useEmployees();
  const rows = useMemo(() => (slips.data ?? []).map(sl => {
    const e = (emps.data ?? []).find(x => x.id === sl.employee_id);
    const mk = String(sl.month).slice(0, 7);
    const paid = (pays.data ?? []).filter(t => !t.is_void && t.employee_id === sl.employee_id && String(t.week_start ?? t.txn_date).slice(0, 7) === mk).reduce((t, x) => t + n(x.amount), 0);
    return { ...sl, name: e?.name ?? "", code: e?.code ?? "", team_id: e?.team_id, paid, owed: n((bal.data ?? []).find(b => b.employee_id === sl.employee_id)?.balance) } as Row;
  }).filter(r => !team || r.team_id === team), [slips.data, pays.data, bal.data, emps.data, team]);
  if (slips.isLoading || pays.isLoading || emps.isLoading) return <Loading />;
  return <div><RTable rows={rows} setCsv={setCsv} empty="No salary slips in this period"
    cols={[{ h: "Month", v: r => fmtDate(r.month).replace(/^\d+ /, "") }, { h: "Code", v: r => r.code }, { h: "Staff", v: r => r.name, bold: true },
      { h: "Monthly salary", v: r => n(r.monthly_salary), money: true, total: true }, { h: "Days paid", v: r => `${qty(r.days_paid)} / ${r.days_in_month}` },
      { h: "Loss of pay", v: r => n(r.lop_amount), money: true, total: true },
      { h: "Other deductions", v: r => n(r.deductions) - n(r.lop_amount), money: true, total: true }, { h: "Deduction for", v: r => r.deduction_note ?? "" },
      { h: "Net salary", v: r => n(r.net), money: true, total: true, bold: true }, { h: "Paid for month", v: r => n(r.paid), money: true, total: true },
      { h: "Slip", v: r => r.source === "attendance" ? "Carried from attendance" : "Salary slip" }]} />
    <div className="px-6 py-3 text-xs text-ink-500">Office staff are paid the full monthly salary, less loss of pay (salary ÷ days in the month × days not paid) and other deductions. "Carried from attendance" rows are the pay worked out from attendance before salary slips started. Paid for month = Salary payments made for that month (even if paid early next month). The cost is in the P&L under head office.</div></div>;
}

function AdvancesR({ team, detail, setCsv }: P) {
  const adv = useList("v_advances", { select: "advance_id,advance_source,employee_id,employee_code,employee_name,team_id,project_id,project_name,adv_date,ref,amount,recovered,outstanding", order: [{ col: "adv_date" }] });
  const recs = useList("v_advance_setoffs", { select: "id,advance_id,setoff_date,amount,payment_no,note", order: [{ col: "setoff_date" }] });
  const teams = useTeams();
  const list = (adv.data ?? []).filter(a => !team || a.team_id === team);
  const site = (a: Row) => a.project_name ?? (a.advance_source === "opening" ? "Before the app" : "No site");
  const byWorker = useMemo(() => {
    const m = new Map<string, Row>();
    for (const a of list) {
      const r = m.get(a.employee_id) ?? { code: a.employee_code, name: a.employee_name, team: (teams.data ?? []).find(t => t.id === a.team_id)?.name ?? "", given: 0, rec: 0, out: 0, sites: new Map<string, number>() };
      r.given += n(a.amount); r.rec += n(a.recovered); r.out += n(a.outstanding);
      if (n(a.outstanding) > 0.009) r.sites.set(site(a), (r.sites.get(site(a)) ?? 0) + n(a.outstanding));
      m.set(a.employee_id, r);
    }
    return [...m.values()].map(r => ({ ...r, siteText: [...(r.sites as Map<string, number>).entries()].map(([k, v]) => `${k} ${inr(v)}`).join(" · ") }) as Row)
      .sort((a, b) => b.out - a.out || String(a.name).localeCompare(String(b.name)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adv.data, teams.data, team]);
  if (adv.isLoading || recs.isLoading) return <Loading />;
  const note = <div className="px-6 py-3 text-xs text-ink-500">Given = advances paid in cash (plus any opening advance entered on the worker). Recovered = what was set off against wages when paying (the "Recover from advance" box in Pay wages), or recorded as recovered. Still to recover = given − recovered. Advances are not a cost in the P&L.</div>;
  if (detail) return <div><RTable rows={list} setCsv={setCsv} empty="No advances"
    cols={[{ h: "Date", v: r => fmtDate(r.adv_date) }, { h: "No.", v: r => r.ref }, { h: "Worker", v: r => `${r.employee_name} (${r.employee_code})`, bold: true }, { h: "Site", v: r => site(r) },
      { h: "Given", v: r => n(r.amount), money: true, total: true }, { h: "Recovered", v: r => n(r.recovered), money: true, total: true },
      { h: "Recoveries", v: r => (recs.data ?? []).filter(x => x.advance_id === r.advance_id).map(x => `${fmtDate(x.setoff_date)} ${inr(x.amount)}${x.payment_no ? ` (${x.payment_no})` : ""}`).join(", ") },
      { h: "Still to recover", v: r => n(r.outstanding), money: true, total: true, bold: true, cls: r => n(r.outstanding) > 0.009 ? "text-amber-700" : "text-ink-400" }]} />{note}</div>;
  return <div><RTable rows={byWorker} setCsv={setCsv} empty="No advances"
    cols={[{ h: "Code", v: r => r.code }, { h: "Worker", v: r => r.name, bold: true }, { h: "Team", v: r => r.team },
      { h: "Given", v: r => r.given, money: true, total: true }, { h: "Recovered", v: r => r.rec, money: true, total: true },
      { h: "Still to recover", v: r => r.out, money: true, total: true, bold: true, cls: r => r.out > 0.009 ? "text-amber-700" : "text-ink-400" },
      { h: "Outstanding by site", v: r => r.siteText }]} />{note}</div>;
}

function AttendanceSummary({ from, to, project, team, setCsv }: P) {
  const emps = useEmployees();
  const teams = useTeams();
  const projects = useProjects();
  const att = useList("attendance", { select: "id,employee_id,project_id,day_value,is_leave,work_date", gte: { work_date: from }, lte: { work_date: to }, eq: { project_id: project || undefined } });
  const code = (id: string) => (projects.data ?? []).find(p => p.id === id)?.code ?? "?";
  const rows = useMemo(() => {
    const out: Row[] = [];
    for (const e of emps.data ?? []) {
      if (team && e.team_id !== team) continue;
      const a = (att.data ?? []).filter(x => x.employee_id === e.id);
      if (!a.length) continue;
      // each site entry is counted as what it is: 1 = full day, 0.5 = half day, more than 1 = overtime
      const worked = a.filter(x => !x.is_leave && n(x.day_value) > 0);
      const bySite = new Map<string, number>();
      for (const x of worked) bySite.set(x.project_id, (bySite.get(x.project_id) ?? 0) + n(x.day_value));
      out.push({ code: e.code, name: e.name, team: (teams.data ?? []).find(t => t.id === e.team_id)?.name ?? "",
        sites: [...bySite.entries()].sort((p, q) => q[1] - p[1]).map(([pid, d]) => `${code(pid)} ${qty(d)}`).join(" · "),
        daysWorked: new Set(worked.map(x => x.work_date)).size,
        full: worked.filter(x => n(x.day_value) === 1).length, half: worked.filter(x => n(x.day_value) === 0.5).length, ot: worked.filter(x => n(x.day_value) > 1).length,
        absent: a.filter(x => !x.is_leave && n(x.day_value) === 0).length, leave: a.filter(x => x.is_leave).length, days: worked.reduce((s, x) => s + n(x.day_value), 0) });
    }
    return out;
  }, [emps.data, teams.data, att.data, projects.data, team]);
  if (att.isLoading) return <Loading />;
  return (
    <div>
      <RTable rows={rows} setCsv={setCsv} empty="No attendance in this period"
        cols={[{ h: "Code", v: r => r.code }, { h: "Worker", v: r => r.name, bold: true }, { h: "Team", v: r => r.team }, { h: "Days by site", v: r => r.sites },
          { h: "Days worked", v: r => r.daysWorked, num: true, total: true }, { h: "Full days", v: r => r.full, num: true, total: true }, { h: "Half days", v: r => r.half, num: true, total: true },
          { h: "Overtime days", v: r => r.ot, num: true, total: true }, { h: "Absent", v: r => r.absent, num: true, total: true }, { h: "Leave", v: r => r.leave, num: true, total: true },
          { h: "Man-days", v: r => r.days, num: true, total: true, bold: true }]} />
      <div className="px-6 py-3 text-xs text-ink-500">Each site entry counts as what it is: 1 = full day, ½ = half day, 1.5 or 2 = overtime. A worker at two sites on one day (1 + ½) shows 1 full day + 1 half day, 1 day worked and 1.5 man-days.</div>
    </div>
  );
}

function MaterialsR({ from, to, project, setCsv }: P) {
  const grns = useList("goods_receipts", { select: "id,grn_no,grn_date,project_id,supplier_id,challan_no", gte: { grn_date: from }, lte: { grn_date: to }, eq: { project_id: project || undefined }, order: [{ col: "grn_date" }] });
  const items = useList("grn_items", { inList: { grn_id: (grns.data ?? []).map(g => g.id) }, enabled: !!grns.data?.length });
  const projects = useProjects();
  const parties = useList("parties", { select: "id,name", eq: { type: "supplier" } });
  if (grns.isLoading) return <Loading />;
  const rows = (items.data ?? []).map(i => { const g = (grns.data ?? []).find(x => x.id === i.grn_id)!; return { date: g.grn_date, grn: g.grn_no, project: (projects.data ?? []).find(p => p.id === g.project_id)?.code, supplier: (parties.data ?? []).find(p => p.id === g.supplier_id)?.name, challan: g.challan_no, material: i.material_name, qty: n(i.qty), unit: i.unit }; })
    .sort((a, b) => a.date.localeCompare(b.date));
  return <RTable rows={rows} setCsv={setCsv} empty="No materials received in this period"
    cols={[{ h: "Date", v: r => fmtDate(r.date) }, { h: "GRN", v: r => r.grn }, { h: "Project", v: r => r.project }, { h: "Supplier", v: r => r.supplier }, { h: "Challan", v: r => r.challan },
      { h: "Material", v: r => r.material, bold: true }, { h: "Qty", v: r => r.qty, num: true }, { h: "Unit", v: r => r.unit }]} />;
}
