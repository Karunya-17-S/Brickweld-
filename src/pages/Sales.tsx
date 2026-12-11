import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Plus, Printer, Pencil, Send, CheckCircle2, XCircle, Copy, FileText, Receipt, Ban, Trash2, RotateCcw, ArrowRightLeft, Wallet, Lock, Unlock, ChevronDown } from "lucide-react";
import { useList, useAction, rpc, type Row } from "@/lib/data";
import { useAuth } from "@/lib/auth";
import { inr, n, qty, fmtDate, todayISO, monthStart, addDays, MODE_LABEL } from "@/lib/format";
import { PageHeader, Tabs, Toolbar, MiniField, Select, Input, Drawer, KV, Section, Badge, ReasonDialog, Stat, Loading, Empty, cx } from "@/components/ui";
import { DataTable } from "@/components/DataTable";
import { useForms } from "@/components/FormHost";
import { useCompany } from "@/components/forms/sales";
import { History } from "./Accounts";
import {
  DOC_LABEL, STATUS_LABEL, STATUS_TONE, gstTreatmentLabel, stateLabel, statusText, termsLabel, r2, statementLines, type DocType,
} from "@/lib/sales";
import { openPrint, paymentReceiptHtml, salesDocHtml, statementHtml } from "@/lib/salesPrint";

type Tab = "customers" | "items" | "quotes" | "orders" | "invoices" | "payments";
const TAB_TYPE: Partial<Record<Tab, DocType>> = { quotes: "quote", orders: "sales_order", invoices: "invoice" };
const TYPE_TAB: Record<DocType, Tab> = { quote: "quotes", sales_order: "orders", invoice: "invoices" };
const TITLES: Record<Tab, string> = { customers: "Customers", items: "Items", quotes: "All Quotes", orders: "All Sales Orders", invoices: "All Invoices", payments: "Payments Received" };

export function SStatus({ s, label }: { s?: string | null; label?: string }) {
  if (!s) return null;
  return <Badge tone={STATUS_TONE[s] ?? "gray"}>{label ?? STATUS_LABEL[s] ?? s}</Badge>;
}

export function SalesPage() {
  const [sp, setSp] = useSearchParams();
  const tab = (sp.get("tab") as Tab) || "invoices";
  const { openForm } = useForms();
  const newBtn: Record<Tab, ReactNode> = {
    customers: <button className="btn-primary" onClick={() => openForm("party", { type: "client" })}><Plus className="h-4 w-4" /> New Customer</button>,
    items: <button className="btn-primary" onClick={() => openForm("salesitem")}><Plus className="h-4 w-4" /> New Item</button>,
    quotes: <button className="btn-primary" onClick={() => openForm("salesdoc", { docType: "quote" })}><Plus className="h-4 w-4" /> New Quote</button>,
    orders: <button className="btn-primary" onClick={() => openForm("salesdoc", { docType: "sales_order" })}><Plus className="h-4 w-4" /> New Sales Order</button>,
    invoices: <button className="btn-primary" onClick={() => openForm("salesdoc", { docType: "invoice" })}><Plus className="h-4 w-4" /> New Invoice</button>,
    payments: <button className="btn-primary" onClick={() => openForm("receipt")}><Plus className="h-4 w-4" /> Record Payment</button>,
  };
  return (
    <div>
      <PageHeader title={TITLES[tab]} subtitle="Sales · Quote → Sales order → Invoice → Payment received" actions={newBtn[tab]}>
        <Tabs value={tab} onChange={t => setSp({ tab: t })} tabs={[
          { key: "customers", label: "Customers" }, { key: "items", label: "Items" }, { key: "quotes", label: "Quotes" },
          { key: "orders", label: "Sales Orders" }, { key: "invoices", label: "Invoices" }, { key: "payments", label: "Payments Received" },
        ]} />
      </PageHeader>
      {tab === "customers" && <Customers />}
      {tab === "items" && <Items />}
      {TAB_TYPE[tab] && <Docs key={tab} type={TAB_TYPE[tab]!} />}
      {tab === "payments" && <Payments />}
    </div>
  );
}

// ---------------- Customers ----------------
function Customers() {
  const [sp, setSp] = useSearchParams();
  const [show, setShow] = useState("active");
  const list = useList("v_customer_balances", { order: [{ col: "name" }] });
  const rows = (list.data ?? []).filter(r => show === "all" || (show === "active" ? r.active : show === "due" ? n(r.receivables) > 0.001 : show === "overdue" ? n(r.overdue) > 0.001 : !r.active));
  return (
    <div>
      <Toolbar>
        <MiniField label="View"><Select className="w-48 py-1.5" value={show} onChange={e => setShow(e.target.value)}>
          <option value="active">Active customers</option><option value="due">With receivables</option><option value="overdue">Overdue</option><option value="inactive">Inactive</option><option value="all">All customers</option>
        </Select></MiniField>
      </Toolbar>
      <DataTable rows={rows} loading={list.isLoading} error={list.error} exportName="customers" onRowClick={r => setSp({ tab: "customers", id: r.id })}
        cols={[
          { key: "name", header: "Name", render: r => <span className="link font-medium">{r.name}</span> },
          { key: "contact_person", header: "Contact" },
          { key: "email", header: "Email" },
          { key: "phone", header: "Phone" },
          { key: "gstin", header: "GSTIN" },
          { key: "place_of_supply", header: "State", value: r => stateLabel(r.place_of_supply) },
          { key: "receivables", header: "Receivables (invoices)", money: true, total: true, render: r => <span className={n(r.overdue) > 0 ? "font-semibold text-red-600" : n(r.receivables) > 0 ? "font-semibold" : "text-ink-400"}>{inr(r.receivables)}</span> },
          { key: "overdue", header: "Overdue", money: true, total: true, render: r => n(r.overdue) > 0 ? <span className="font-semibold text-red-600">{inr(r.overdue)}</span> : <span className="text-ink-300">—</span> },
          { key: "unused_credits", header: "Unused credits", money: true, total: true },
          { key: "net", header: "Balance", money: true, total: true, value: r => n(r.receivables) - n(r.unused_credits), render: r => <span className="font-semibold">{inr(n(r.receivables) - n(r.unused_credits))}</span> },
        ]} emptyTitle="No customers yet" emptyHint="Add your clients here. Their GSTIN fills the place of supply, which decides CGST+SGST or IGST on invoices." />
      <CustomerDrawer id={sp.get("id")} onClose={() => setSp({ tab: "customers" })} />
    </div>
  );
}

function CustomerDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const nav = useNavigate();
  const { openForm } = useForms();
  const c = useList("v_customer_balances", { eq: { id }, enabled: !!id }).data?.[0];
  const party = useList("parties", { eq: { id }, enabled: !!id }).data?.[0];
  const docs = useList("v_sales_docs", { select: "id,doc_type,doc_no,doc_date,due_date,total,balance_due,display_status,overdue_days,project_code,reference_no,status,is_void", eq: { customer_id: id }, order: [{ col: "doc_date", asc: false }], enabled: !!id });
  const pays = useList("v_transactions", { select: "id,txn_no,txn_date,amount,tds_amount,unapplied,mode,reference,invoice_nos,is_void", eq: { category: "client_receipt", party_id: id }, order: [{ col: "txn_date", asc: false }], enabled: !!id });
  const company = useCompany().data?.[0];
  const history = useList("audit_log", { eq: { record_id: id }, order: [{ col: "at", asc: false }], limit: 30, enabled: !!id });
  const [tab, setTab] = useState<"overview" | "transactions" | "statement">("overview");
  const [del, setDel] = useState(false);
  const delA = useAction((r: string) => rpc("soft_delete", { p_table: "parties", p_id: id, p_reason: r }), "Customer deleted");
  useEffect(() => { setTab("overview"); }, [id]);
  if (!id) return null;
  const go = (d: Row) => { onClose(); nav(`/sales?tab=${TYPE_TAB[d.doc_type as DocType]}&id=${d.id}`); };
  return (
    <Drawer open onClose={onClose} width="max-w-5xl" title={c?.name ?? "Customer"} subtitle={[c?.contact_person, c?.email, c?.phone].filter(Boolean).join(" · ")}
      actions={<>
        <button className="btn-secondary py-1.5" onClick={() => party && openForm("party", { initial: party, type: "client" })}><Pencil className="h-4 w-4" /> Edit</button>
        <NewMenu customerId={id} />
        <button className="btn-ghost py-1.5 text-red-600" onClick={() => setDel(true)}><Trash2 className="h-4 w-4" /></button>
      </>}>
      <div className="border-b border-slate-200"><Tabs value={tab} onChange={setTab} tabs={[{ key: "overview", label: "Overview" }, { key: "transactions", label: "Transactions" }, { key: "statement", label: "Statement" }]} /></div>
      {!c ? <Loading /> : <div className="space-y-5 p-6">
        {tab === "overview" && <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Outstanding receivables" value={inr(c.receivables)} tone={n(c.overdue) > 0 ? "red" : undefined} sub={n(c.overdue) > 0 ? `Overdue ${inr(c.overdue)}` : `${c.open_invoices} open invoice(s)`} />
            <Stat label="Unused credits" value={inr(c.unused_credits)} tone={n(c.unused_credits) > 0 ? "green" : undefined} sub="Advance / excess payments" />
            <Stat label="Total invoiced" value={inr(c.total_invoiced)} />
            <Stat label="Received" value={inr(n(c.total_received) + n(c.total_tds))} sub={n(c.total_tds) ? `incl. TDS ${inr(c.total_tds)}` : c.last_paid ? `Last ${fmtDate(c.last_paid)}` : undefined} />
          </div>
          <Section title="Details"><div className="p-4"><KV items={[
            ["Customer type", c.customer_kind === "individual" ? "Individual" : "Business"], ["GST treatment", gstTreatmentLabel(c.gst_treatment) || "—"], ["GSTIN", c.gstin || "—"],
            ["Place of supply", stateLabel(c.place_of_supply) || "—"], ["PAN", c.pan || "—"], ["Payment terms", termsLabel(c.payment_terms)],
            ["Billing address", <span key="b" className="whitespace-pre-wrap">{c.address || "—"}</span>], ["Shipping address", <span key="s" className="whitespace-pre-wrap">{c.shipping_address || "—"}</span>],
          ]} /></div></Section>
          <History rows={history.data} />
        </>}
        {tab === "transactions" && <>
          {(["invoice", "quote", "sales_order"] as DocType[]).map(t => {
            const rows = (docs.data ?? []).filter(d => d.doc_type === t);
            return (
              <Section key={t} title={`${DOC_LABEL[t]}s (${rows.length})`} actions={<button className="btn-ghost py-1 text-sm" onClick={() => openForm("salesdoc", { docType: t, customerId: id })}><Plus className="h-4 w-4" /> New</button>}>
                {rows.length === 0 ? <div className="px-4 py-3 text-sm text-ink-500">None yet.</div> : (
                  <table className="w-full text-sm"><tbody>{rows.map(d => (
                    <tr key={d.id} className="cursor-pointer border-t border-slate-100 hover:bg-slate-50" onClick={() => go(d)}>
                      <td className="px-4 py-2">{fmtDate(d.doc_date)}</td><td className="px-4 py-2 font-medium text-brand-600">{d.doc_no}</td><td className="px-4 py-2 text-ink-500">{d.project_code ?? ""}</td>
                      <td className="px-4 py-2"><SStatus s={d.display_status} label={statusText(d)} /></td>
                      <td className="px-4 py-2 text-right tabular-nums">{inr(d.total)}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{t === "invoice" ? <span className={n(d.balance_due) > 0 ? "font-medium" : "text-ink-400"}>{inr(d.balance_due)}</span> : ""}</td>
                    </tr>))}</tbody></table>
                )}
              </Section>
            );
          })}
          <Section title={`Payments received (${(pays.data ?? []).length})`} actions={<button className="btn-ghost py-1 text-sm" onClick={() => openForm("receipt", { customerId: id })}><Plus className="h-4 w-4" /> New</button>}>
            {(pays.data ?? []).length === 0 ? <div className="px-4 py-3 text-sm text-ink-500">None yet.</div> : (
              <table className="w-full text-sm"><tbody>{(pays.data ?? []).map(p => (
                <tr key={p.id} className="cursor-pointer border-t border-slate-100 hover:bg-slate-50" onClick={() => { onClose(); nav(`/sales?tab=payments&id=${p.id}`); }}>
                  <td className="px-4 py-2">{fmtDate(p.txn_date)}</td><td className="px-4 py-2 font-medium text-brand-600">{p.txn_no}</td><td className="px-4 py-2 text-ink-500">{p.invoice_nos ?? "Advance"}</td>
                  <td className="px-4 py-2">{p.is_void && <Badge tone="red">Void</Badge>}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{inr(p.amount)}{n(p.tds_amount) ? <div className="text-xs text-ink-400">+ TDS {inr(p.tds_amount)}</div> : null}</td>
                  <td className="px-4 py-2 text-right text-xs text-emerald-700">{n(p.unapplied) > 0 ? `Credit ${inr(p.unapplied)}` : ""}</td>
                </tr>))}</tbody></table>
            )}
          </Section>
        </>}
        {tab === "statement" && party && <CustomerStatement customer={party} docs={docs.data ?? []} pays={pays.data ?? []} company={company ?? {}} />}
      </div>}
      <ReasonDialog open={del} onClose={() => setDel(false)} title="Delete customer" message="Customers with invoices or payments cannot be deleted — mark them inactive instead (Edit → Active)." busy={delA.isPending}
        onConfirm={r => delA.mutate(r, { onSuccess: () => { setDel(false); onClose(); } })} />
    </Drawer>
  );
}

function CustomerStatement({ customer, docs, pays, company }: { customer: Row; docs: Row[]; pays: Row[]; company: Row }) {
  const [from, setFrom] = useState(() => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-04-01`; });
  const [to, setTo] = useState(todayISO());
  const all = statementLines(docs, pays);
  const opening = r2(all.filter(l => l.date < from).reduce((s, l) => s + l.debit - l.credit, 0));
  const lines = all.filter(l => l.date >= from && l.date <= to);
  let bal = opening;
  return (
    <Section title="Statement of accounts" actions={<button className="btn-secondary py-1.5" onClick={() => openPrint(statementHtml({ company, customer, from, to, opening, lines }))}><Printer className="h-4 w-4" /> Print / PDF</button>}>
      <div className="flex flex-wrap gap-3 border-b border-slate-100 px-4 py-3">
        <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => setFrom(e.target.value)} /></MiniField>
        <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => setTo(e.target.value)} /></MiniField>
      </div>
      <table className="w-full text-sm">
        <thead><tr className="bg-slate-50"><th className="th">Date</th><th className="th">Transaction</th><th className="th">Ref</th><th className="th">Details</th><th className="th text-right">Amount</th><th className="th text-right">Payments</th><th className="th text-right">Balance</th></tr></thead>
        <tbody>
          <tr className="border-t border-slate-100"><td className="px-4 py-2">{fmtDate(from)}</td><td className="px-4 py-2 italic" colSpan={3}>Opening balance</td><td className="px-4 py-2 text-right tabular-nums">{inr(opening)}</td><td /><td className="px-4 py-2 text-right tabular-nums">{inr(opening)}</td></tr>
          {lines.map((l, i) => { bal = r2(bal + l.debit - l.credit); return (
            <tr key={i} className="border-t border-slate-100"><td className="px-4 py-2">{fmtDate(l.date)}</td><td className="px-4 py-2">{l.type}</td><td className="px-4 py-2 font-medium">{l.ref}</td><td className="px-4 py-2 text-ink-500">{l.details}</td>
              <td className="px-4 py-2 text-right tabular-nums">{l.debit ? inr(l.debit) : ""}</td><td className="px-4 py-2 text-right tabular-nums">{l.credit ? inr(l.credit) : ""}</td><td className="px-4 py-2 text-right tabular-nums">{inr(bal)}</td></tr>); })}
        </tbody>
        <tfoot><tr className="border-t-2 border-slate-300 font-semibold"><td colSpan={6} className="px-4 py-2 text-right">Balance due</td><td className="px-4 py-2 text-right tabular-nums">{inr(bal)}</td></tr></tfoot>
      </table>
      <div className="px-4 py-2 text-xs text-ink-500">A negative balance means the customer has paid in advance (credit).</div>
    </Section>
  );
}

function NewMenu({ customerId }: { customerId: string }) {
  const { openForm } = useForms();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); }; document.addEventListener("mousedown", h); return () => document.removeEventListener("mousedown", h); }, []);
  const go = (k: () => void) => { setOpen(false); k(); };
  return (
    <div ref={ref} className="relative">
      <button className="btn-primary py-1.5" onClick={() => setOpen(!open)}><Plus className="h-4 w-4" /> New Transaction <ChevronDown className="h-4 w-4" /></button>
      {open && <div className="absolute right-0 z-50 mt-1 w-48 rounded-md border border-slate-200 bg-white py-1 text-sm shadow-lg">
        <button className="block w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => go(() => openForm("salesdoc", { docType: "invoice", customerId }))}>Invoice</button>
        <button className="block w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => go(() => openForm("receipt", { customerId }))}>Customer payment</button>
        <button className="block w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => go(() => openForm("salesdoc", { docType: "quote", customerId }))}>Quote</button>
        <button className="block w-full px-3 py-2 text-left hover:bg-slate-50" onClick={() => go(() => openForm("salesdoc", { docType: "sales_order", customerId }))}>Sales order</button>
      </div>}
    </div>
  );
}

// ---------------- Items ----------------
function Items() {
  const { openForm } = useForms();
  const list = useList("sales_items", { order: [{ col: "name" }] });
  const [del, setDel] = useState<Row | null>(null);
  const delA = useAction((r: string) => rpc("soft_delete", { p_table: "sales_items", p_id: del!.id, p_reason: r }), "Item deleted");
  return (
    <div>
      <DataTable rows={list.data} loading={list.isLoading} error={list.error} exportName="sales_items" onRowClick={r => openForm("salesitem", { initial: r })}
        cols={[
          { key: "name", header: "Name", render: r => <span className="link font-medium">{r.name}</span> },
          { key: "item_type", header: "Type", render: r => r.item_type === "goods" ? "Goods" : "Service" },
          { key: "hsn", header: "HSN/SAC" }, { key: "unit", header: "Unit" },
          { key: "rate", header: "Rate", money: true },
          { key: "gst_percent", header: "GST", value: r => `${n(r.gst_percent)}%`, align: "right" },
          { key: "description", header: "Description", render: r => <span className="line-clamp-1 text-ink-500">{r.description}</span> },
          { key: "active", header: "", render: r => r.active ? null : <Badge>Inactive</Badge> },
          { key: "x", header: "", csv: false, render: r => <button className="text-ink-400 hover:text-red-600" aria-label={`Delete ${r.name}`} onClick={e => { e.stopPropagation(); setDel(r); }}><Trash2 className="h-4 w-4" /></button> },
        ]} emptyTitle="No items yet" emptyHint="Add the work / services you invoice (e.g. Interior painting per sqft) with SAC/HSN and GST rate, so quotes and invoices fill in by themselves." />
      <ReasonDialog open={!!del} onClose={() => setDel(null)} title="Delete item" message={`Delete ${del?.name}? Old quotes and invoices keep their lines.`} busy={delA.isPending}
        onConfirm={r => delA.mutate(r, { onSuccess: () => setDel(null) })} />
    </div>
  );
}

// ---------------- Quotes / Sales orders / Invoices ----------------
const FILTERS: Record<DocType, [string, string][]> = {
  quote: [["all", "All"], ["draft", "Draft"], ["sent", "Sent"], ["accepted", "Accepted"], ["declined", "Declined"], ["expired", "Expired"], ["invoiced", "Invoiced"]],
  sales_order: [["all", "All"], ["draft", "Draft"], ["confirmed", "Confirmed"], ["closed", "Closed"], ["void", "Void"], ["to_invoice", "To be invoiced"]],
  invoice: [["all", "All"], ["draft", "Draft"], ["unpaid", "Unpaid"], ["overdue", "Overdue"], ["partially_paid", "Partially Paid"], ["paid", "Paid"], ["void", "Void"]],
};

function Docs({ type }: { type: DocType }) {
  const [sp, setSp] = useSearchParams();
  const tab = TYPE_TAB[type];
  const [filter, setFilter] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const list = useList("v_sales_docs", { eq: { doc_type: type }, gte: { doc_date: from }, lte: { doc_date: to }, order: [{ col: "doc_date", asc: false }, { col: "created_at", asc: false }] });
  const rows = (list.data ?? []).filter(r => {
    const s = r.display_status;
    if (filter === "all") return true;
    if (filter === "unpaid") return ["sent", "overdue", "partially_paid"].includes(s);
    if (filter === "to_invoice") return ["draft", "confirmed"].includes(s) && r.invoiced_status !== "invoiced";
    return s === filter;
  });
  const open = (list.data ?? []).find(d => d.id === sp.get("id")) ?? null;
  const inv = type === "invoice";
  const today = todayISO();
  const due = (list.data ?? []).filter(r => n(r.balance_due) > 0.001);
  return (
    <div>
      {inv && <div className="grid grid-cols-2 gap-3 border-b border-slate-200 bg-slate-50/60 px-4 py-3 md:grid-cols-4 md:px-6">
        <Stat label="Total outstanding" value={inr(due.reduce((s, r) => s + n(r.balance_due), 0))} />
        <Stat label="Due today" value={inr(due.filter(r => r.due_date === today).reduce((s, r) => s + n(r.balance_due), 0))} tone="amber" />
        <Stat label="Due within 30 days" value={inr(due.filter(r => r.due_date >= today && r.due_date <= addDays(today, 30)).reduce((s, r) => s + n(r.balance_due), 0))} />
        <Stat label="Overdue" value={inr(due.filter(r => r.display_status === "overdue").reduce((s, r) => s + n(r.balance_due), 0))} tone="red" />
      </div>}
      <Toolbar>
        <MiniField label="Status"><Select className="w-44 py-1.5" value={filter} onChange={e => setFilter(e.target.value)}>{FILTERS[type].map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></MiniField>
        <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => setFrom(e.target.value)} /></MiniField>
        <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => setTo(e.target.value)} /></MiniField>
        {(from || to) && <button className="btn-ghost pb-2 text-sm" onClick={() => { setFrom(""); setTo(""); }}>Clear dates</button>}
        {from === "" && <button className="btn-ghost pb-2 text-sm" onClick={() => setFrom(monthStart())}>This month</button>}
      </Toolbar>
      <DataTable rows={rows} loading={list.isLoading} error={list.error} exportName={tab} onRowClick={r => setSp({ tab, id: r.id })}
        rowClass={r => r.display_status === "void" ? "opacity-60" : undefined}
        cols={[
          { key: "doc_date", header: "Date", render: r => fmtDate(r.doc_date), value: r => r.doc_date },
          { key: "doc_no", header: `${DOC_LABEL[type]}#`, render: r => <span className="link font-medium">{r.doc_no}</span> },
          ...(inv ? [{ key: "reference_no", header: "Order number", value: (r: Row) => r.reference_no ?? r.sales_order_no ?? "" }] : [{ key: "reference_no", header: "Reference#" }]),
          { key: "customer_name", header: "Customer name", render: r => <span className="font-medium">{r.customer_name}</span>, value: r => r.customer_name },
          { key: "project_code", header: "Project" },
          { key: "display_status", header: "Status", value: r => statusText(r), render: r => <span className={cx("text-xs font-semibold uppercase tracking-wide",
            { red: "text-red-600", green: "text-emerald-600", amber: "text-amber-600", blue: "text-brand-600", violet: "text-violet-600", gray: "text-ink-400" }[STATUS_TONE[r.display_status] ?? "gray"])}>{statusText(r)}</span> },
          ...(type === "sales_order" ? [
            { key: "invoiced_status", header: "Invoiced", value: (r: Row) => STATUS_LABEL[r.invoiced_status] ?? "", render: (r: Row) => <SStatus s={r.invoiced_status} /> },
            { key: "payment_status", header: "Payment", value: (r: Row) => STATUS_LABEL[r.payment_status] ?? "", render: (r: Row) => r.payment_status ? <SStatus s={r.payment_status} /> : <span className="text-ink-300">—</span> },
            { key: "expected_date", header: "Expected", render: (r: Row) => fmtDate(r.expected_date) },
          ] : []),
          ...(inv ? [{ key: "due_date", header: "Due date", render: (r: Row) => fmtDate(r.due_date), value: (r: Row) => r.due_date }] : []),
          ...(type === "quote" ? [{ key: "expiry_date", header: "Expiry", render: (r: Row) => fmtDate(r.expiry_date) }] : []),
          { key: "total", header: "Amount", money: true, total: true, value: r => r.is_void ? 0 : n(r.total) },
          ...(inv ? [{ key: "balance_due", header: "Balance due", money: true, total: true }] : []),
        ]} emptyTitle={`No ${DOC_LABEL[type].toLowerCase()}s`} emptyHint={type === "quote" ? "Create a quote, send it, and convert it to a sales order or invoice when the customer accepts." : undefined} />
      <DocDrawer doc={open} onClose={() => setSp({ tab })} />
    </div>
  );
}

/** Live document preview — the same HTML that is printed. */
function Preview({ html }: { html: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [h, setH] = useState(900);
  return <iframe ref={ref} title="Document preview" srcDoc={html} className="w-full rounded-md border border-slate-200 bg-white" style={{ height: h }}
    onLoad={() => { const d = ref.current?.contentDocument; if (d) setH(Math.max(400, d.documentElement.scrollHeight + 10)); }} />;
}

function useDocItems(id?: string) { return useList("sales_doc_items", { eq: { doc_id: id }, order: [{ col: "sort_order" }], enabled: !!id }); }

export function DocDrawer({ doc, onClose }: { doc: Row | null; onClose: () => void }) {
  const nav = useNavigate();
  const { role } = useAuth();
  const { openForm } = useForms();
  const items = useDocItems(doc?.id);
  const company = useCompany().data?.[0];
  const customer = useList("parties", { eq: { id: doc?.customer_id }, enabled: !!doc }).data?.[0];
  const payments = useList("v_invoice_payments", { eq: { invoice_id: doc?.id }, order: [{ col: "txn_date" }], enabled: doc?.doc_type === "invoice" });
  const children = useList("v_sales_docs", { select: "id,doc_type,doc_no,doc_date,total,display_status,overdue_days,balance_due", eq: doc?.doc_type === "quote" ? { quote_id: doc?.id } : { sales_order_id: doc?.id }, enabled: !!doc && doc.doc_type !== "invoice" });
  const credits = useList("v_customer_balances", { select: "id,unused_credits", eq: { id: doc?.customer_id }, enabled: doc?.doc_type === "invoice" }).data?.[0];
  // sales order: how much of each line is still to invoice
  const soIds = doc?.doc_type === "sales_order" ? (items.data ?? []).map(i => i.id) : [];
  const invLines = useList("sales_doc_items", { select: "id,doc_id,qty,source_item_id", inList: { source_item_id: soIds }, enabled: soIds.length > 0 });
  const liveDocs = useList("sales_docs", { select: "id,is_void", inList: { id: [...new Set((invLines.data ?? []).map(l => l.doc_id))] }, enabled: !!invLines.data?.length });
  const history = useList("audit_log", { eq: { record_id: doc?.id }, order: [{ col: "at", asc: false }], enabled: !!doc });
  const [act, setAct] = useState<"void" | "delete" | null>(null);
  const status = useAction((s: string) => rpc("set_sales_status", { p_id: doc!.id, p_status: s }), "Status updated");
  const voidA = useAction((r: string) => rpc("void_record", { p_table: "sales_docs", p_id: doc!.id, p_reason: r }), `${DOC_LABEL[(doc?.doc_type ?? "invoice") as DocType]} voided`);
  const unvoid = useAction(() => rpc("unvoid_record", { p_table: "sales_docs", p_id: doc!.id }), "Restored from void");
  const delA = useAction((r: string) => rpc("soft_delete", { p_table: "sales_docs", p_id: doc!.id, p_reason: r }), "Deleted");
  const rmPay = useAction((id: string) => rpc("remove_invoice_payment", { p_id: id }), "Payment removed from this invoice — the amount is now the customer's credit");
  const pending = useMemo(() => {
    const live = new Set((liveDocs.data ?? []).filter(d => !d.is_void).map(d => d.id));
    const m = new Map<string, number>();
    for (const l of invLines.data ?? []) if (live.has(l.doc_id)) m.set(l.source_item_id, (m.get(l.source_item_id) ?? 0) + n(l.qty));
    return (items.data ?? []).map(i => ({ ...i, invoiced: m.get(i.id) ?? 0, pending: r2(n(i.qty) - (m.get(i.id) ?? 0)) }) as Row);
  }, [items.data, invLines.data, liveDocs.data]);
  if (!doc) return null;
  const t = doc.doc_type as DocType;
  const ds = doc.display_status as string;
  const html = salesDocHtml({ doc: { ...doc, paid: doc.paid }, items: items.data ?? [], company: company ?? {}, customer, preview: true });
  const headerFields = (extra: Row = {}) => ({
    customer_id: doc.customer_id, project_id: doc.project_id ?? "", reference_no: doc.reference_no ?? "", subject: doc.subject ?? "", place_of_supply: doc.place_of_supply,
    billing_address: doc.billing_address ?? "", shipping_address: doc.shipping_address ?? "", customer_gstin: doc.customer_gstin ?? "",
    adjustment: n(doc.adjustment) ? String(n(doc.adjustment)) : "", adjustment_label: doc.adjustment_label, customer_notes: doc.customer_notes ?? "", terms: doc.terms ?? "",
    doc_date: todayISO(), ...extra,
  });
  const copyItems = (list: Row[]) => list.map(i => ({ item_id: i.item_id, name: i.name, description: i.description, hsn: i.hsn, unit: i.unit, qty: i.qty, rate: i.rate, discount_percent: i.discount_percent, gst_percent: i.gst_percent }));
  const convert = (to: DocType) => {
    onClose();
    if (t === "sales_order" && to === "invoice") {
      const left = pending.filter(i => i.pending > 0.0005).map(i => ({ ...copyItems([i])[0], qty: i.pending, source_item_id: i.id, max: i.pending }));
      openForm("salesdoc", { docType: "invoice", prefill: { header: headerFields({ doc_type: "invoice", sales_order_id: doc.id, quote_id: doc.quote_id, reference_no: doc.reference_no || doc.doc_no }), items: left } });
    } else {
      openForm("salesdoc", { docType: to, prefill: { header: headerFields({ doc_type: to, quote_id: doc.id }), items: copyItems(items.data ?? []) } });
    }
  };
  const clone = () => { onClose(); openForm("salesdoc", { docType: t, prefill: { header: headerFields({ doc_type: t, reference_no: "" }), items: copyItems(items.data ?? []) } }); };
  const print = () => { if (!openPrint(salesDocHtml({ doc, items: items.data ?? [], company: company ?? {}, customer }))) alert("Allow pop-ups to print."); };
  const editable = !doc.is_void && !(t === "sales_order" && doc.status === "closed");
  const btn = "btn-secondary py-1.5";
  const leftToInvoice = pending.some(i => i.pending > 0.0005);
  return (
    <Drawer open onClose={onClose} width="max-w-5xl"
      title={<span className="flex items-center gap-2">{doc.doc_no} <SStatus s={ds} label={statusText(doc)} /></span>}
      subtitle={`${doc.customer_name}${doc.project_name ? ` · ${doc.project_name}` : ""} · ${fmtDate(doc.doc_date)}`}
      actions={<></>}>
      <div className="no-print sticky top-0 z-10 flex flex-wrap gap-2 border-b border-slate-200 bg-white px-6 py-2.5">
        {editable && <button className={btn} onClick={() => { onClose(); openForm("salesdoc", { initial: doc }); }}><Pencil className="h-4 w-4" /> Edit</button>}
        {!doc.is_void && doc.status === "draft" && t !== "sales_order" && <button className={btn} onClick={() => status.mutate("sent")}><Send className="h-4 w-4" /> Mark as Sent</button>}
        {!doc.is_void && doc.status === "draft" && t === "sales_order" && <button className={btn} onClick={() => status.mutate("confirmed")}><CheckCircle2 className="h-4 w-4" /> Mark as Confirmed</button>}
        <button className={btn} onClick={print}><Printer className="h-4 w-4" /> PDF / Print</button>
        {t === "invoice" && !doc.is_void && n(doc.total) - n(doc.paid) > 0.001 && <button className="btn-primary py-1.5" onClick={() => { onClose(); openForm("receipt", { customerId: doc.customer_id, invoiceId: doc.id }); }}><Wallet className="h-4 w-4" /> Record Payment</button>}
        {t === "invoice" && !doc.is_void && n(credits?.unused_credits) > 0.001 && n(doc.total) - n(doc.paid) > 0.001 && <button className={btn} onClick={() => { onClose(); openForm("invcredit", { invoice: doc }); }}>Apply credits ({inr(credits?.unused_credits)})</button>}
        {t === "quote" && !["invoiced"].includes(doc.status) && <>
          {doc.status !== "accepted" && <button className={btn} onClick={() => status.mutate("accepted")}><CheckCircle2 className="h-4 w-4" /> Mark as Accepted</button>}
          {doc.status !== "declined" && <button className={btn} onClick={() => status.mutate("declined")}><XCircle className="h-4 w-4" /> Mark as Declined</button>}
          <button className={btn} onClick={() => convert("sales_order")}><ArrowRightLeft className="h-4 w-4" /> Convert to Sales Order</button>
          <button className="btn-primary py-1.5" onClick={() => convert("invoice")}><FileText className="h-4 w-4" /> Convert to Invoice</button>
        </>}
        {t === "sales_order" && !doc.is_void && leftToInvoice && doc.status !== "closed" && <button className="btn-primary py-1.5" onClick={() => convert("invoice")}><FileText className="h-4 w-4" /> Convert to Invoice</button>}
        {t === "sales_order" && !doc.is_void && doc.status === "confirmed" && <button className={btn} onClick={() => status.mutate("closed")}><Lock className="h-4 w-4" /> Close order</button>}
        {t === "sales_order" && !doc.is_void && doc.status === "closed" && leftToInvoice && <button className={btn} onClick={() => status.mutate("confirmed")}><Unlock className="h-4 w-4" /> Re-open</button>}
        <button className={btn} onClick={clone}><Copy className="h-4 w-4" /> Clone</button>
        {t !== "quote" && !doc.is_void && <button className={btn} onClick={() => setAct("void")}><Ban className="h-4 w-4" /> Void</button>}
        {doc.is_void && <button className={btn} onClick={() => unvoid.mutate(undefined)}><RotateCcw className="h-4 w-4" /> Un-void</button>}
        <button className="btn-ghost py-1.5 text-red-600" onClick={() => setAct("delete")}><Trash2 className="h-4 w-4" /> Delete</button>
      </div>
      <div className="space-y-5 bg-slate-50 p-6">
        {doc.is_void && <div className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm">Void — {doc.void_reason}</div>}
        {t === "invoice" && (payments.data ?? []).length > 0 && (
          <Section title={`Payments received (${inr(doc.paid)} of ${inr(doc.total)})`}>
            <table className="w-full text-sm"><tbody>{(payments.data ?? []).map(p => (
              <tr key={p.id} className="border-t border-slate-100">
                <td className="px-4 py-2">{fmtDate(p.txn_date)}</td>
                <td className="px-4 py-2"><button className="link font-medium" onClick={() => { onClose(); nav(`/sales?tab=payments&id=${p.transaction_id}`); }}>{p.txn_no}</button></td>
                <td className="px-4 py-2 text-ink-500">{MODE_LABEL[p.mode]}{p.reference ? ` · ${p.reference}` : ""} · {p.account_name}{n(p.tds_amount) ? " · with TDS" : ""}</td>
                <td className="px-4 py-2 text-right tabular-nums">{inr(p.amount)}</td>
                <td className="px-4 py-2 text-right"><button className="text-xs text-red-600 hover:underline" onClick={() => rmPay.mutate(p.id)}>Remove</button></td>
              </tr>))}</tbody></table>
          </Section>
        )}
        {t === "sales_order" && (
          <Section title="Invoicing progress">
            <table className="w-full text-sm"><thead><tr><th className="th">Item</th><th className="th text-right">Ordered</th><th className="th text-right">Invoiced</th><th className="th text-right">To invoice</th></tr></thead>
              <tbody>{pending.map(i => <tr key={i.id} className="border-t border-slate-100"><td className="px-4 py-2">{i.name}</td><td className="px-4 py-2 text-right">{qty(i.qty)} {i.unit}</td>
                <td className="px-4 py-2 text-right">{qty(i.invoiced)}</td><td className={cx("px-4 py-2 text-right", i.pending > 0 && "font-medium text-amber-700")}>{qty(i.pending)}</td></tr>)}</tbody></table>
          </Section>
        )}
        {t !== "invoice" && (children.data ?? []).length > 0 && (
          <Section title={t === "quote" ? "Made from this quote" : "Invoices"}>
            <table className="w-full text-sm"><tbody>{(children.data ?? []).map(c => (
              <tr key={c.id} className="cursor-pointer border-t border-slate-100 hover:bg-slate-50" onClick={() => { onClose(); nav(`/sales?tab=${TYPE_TAB[c.doc_type as DocType]}&id=${c.id}`); }}>
                <td className="px-4 py-2">{DOC_LABEL[c.doc_type as DocType]}</td><td className="px-4 py-2 font-medium text-brand-600">{c.doc_no}</td><td className="px-4 py-2">{fmtDate(c.doc_date)}</td>
                <td className="px-4 py-2"><SStatus s={c.display_status} label={statusText(c)} /></td><td className="px-4 py-2 text-right tabular-nums">{inr(c.total)}</td></tr>))}</tbody></table>
          </Section>
        )}
        {(doc.quote_no || doc.sales_order_no) && <div className="text-sm text-ink-600">
          {doc.quote_no && <>From quote <button className="link" onClick={() => { onClose(); nav(`/sales?tab=quotes&id=${doc.quote_id}`); }}>{doc.quote_no}</button>. </>}
          {doc.sales_order_no && <>From sales order <button className="link" onClick={() => { onClose(); nav(`/sales?tab=orders&id=${doc.sales_order_id}`); }}>{doc.sales_order_no}</button>.</>}
        </div>}
        {items.isLoading ? <Loading /> : <Preview html={html} />}
        <History rows={history.data} />
      </div>
      <ReasonDialog open={act === "void"} onClose={() => setAct(null)} title={`Void ${doc.doc_no}`} confirmLabel="Void" danger
        message={<>The {DOC_LABEL[t].toLowerCase()} stays on record but counts as zero everywhere (sales, receivables, GST).{role !== "md" && " The MD will be notified."}</>}
        busy={voidA.isPending} onConfirm={r => voidA.mutate(r, { onSuccess: () => setAct(null) })} />
      <ReasonDialog open={act === "delete"} onClose={() => setAct(null)} title={`Delete ${doc.doc_no}`}
        message={<>It is hidden everywhere and can be restored from Audit Log → Deleted.{t === "invoice" ? " For a wrong invoice already sent to the customer, prefer Void." : ""}{role !== "md" && " The MD will be notified."}</>}
        busy={delA.isPending} onConfirm={r => delA.mutate(r, { onSuccess: () => { setAct(null); onClose(); } })} />
    </Drawer>
  );
}

// ---------------- Payments received ----------------
function Payments() {
  const [sp, setSp] = useSearchParams();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const list = useList("v_transactions", { eq: { category: "client_receipt" }, gte: { txn_date: from }, lte: { txn_date: to }, order: [{ col: "txn_date", asc: false }, { col: "created_at", asc: false }] });
  const open = (list.data ?? []).find(t => t.id === sp.get("id")) ?? null;
  return (
    <div>
      <Toolbar>
        <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => setFrom(e.target.value)} /></MiniField>
        <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => setTo(e.target.value)} /></MiniField>
      </Toolbar>
      <DataTable rows={list.data} loading={list.isLoading} error={list.error} exportName="payments_received" onRowClick={r => setSp({ tab: "payments", id: r.id })}
        rowClass={r => r.is_void ? "opacity-60 line-through" : undefined}
        cols={[
          { key: "txn_date", header: "Date", render: r => fmtDate(r.txn_date), value: r => r.txn_date },
          { key: "txn_no", header: "Payment#", render: r => <span className="link font-medium">{r.txn_no}</span> },
          { key: "reference", header: "Reference#" },
          { key: "party_name", header: "Customer name", value: r => r.party_name ?? r.project_name ?? "" },
          { key: "invoice_nos", header: "Invoice#", value: r => r.invoice_nos ?? "" },
          { key: "mode", header: "Mode", value: r => MODE_LABEL[r.mode] },
          { key: "account_name", header: "Deposit to" },
          { key: "amount", header: "Amount", money: true, total: true, value: r => r.is_void ? 0 : n(r.amount) },
          { key: "tds_amount", header: "TDS", money: true, total: true, value: r => r.is_void ? 0 : n(r.tds_amount) },
          { key: "unapplied", header: "Unused amount", money: true, total: true, render: r => n(r.unapplied) > 0 ? <span className="font-medium text-emerald-700">{inr(r.unapplied)}</span> : <span className="text-ink-300">{inr(0)}</span> },
        ]} emptyTitle="No payments received" emptyHint="Record what customers pay. Apply it to their invoices; anything extra stays as their credit." />
      <PaymentDrawer txn={open} onClose={() => setSp({ tab: "payments" })} />
    </div>
  );
}

export function PaymentDrawer({ txn, onClose }: { txn: Row | null; onClose: () => void }) {
  const nav = useNavigate();
  const { role } = useAuth();
  const { openForm } = useForms();
  const allocs = useList("v_invoice_payments", { eq: { transaction_id: txn?.id }, order: [{ col: "invoice_date" }], enabled: !!txn });
  const company = useCompany().data?.[0];
  const customer = useList("parties", { eq: { id: txn?.party_id }, enabled: !!txn?.party_id }).data?.[0];
  const history = useList("audit_log", { eq: { record_id: txn?.id }, order: [{ col: "at", asc: false }], enabled: !!txn });
  const [act, setAct] = useState<"void" | "delete" | null>(null);
  const voidA = useAction((r: string) => rpc("void_record", { p_table: "transactions", p_id: txn!.id, p_reason: r }), "Payment voided");
  const unvoid = useAction(() => rpc("unvoid_record", { p_table: "transactions", p_id: txn!.id }), "Payment restored — apply it to invoices again");
  const delA = useAction((r: string) => rpc("soft_delete", { p_table: "transactions", p_id: txn!.id, p_reason: r }), "Payment deleted");
  const rm = useAction((id: string) => rpc("remove_invoice_payment", { p_id: id }), "Removed from the invoice — kept as credit");
  if (!txn) return null;
  const html = paymentReceiptHtml({ txn, allocs: allocs.data ?? [], company: company ?? {}, customer, preview: true });
  const btn = "btn-secondary py-1.5";
  return (
    <Drawer open onClose={onClose} width="max-w-4xl" title={<span className="flex items-center gap-2">Payment {txn.txn_no} {txn.is_void && <Badge tone="red">Void</Badge>}</span>}
      subtitle={`${txn.party_name ?? txn.project_name ?? ""} · ${fmtDate(txn.txn_date)} · ${inr(txn.amount)}${n(txn.tds_amount) ? ` + TDS ${inr(txn.tds_amount)}` : ""}`} actions={<></>}>
      <div className="no-print sticky top-0 z-10 flex flex-wrap gap-2 border-b border-slate-200 bg-white px-6 py-2.5">
        {!txn.is_void && <button className={btn} onClick={() => { onClose(); openForm("receipt", { initial: txn }); }}><Pencil className="h-4 w-4" /> Edit</button>}
        {!txn.is_void && n(txn.unapplied) > 0.001 && txn.party_id && <button className="btn-primary py-1.5" onClick={() => { onClose(); openForm("invcredit", { txn }); }}>Apply to invoices ({inr(txn.unapplied)})</button>}
        <button className={btn} onClick={() => openPrint(paymentReceiptHtml({ txn, allocs: allocs.data ?? [], company: company ?? {}, customer }))}><Receipt className="h-4 w-4" /> Print receipt</button>
        {!txn.is_void ? <button className={btn} onClick={() => setAct("void")}><Ban className="h-4 w-4" /> Void</button>
          : <button className={btn} onClick={() => unvoid.mutate(undefined)}><RotateCcw className="h-4 w-4" /> Un-void</button>}
        <button className="btn-ghost py-1.5 text-red-600" onClick={() => setAct("delete")}><Trash2 className="h-4 w-4" /> Delete</button>
      </div>
      <div className="space-y-5 bg-slate-50 p-6">
        <Section title={`Applied to invoices (${inr(txn.applied)} of ${inr(n(txn.amount) + n(txn.tds_amount))})`}>
          {(allocs.data ?? []).length === 0 ? <div className="px-4 py-3 text-sm text-ink-500">Not applied to any invoice — the full amount is the customer's credit (advance).</div> : (
            <table className="w-full text-sm"><tbody>{(allocs.data ?? []).map(a => (
              <tr key={a.id} className="border-t border-slate-100">
                <td className="px-4 py-2"><button className="link font-medium" onClick={() => { onClose(); nav(`/sales?tab=invoices&id=${a.invoice_id}`); }}>{a.invoice_no}</button></td>
                <td className="px-4 py-2">{fmtDate(a.invoice_date)}</td><td className="px-4 py-2 text-right tabular-nums text-ink-500">of {inr(a.invoice_total)}</td>
                <td className="px-4 py-2 text-right tabular-nums">{inr(a.amount)}</td>
                <td className="px-4 py-2 text-right">{!txn.is_void && <button className="text-xs text-red-600 hover:underline" onClick={() => rm.mutate(a.id)}>Remove</button>}</td>
              </tr>))}</tbody></table>
          )}
          {n(txn.unapplied) > 0.001 && <div className="border-t border-slate-100 px-4 py-2 text-sm text-emerald-700">Unused (customer credit): <b>{inr(txn.unapplied)}</b></div>}
        </Section>
        <KV items={[["Deposited to", txn.account_name], ["Mode", MODE_LABEL[txn.mode]], ["Reference", txn.reference || "—"], ["Project", txn.project_name || "—"], ["Notes", txn.description || "—"], ["Entered by", txn.created_by_name || "—"]]} />
        {txn.party_id ? <Preview html={html} /> : <Empty title="Old receipt without a customer" hint="Edit it and choose the customer to apply it to invoices." />}
        <History rows={history.data} />
      </div>
      <ReasonDialog open={act === "void"} onClose={() => setAct(null)} title="Void payment" confirmLabel="Void" danger
        message={<>The money leaves the bank / cash balance and is removed from the invoices it paid (they become due again).{role !== "md" && " The MD will be notified."}</>}
        busy={voidA.isPending} onConfirm={r => voidA.mutate(r, { onSuccess: () => setAct(null) })} />
      <ReasonDialog open={act === "delete"} onClose={() => setAct(null)} title="Delete payment"
        message={<>Hidden everywhere; can be restored from Audit Log → Deleted. Prefer <b>Void</b> for a bounced cheque.{role !== "md" && " The MD will be notified."}</>}
        busy={delA.isPending} onConfirm={r => delA.mutate(r, { onSuccess: () => { setAct(null); onClose(); } })} />
    </Drawer>
  );
}
