import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Landmark, Wallet, Plus, ArrowLeftRight, Pencil, Printer, Upload } from "lucide-react";
import { useList, useAction, rpc, insertRow, type Row } from "@/lib/data";
import { useAuth } from "@/lib/auth";
import { inr, n, qty, fmtDate, fmtDateTime, todayISO, monthStart, CATEGORY_LABEL, MODE_LABEL, titleCase } from "@/lib/format";
import { PageHeader, Tabs, Toolbar, MiniField, Select, Input, Drawer, KV, Section, Badge, StatusBadge, Money, ReasonDialog, Modal, Field, MoneyInput, Spinner, Stat, Loading, cx } from "@/components/ui";
import { DataTable, type Col } from "@/components/DataTable";
import { ProjectSelect, AccountSelect, CategorySelect, useAccounts } from "@/components/pickers";
import { useForms } from "@/components/FormHost";
import { quickEditable } from "@/components/forms/money";
import { BillsTable } from "./Projects";
import { groupWageBatches } from "@/lib/batches";
import { balanceBefore, countsInBalance, withRunning } from "@/lib/accountBal";
import { GstLines, GstTypeSelect, type GstType } from "@/components/gst";
import { printBill } from "@/lib/printDoc";
import { ImportDialog } from "@/components/ImportDialog";
import { useCompany } from "@/components/forms/sales";
import { statementHtml, openPrint as openStatement } from "@/lib/salesPrint";
import { partyStatementLines } from "@/lib/sales";

type Tab = "overview" | "transactions" | "payables" | "bills" | "receivables" | "expenses" | "capital" | "cash";

export function AccountsPage() {
  const [sp, setSp] = useSearchParams();
  const tab = (sp.get("tab") as Tab) || "overview";
  const { openForm } = useForms();
  const set = (t: Tab) => setSp({ tab: t });
  const [imp, setImp] = useState(false);
  return (
    <div>
      <ImportDialog kind="expenses" open={imp} onClose={() => setImp(false)} />
      <PageHeader title="Accounts & Cash" actions={<>
        <button className="btn-secondary" onClick={() => openForm("transfer")}><ArrowLeftRight className="h-4 w-4" /> Transfer</button>
        <button className="btn-secondary" onClick={() => openForm("receipt")}>Receive payment</button>
        <button className="btn-secondary" onClick={() => openForm("payment", { partyType: "supplier" })}>Pay supplier / contractor</button>
        <button className="btn-secondary" onClick={() => setImp(true)}><Upload className="h-4 w-4" /> Import expenses</button>
        <button className="btn-primary" onClick={() => openForm("expense")}><Plus className="h-4 w-4" /> Expense</button>
      </>}>
        <Tabs value={tab} onChange={set} tabs={[
          { key: "overview", label: "Bank & cash" }, { key: "transactions", label: "Cash book" }, { key: "payables", label: "Payables" },
          { key: "bills", label: "Bills" }, { key: "receivables", label: "Receivables" }, { key: "expenses", label: "Expenses" },
          { key: "capital", label: "MD capital" }, { key: "cash", label: "Cash count" },
        ]} />
      </PageHeader>
      {tab === "overview" && <Overview />}
      {tab === "transactions" && <CashBook />}
      {tab === "payables" && <Payables />}
      {tab === "bills" && <BillsTab />}
      {tab === "receivables" && <Receivables />}
      {tab === "expenses" && <CashBook fixedCategories={["expense"]} title="expense" />}
      {tab === "capital" && <Capital />}
      {tab === "cash" && <CashCount />}
    </div>
  );
}

function Overview() {
  const accounts = useAccounts();
  const { openForm } = useForms();
  const [, setSp] = useSearchParams();
  const bank = (accounts.data ?? []).filter(a => a.type === "bank").reduce((s, a) => s + n(a.balance), 0);
  const petty = (accounts.data ?? []).filter(a => a.type === "petty_cash").reduce((s, a) => s + n(a.balance), 0);
  return (
    <div className="space-y-5 p-6">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Stat label="All bank accounts" value={inr(bank)} icon={<Landmark className="h-4 w-4" />} sub="Company-wide balance" />
        <Stat label="All petty cash" value={inr(petty)} icon={<Wallet className="h-4 w-4" />} sub="Company-wide balance" />
        <Stat label="Total cash available" value={inr(bank + petty)} tone="blue" sub="Bank + petty cash" />
      </div>
      <Section title="Accounts" actions={<button className="btn-secondary py-1.5" onClick={() => openForm("account")}><Plus className="h-4 w-4" /> Account</button>}>
        <DataTable rows={accounts.data} loading={accounts.isLoading} search={false}
          onRowClick={a => setSp({ tab: "transactions", account: a.id })}
          cols={[
            { key: "name", header: "Account", render: a => <div className="flex items-center gap-2">{a.type === "bank" ? <Landmark className="h-4 w-4 text-ink-400" /> : <Wallet className="h-4 w-4 text-ink-400" />}<div><div className="link font-medium">{a.name}</div><div className="text-xs text-ink-500">{a.type === "bank" ? `Bank${a.bank_name ? " · " + a.bank_name : ""}${a.account_last4 ? " ··" + a.account_last4 : ""}` : "Petty cash"}{!a.active && " · inactive"}</div></div></div> },
            { key: "opening_balance", header: "Opening", money: true, render: a => <span title={`as on ${fmtDate(a.opening_date)}`}>{inr(a.opening_balance)}</span> },
            { key: "total_in", header: "Money in (all dates)", money: true, total: true }, { key: "total_out", header: "Money out (all dates)", money: true, total: true },
            { key: "balance", header: "Balance", money: true, total: true, render: a => <Money value={a.balance} className={cx("font-semibold", n(a.balance) < 0 && "text-red-600")} /> },
            { key: "edit", header: "", csv: false, render: a => <button className="link text-xs" onClick={e => { e.stopPropagation(); openForm("account", { initial: a }); }}>Edit</button> },
          ]} />
      </Section>
      <DateCheck accounts={accounts.data ?? []} />
      <div className="text-xs text-ink-500">Balances here are always company-wide and count every entry from the account's opening date — including entries dated in the future. Project filters on other screens never change these numbers.</div>
    </div>
  );
}

// ---------------- Cash book ----------------
function CashBook({ fixedCategories, title }: { fixedCategories?: string[]; title?: string }) {
  const [sp, setSp] = useSearchParams();
  const { openForm } = useForms();
  const [from, setFrom] = useState(sp.get("from") ?? monthStart());
  const [to, setTo] = useState(sp.get("to") ?? todayISO());
  const [account, setAccount] = useState(sp.get("account") ?? "");
  const [category, setCategory] = useState("");
  const [project, setProject] = useState("");
  const [expCat, setExpCat] = useState("");
  const [showVoid, setShowVoid] = useState(false);
  const [open, setOpen] = useState<Row | null>(null);
  const list = useList("v_transactions", {
    gte: { txn_date: from }, lte: { txn_date: to },
    eq: { account_id: account || undefined, category: category || undefined, project_id: project || undefined, expense_category_id: expCat || undefined },
    inList: fixedCategories ? { category: fixedCategories } : {},
    order: [{ col: "txn_date" }, { col: "created_at" }],
  });
  const accounts = useAccounts();
  const acc = (accounts.data ?? []).find(a => a.id === account);
  // running balance only for one whole account (no type / project / category filter): then the list reads like a
  // bank statement — oldest first, Opening balance at the top, Closing balance at the bottom (same rule as Bank & cash).
  const running = !!account && !category && !project && !expCat && !fixedCategories;
  const prior = useList("v_transactions", { select: "id,amount,direction,is_void,txn_date", eq: { account_id: account }, lt: { txn_date: from }, enabled: running });
  const openBal = running && acc ? balanceBefore(acc, prior.data ?? [], from) : 0;
  const rows = useMemo(() => {
    // a team wage payment (batch) is one line — one bank / petty cash entry
    const list2 = groupWageBatches((list.data ?? []).filter(r => showVoid || !r.is_void));
    // entries dated before the opening date are already inside the opening balance: not listed, so the totals tie
    if (running && acc) return withRunning(acc, openBal, list2.filter(r => countsInBalance(acc, r.txn_date))) as Row[];
    return [...list2].reverse();   // all accounts / filtered: newest first, no balance column
  }, [list.data, showVoid, running, acc, openBal]);
  const closeBal = useMemo(() => { const last = [...rows].reverse().find(r => r.running != null); return last ? n(last.running) : openBal; }, [rows, openBal]);
  useEffect(() => {
    const id = sp.get("id");
    if (id && list.data) { const r = rows.find(x => x.id === id || (x.lines as Row[] | undefined)?.some(l => l.id === id)); if (r) setOpen(r); }
  }, [sp, list.data, rows]);
  const period = `${fmtDate(from)} to ${fmtDate(to)}`;
  const preOpening = running && acc ? groupWageBatches((list.data ?? []).filter(r => !r.is_void && !countsInBalance(acc, r.txn_date))).length : 0;
  const cols: Col[] = [
    { key: "txn_date", header: "Date", render: r => fmtDate(r.txn_date) },
    { key: "txn_no", header: "No.", render: r => <span className="link">{r.txn_no}</span> },
    { key: "category", header: "Type", value: r => CATEGORY_LABEL[r.category], render: r => <span>{CATEGORY_LABEL[r.category]}{r.is_void && <Badge>Void</Badge>}{n(r.unapplied) > 0 && <Badge tone="amber">Advance {inr(r.unapplied)}</Badge>}</span> },
    { key: "who", header: "Party / detail", value: r => r.party_name ?? r.employee_name ?? r.expense_category ?? r.description,
      render: r => <div><div>{r.party_name ?? r.employee_name ?? r.expense_category ?? r.description ?? "—"}</div>{(r.description && (r.party_name || r.employee_name || r.expense_category)) && <div className="text-xs text-ink-500">{r.description}</div>}</div> },
    { key: "project_code", header: "Project" },
    { key: "account_name", header: "Account" },
    { key: "mode", header: "Mode", value: r => MODE_LABEL[r.mode] },
    { key: "in", header: "In", money: true, total: true, value: r => r.direction === "in" && !r.is_void ? n(r.amount) : null, render: r => r.direction === "in" ? <span className="text-emerald-700">{inr(r.amount)}</span> : "" },
    { key: "out", header: "Out", money: true, total: true, value: r => r.direction === "out" && !r.is_void ? n(r.amount) : null, render: r => r.direction === "out" ? inr(r.amount) : "" },
    ...(running ? [{ key: "running", header: "Balance", money: true, value: r => r.running == null ? "" : n(r.running),
      render: r => r.running == null ? <span className="text-xs text-ink-400" title="Dated before the account's opening date — already inside the opening balance">before opening</span> : inr(r.running) } as Col] : []),
  ];
  return (
    <div>
      <Toolbar>
        <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => setFrom(e.target.value)} /></MiniField>
        <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => setTo(e.target.value)} /></MiniField>
        <MiniField label="Account"><AccountSelect className="w-64 py-1.5" value={account} onChange={v => { setAccount(v); setSp(p => { const x = new URLSearchParams(p); if (v) x.set("account", v); else x.delete("account"); return x; }); }} placeholder="All accounts" showBalance={false} /></MiniField>
        {!fixedCategories && <MiniField label="Type"><Select className="w-48 py-1.5" value={category} onChange={e => setCategory(e.target.value)}><option value="">All types</option>{Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></MiniField>}
        <MiniField label="Project"><ProjectSelect className="w-56 py-1.5" value={project} onChange={setProject} placeholder="All projects" /></MiniField>
        {(fixedCategories?.includes("expense") || category === "expense") && <MiniField label="Expense category"><CategorySelect className="w-60" value={expCat} onChange={setExpCat} emptyLabel="All categories" /></MiniField>}
        <label className="flex items-center gap-1.5 pb-2 text-sm text-ink-600"><input type="checkbox" checked={showVoid} onChange={e => setShowVoid(e.target.checked)} /> Show void</label>
      </Toolbar>
      {project && <div className="border-b border-amber-100 bg-amber-50 px-6 py-1.5 text-xs text-amber-800">Showing only entries tagged to the selected project. Account balances (Bank & cash tab) are always company-wide.</div>}
      {preOpening > 0 && <div className="border-b border-amber-100 bg-amber-50 px-6 py-1.5 text-xs text-amber-800" data-testid="pre-opening-note">{preOpening} entr{preOpening > 1 ? "ies" : "y"} dated before {fmtDate(acc?.opening_date)} (the {acc?.name} opening balance date) {preOpening > 1 ? "are" : "is"} not listed — already inside the opening balance. To count {preOpening > 1 ? "them" : "it"}, set an earlier opening date in Masters → Accounts.</div>}
      <DataTable rows={rows} cols={cols} loading={list.isLoading || (running && prior.isLoading)} onRowClick={setOpen} exportName={title ?? "cash_book"} rowClass={r => r.is_void ? "opacity-50" : undefined}
        printTitle={fixedCategories ? "Expenses" : "Cash book"} printSubtitle={[running && acc ? acc.name : account ? acc?.name : "All accounts", period].filter(Boolean).join(" · ")}
        leadRow={running ? { txn_date: fmtDate(from), who: "Opening balance", running: openBal } : undefined}
        tailRow={running ? { txn_date: fmtDate(to), who: "Closing balance", running: closeBal } : undefined}
        toolbar={fixedCategories && <button className="btn-primary py-1.5" onClick={() => openForm("expense")}><Plus className="h-4 w-4" /> Expense</button>}
        emptyTitle="No entries in this period" />
      <TxnDrawer txn={open} onClose={() => { setOpen(null); if (sp.get("id")) setSp(p => { const x = new URLSearchParams(p); x.delete("id"); return x; }); }} />
    </div>
  );
}

/** Opens the right window: a team wage batch (one entry, split by worker) or a single entry. */
export function TxnDrawer({ txn, onClose }: { txn: Row | null; onClose: () => void }) {
  return txn?.is_batch ? <BatchDrawer batch={txn} onClose={onClose} /> : <SingleTxnDrawer txn={txn} onClose={onClose} />;
}

function BatchDrawer({ batch, onClose }: { batch: Row; onClose: () => void }) {
  const { role } = useAuth();
  const [act, setAct] = useState<"void" | "delete" | "close" | null>(null);
  const run = useAction((a: { action: string; reason?: string }) => rpc("batch_action", { p_batch: batch.batch_id, p_action: a.action, p_reason: a.reason ?? null }), "Payment updated");
  const lines = (batch.lines as Row[]) ?? [];
  const live = lines.filter(l => !l.is_void);
  const done = () => { setAct(null); onClose(); };
  return (
    <Drawer open onClose={onClose} title={<span>{batch.employee_name} {batch.is_void && <Badge tone="red">Void</Badge>}</span>}
      subtitle={`${fmtDate(batch.txn_date)} · ${batch.account_name} · ${batch.txn_no}`}
      actions={<>
        {batch.void_count > 0 && <button className="btn-secondary py-1.5" onClick={() => run.mutate({ action: "unvoid" }, { onSuccess: onClose })}>Un-void</button>}
        {live.length > 0 && <button className="btn-secondary py-1.5" onClick={() => setAct("void")}>Void payment</button>}
        <button className="btn-ghost py-1.5 text-red-600" onClick={() => setAct("delete")}>Delete</button>
      </>}>
      <div className="space-y-5 p-6">
        <div className="text-3xl font-semibold tabular-nums">−{inr(batch.amount)}</div>
        <div className="rounded-md bg-slate-50 px-3 py-2 text-sm text-ink-600">One {batch.account_type === "bank" ? "bank" : "petty cash"} entry for {lines.length} workers. Each worker's share counts in their own wage balance.</div>
        <KV items={[["Paid from", batch.account_name], ["Mode", MODE_LABEL[batch.mode]], ["Reference", batch.reference], ["Team", batch.team_name],
          ["For week", batch.week_start ? fmtDate(batch.week_start) : null], ["Entered by", batch.created_by_name]].filter(([, v]) => v) as [string, React.ReactNode][]} />
        <Section title={`Split by worker (${lines.length})`}>
          <table className="w-full text-sm">
            <tbody>{lines.map(l => (
              <tr key={l.id} className={cx("border-t border-slate-100", l.is_void && "text-ink-400 line-through")}>
                <td className="px-4 py-2"><div className="font-medium">{l.employee_name}</div><div className="text-xs text-ink-500">{l.employee_code}</div></td>
                <td className="px-4 py-2 text-ink-500">{l.txn_no}</td>
                <td className="px-4 py-2 text-right tabular-nums">{inr(l.amount)}</td>
              </tr>))}
            </tbody>
            <tfoot><tr className="border-t border-slate-200 font-semibold"><td className="px-4 py-2" colSpan={2}>Total</td><td className="px-4 py-2 text-right tabular-nums">{inr(batch.amount)}</td></tr></tfoot>
          </table>
        </Section>
      </div>
      <ReasonDialog open={act === "void"} onClose={() => setAct(null)} title="Void this payment" confirmLabel="Void" danger
        message={<>All {live.length} workers' shares are voided together; their wage balances go back up.{role !== "md" && " The MD will be notified."}</>}
        busy={run.isPending} onConfirm={r => run.mutate({ action: "void", reason: r }, { onSuccess: done })} />
      <ReasonDialog open={act === "delete"} onClose={() => setAct(null)} title="Delete this payment"
        message={<>The whole payment ({lines.length} workers) is hidden everywhere and can be restored from Audit Log → Deleted.{role !== "md" && " The MD will be notified."} Prefer <b>Void</b> for a wrong payment.</>}
        busy={run.isPending} onConfirm={r => run.mutate({ action: "delete", reason: r }, { onSuccess: done })} />
    </Drawer>
  );
}

function SingleTxnDrawer({ txn, onClose }: { txn: Row | null; onClose: () => void }) {
  const { role } = useAuth();
  const nav = useNavigate();
  const { openForm } = useForms();
  const [act, setAct] = useState<"void" | "delete" | null>(null);
  const allocs = useList("payment_allocations", { eq: { transaction_id: txn?.id }, enabled: !!txn });
  const expItems = useList("expense_items", { eq: { transaction_id: txn?.id }, order: [{ col: "sort_order" }], enabled: txn?.category === "expense" });
  const expBill = useList("expense_bills", { eq: { transaction_id: txn?.id }, order: [{ col: "transaction_id" }], enabled: txn?.category === "expense" }).data?.[0];
  const bills = useList("v_bill_balances", { select: "id,bill_no,project_code,total", inList: { id: (allocs.data ?? []).map(a => a.bill_id) }, enabled: !!allocs.data?.length });
  const history = useList("audit_log", { eq: { record_id: txn?.id }, order: [{ col: "at", asc: false }], enabled: !!txn });
  const voidA = useAction((r: string) => rpc("void_record", { p_table: "transactions", p_id: txn!.id, p_reason: r }), "Entry voided");
  const unvoid = useAction(() => rpc("unvoid_record", { p_table: "transactions", p_id: txn!.id }), "Entry restored from void");
  const delA = useAction((r: string) => rpc("soft_delete", { p_table: "transactions", p_id: txn!.id, p_reason: r }), "Entry deleted");
  const rmAlloc = useAction((id: string) => rpc("remove_allocation", { p_alloc: id }), "Allocation removed — amount is now an advance");
  if (!txn) return null;
  const editKind = txn.category === "expense" ? "expense" : txn.category === "client_receipt" ? "receipt" : ["md_investment", "md_drawing", "other_income"].includes(txn.category) ? "capital" : null;
  return (
    <Drawer open={!!txn} onClose={onClose} title={<span>{txn.txn_no} · {CATEGORY_LABEL[txn.category]} {txn.is_void && <Badge tone="red">Void</Badge>}</span>}
      subtitle={`${fmtDate(txn.txn_date)} · ${txn.account_name}`}
      actions={!txn.is_void ? <>
        {editKind && quickEditable(txn) && <button className="btn-secondary py-1.5" onClick={() => { onClose(); openForm(editKind, { initial: txn }); }}><Pencil className="h-4 w-4" /> Edit</button>}
        {n(txn.unapplied) > 0 && txn.category !== "client_receipt" && <button className="btn-secondary py-1.5" onClick={() => { onClose(); openForm("applycredit", { txn }); }}>Apply to bills</button>}
        {n(txn.unapplied) > 0 && txn.category === "client_receipt" && txn.party_id && <button className="btn-secondary py-1.5" onClick={() => { onClose(); openForm("invcredit", { txn }); }}>Apply to invoices</button>}
        {txn.category === "client_receipt" && <button className="btn-secondary py-1.5" onClick={() => { onClose(); nav(`/sales?tab=payments&id=${txn.id}`); }}>Open in Sales</button>}
        <button className="btn-secondary py-1.5" onClick={() => setAct("void")}>Void</button>
        <button className="btn-ghost py-1.5 text-red-600" onClick={() => setAct("delete")}>Delete</button>
      </> : <button className="btn-secondary py-1.5" onClick={() => unvoid.mutate(undefined, { onSuccess: onClose })}>Un-void</button>}>
      <div className="space-y-5 p-6">
        <div className={cx("text-3xl font-semibold tabular-nums", txn.direction === "in" ? "text-emerald-700" : "text-ink-900")}>{txn.direction === "in" ? "+" : "−"}{inr(txn.amount)}</div>
        <KV items={[
          ["Party", txn.party_name], ["Worker", txn.employee_name], ["Team", txn.team_name], ["Project", txn.project_name], ["Category", txn.expense_category],
          ["Mode", MODE_LABEL[txn.mode]], ["Reference", txn.reference], ["For week", txn.week_start ? fmtDate(txn.week_start) : null], ["Entered by", txn.created_by_name],
          ["Notes", txn.description], ["Void reason", txn.void_reason],
        ].filter(([, v]) => v) as [string, React.ReactNode][]} />
        {txn.category === "expense" && (expItems.data ?? []).length > 0 && (
          <Section title={`Items on this bill (${(expItems.data ?? []).length})${expBill?.vendor_name ? " · " + expBill.vendor_name : ""}${expBill?.vendor_gstin ? " · GSTIN " + expBill.vendor_gstin : ""}`}>
            <table className="w-full text-sm">
              <thead><tr><th className="th">Item</th><th className="th text-right">Qty</th><th className="th text-right">Rate</th><th className="th text-right">GST</th><th className="th text-right">Amount</th></tr></thead>
              <tbody>{(expItems.data ?? []).map(i => (
                <tr key={i.id} className="border-t border-slate-100"><td className="px-4 py-2">{i.description}{i.hsn && <span className="ml-1 text-xs text-ink-400">HSN {i.hsn}</span>}</td>
                  <td className="px-4 py-2 text-right">{qty(i.qty)} {i.unit}</td><td className="px-4 py-2 text-right tabular-nums">{inr(i.rate)}</td>
                  <td className="px-4 py-2 text-right">{n(i.gst_percent)}%</td><td className="px-4 py-2 text-right tabular-nums">{inr(n(i.amount) + n(i.tax))}</td></tr>))}
              </tbody>
            </table>
          </Section>
        )}
        {txn.category === "client_receipt" && (
          <Section title={`Invoices paid (${inr(txn.applied)} of ${inr(n(txn.amount) + n(txn.tds_amount))}${n(txn.tds_amount) ? " incl. TDS " + inr(txn.tds_amount) : ""})`}>
            <div className="px-4 py-3 text-sm">{txn.invoice_nos ? txn.invoice_nos : <span className="text-ink-500">Not applied to any invoice — kept as the customer's credit (advance).</span>}
              {n(txn.unapplied) > 0 && txn.invoice_nos && <span className="ml-2 text-emerald-700">· unused {inr(txn.unapplied)}</span>}</div>
          </Section>
        )}
        {["supplier_payment", "contractor_payment"].includes(txn.category) && (
          <Section title={`Applied to bills (${inr(txn.applied)} of ${inr(txn.amount)})`}>
            {(allocs.data ?? []).length === 0 ? <div className="px-4 py-3 text-sm text-ink-500">Not applied to any bill — saved as an advance.</div> : (
              <table className="w-full text-sm"><tbody>{(allocs.data ?? []).map(a => { const b = (bills.data ?? []).find(x => x.id === a.bill_id); return (
                <tr key={a.id} className="border-t border-slate-100"><td className="px-4 py-2 font-medium">{b?.bill_no}</td><td className="px-4 py-2 text-ink-500">{b?.project_code}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{inr(a.amount)}</td>
                  <td className="px-4 py-2 text-right">{!txn.is_void && <button className="text-xs text-red-600 hover:underline" onClick={() => rmAlloc.mutate(a.id)}>Remove</button>}</td></tr>); })}</tbody></table>
            )}
          </Section>
        )}
        <History rows={history.data} />
      </div>
      <ReasonDialog open={act === "void"} onClose={() => setAct(null)} title="Void entry" confirmLabel="Void" danger
        message={<>Voiding keeps the record but removes it from all balances{n(txn.applied) > 0 ? " and un-applies it from bills" : ""}.{role !== "md" && " The MD will be notified."}</>}
        busy={voidA.isPending} onConfirm={r => voidA.mutate(r, { onSuccess: () => { setAct(null); onClose(); } })} />
      <ReasonDialog open={act === "delete"} onClose={() => setAct(null)} title="Delete entry"
        message={<>The entry is hidden everywhere and can be restored from Audit Log → Deleted.{role !== "md" && " The MD will be notified."} Prefer <b>Void</b> for wrong payments.</>}
        busy={delA.isPending} onConfirm={r => delA.mutate(r, { onSuccess: () => { setAct(null); onClose(); } })} />
    </Drawer>
  );
}

export function History({ rows }: { rows?: Row[] }) {
  if (!rows?.length) return null;
  return (
    <Section title="History">
      <div className="divide-y divide-slate-100">
        {rows.map(h => (
          <div key={h.id} className="px-4 py-2 text-sm">
            <div><b className="capitalize">{h.action}</b> by {h.actor_name ?? "system"} <span className="text-xs text-ink-400">({titleCase(h.actor_role)}) · {fmtDateTime(h.at)}</span></div>
            {h.reason && <div className="text-xs text-ink-600">Reason: {h.reason}</div>}
            {h.changes && <div className="mt-0.5 text-xs text-ink-500">{Object.entries(h.changes as Record<string, [unknown, unknown]>).map(([k, [a, b]]) => `${k.replace(/_/g, " ")}: ${a ?? "—"} → ${b ?? "—"}`).join(" · ")}</div>}
          </div>
        ))}
      </div>
    </Section>
  );
}

// ---------------- Payables (Zoho vendor list) ----------------
function Payables() {
  const [sp, setSp] = useSearchParams();
  const [type, setType] = useState<"" | "supplier" | "contractor">("");
  const [onlyDue, setOnlyDue] = useState(true);
  const list = useList("v_party_balances", { eq: type ? { type } : {}, order: [{ col: "name" }] });
  const rows = (list.data ?? []).filter(r => !onlyDue || n(r.payables) > 0 || n(r.unused_credits) > 0);
  const partyId = sp.get("party");
  return (
    <div>
      <Toolbar>
        <MiniField label="Show"><Select className="w-44 py-1.5" value={type} onChange={e => setType(e.target.value as "")}><option value="">Suppliers & contractors</option><option value="supplier">Suppliers</option><option value="contractor">Contractors</option></Select></MiniField>
        <label className="flex items-center gap-1.5 pb-2 text-sm text-ink-600"><input type="checkbox" checked={onlyDue} onChange={e => setOnlyDue(e.target.checked)} /> Only with pending or advance</label>
      </Toolbar>
      <PartyTable rows={rows} loading={list.isLoading} onOpen={r => setSp({ tab: "payables", party: r.id })} />
      <PartyDrawer partyId={partyId} onClose={() => setSp({ tab: "payables" })} />
    </div>
  );
}

export function PartyTable({ rows, loading, onOpen, title }: { rows: Row[]; loading?: boolean; onOpen: (r: Row) => void; title?: string }) {
  return (
    <DataTable rows={rows} loading={loading} onRowClick={onOpen} exportName={title ? title.toLowerCase().replace(/ /g, "_") : "payables"} printTitle={title ?? "Payables"} defaultSort={{ key: "payables", desc: true }}
      cols={[
        { key: "name", header: "Name", render: r => <span className="link font-medium">{r.name}</span> },
        { key: "type", header: "Type", render: r => <span className="capitalize">{r.type}</span> },
        { key: "phone", header: "Phone" },
        { key: "total_billed", header: "Total billed", money: true, total: true },
        { key: "total_paid", header: "Total paid", money: true, total: true },
        { key: "payables", header: "Payables", money: true, total: true, render: r => <Money value={r.payables} className={n(r.payables) > 0 ? "font-semibold" : "text-ink-400"} /> },
        { key: "overdue", header: "Overdue", money: true, total: true, render: r => n(r.overdue) > 0 ? <span className="text-red-600">{inr(r.overdue)}</span> : <span className="text-ink-300">—</span> },
        { key: "unused_credits", header: "Unused credits", money: true, total: true },
        { key: "last_paid", header: "Last paid", render: r => fmtDate(r.last_paid) },
      ]} emptyTitle="Nothing pending" emptyHint="Suppliers and contractors with unpaid bills or advances appear here." />
  );
}

export function PartyDrawer({ partyId, onClose }: { partyId: string | null; onClose: () => void }) {
  const { openForm } = useForms();
  const p = useList("v_party_balances", { eq: { id: partyId }, enabled: !!partyId }).data?.[0];
  const bills = useList("v_bill_balances", { eq: { party_id: partyId }, order: [{ col: "bill_date", asc: false }], enabled: !!partyId });
  const pays = useList("v_transactions", { eq: { party_id: partyId }, order: [{ col: "txn_date", asc: false }], enabled: !!partyId });
  const [txn, setTxn] = useState<Row | null>(null);
  if (!partyId || !p) return null;
  const payRows = (pays.data ?? []).filter(x => ["supplier_payment", "contractor_payment"].includes(x.category));
  return (
    <Drawer open onClose={onClose} width="max-w-5xl" title={p.name} subtitle={<span className="capitalize">{p.type}{p.phone ? ` · ${p.phone}` : ""}{p.gstin ? ` · GSTIN ${p.gstin}` : ""}</span>}
      actions={<button className="btn-primary py-1.5" onClick={() => openForm("payment", { partyType: p.type, partyId: p.id })}>Record payment</button>}>
      <div className="space-y-5 p-6">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="Payables" value={inr(p.payables)} tone={n(p.payables) > 0 ? "red" : undefined} />
          <Stat label="Overdue" value={inr(p.overdue)} tone={n(p.overdue) > 0 ? "red" : undefined} />
          <Stat label="Unused credits (advance)" value={inr(p.unused_credits)} tone={n(p.unused_credits) > 0 ? "amber" : undefined} />
          <Stat label="Retention held" value={inr(p.retention_held)} />
        </div>
        <Section title="Bills"><BillsTable rows={bills.data} loading={bills.isLoading} title={`Bills — ${p.name}`} /></Section>
        <Section title="Payments">
          <DataTable rows={payRows} search={false} onRowClick={setTxn} rowClass={r => r.is_void ? "opacity-50" : undefined}
            exportName={`payments_${String(p.name).replace(/\W+/g, "_").toLowerCase()}`} printTitle={`Payments — ${p.name}`} printSubtitle={`As on ${fmtDate(todayISO())} · void payments are not counted`}
            cols={[
              { key: "txn_date", header: "Date", render: r => fmtDate(r.txn_date) }, { key: "txn_no", header: "No.", render: r => <span className="link">{r.txn_no}</span> },
              { key: "account_name", header: "From" }, { key: "reference", header: "Ref" },
              { key: "amount", header: "Amount", money: true, total: true, value: r => r.is_void ? null : n(r.amount), render: r => <span>{inr(r.amount)}{r.is_void && <Badge>Void</Badge>}</span> },
              { key: "applied", header: "Applied", money: true, total: true, value: r => r.is_void ? null : n(r.applied) },
              { key: "unapplied", header: "Advance left", money: true, total: true, value: r => r.is_void || !(n(r.unapplied) > 0) ? null : n(r.unapplied), render: r => n(r.unapplied) > 0 && !r.is_void ? <Badge tone="amber">{inr(r.unapplied)}</Badge> : "—" },
              { key: "void_note", header: "Status", hideOnScreen: true, value: r => r.is_void ? "Void (not counted)" : "" },
            ]} emptyTitle="No payments yet" />
        </Section>
        <PartyStatementSection party={p} bills={bills.data ?? []} pays={payRows} />
      </div>
      <TxnDrawer txn={txn} onClose={() => setTxn(null)} />
    </Drawer>
  );
}

/** Supplier / contractor statement of accounts: opening, bills (+), payments made (−), running balance, payable or advance. */
function PartyStatementSection({ party, bills, pays }: { party: Row; bills: Row[]; pays: Row[] }) {
  const company = useCompany().data?.[0];
  const pRow = useList("parties", { select: "id,name,address,gstin,type", eq: { id: party.id } }).data?.[0];
  const [from, setFrom] = useState(() => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-04-01`; });
  const [to, setTo] = useState(todayISO());
  const all = partyStatementLines(bills, pays).filter(l => l.date <= to);
  const opening = Math.round(all.filter(l => l.date < from).reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100;
  const lines = all.filter(l => l.date >= from);
  let bal = opening;
  const shown: Row[] = lines.map(l => { bal = Math.round((bal + l.debit - l.credit) * 100) / 100; return { ...l, bal } as Row; });
  const print = () => openStatement(statementHtml({ company: company ?? {}, customer: { ...(pRow ?? {}), name: party.name }, from, to, opening, lines,
    kind: party.type === "contractor" ? "contractor" : "supplier", retention: n(party.retention_held) }));
  return (
    <Section title="Statement of accounts" actions={<button className="btn-secondary py-1.5" onClick={print} disabled={!company}><Printer className="h-4 w-4" /> Print / PDF</button>}>
      <div className="flex flex-wrap gap-3 border-b border-slate-100 px-4 py-3">
        <MiniField label="From"><Input type="date" className="w-40 py-1.5" value={from} onChange={e => setFrom(e.target.value)} /></MiniField>
        <MiniField label="To"><Input type="date" className="w-40 py-1.5" value={to} onChange={e => setTo(e.target.value)} /></MiniField>
      </div>
      <table className="w-full text-sm" data-testid="party-statement">
        <thead><tr className="bg-slate-50"><th className="th">Date</th><th className="th">Transaction</th><th className="th">Ref</th><th className="th">Details</th><th className="th text-right">Bills</th><th className="th text-right">Payments</th><th className="th text-right">Balance</th></tr></thead>
        <tbody>
          <tr className="border-t border-slate-100"><td className="px-4 py-2">{fmtDate(from)}</td><td className="px-4 py-2 italic text-ink-500">Opening balance</td><td /><td /><td /><td /><td className="px-4 py-2 text-right tabular-nums">{inr(opening)}</td></tr>
          {shown.map((l, i) => <tr key={i} className="border-t border-slate-100"><td className="whitespace-nowrap px-4 py-2">{fmtDate(l.date)}</td><td className="px-4 py-2">{l.type}</td><td className="px-4 py-2">{l.ref}</td><td className="px-4 py-2 text-ink-500">{l.details}</td>
            <td className="px-4 py-2 text-right tabular-nums">{l.debit ? inr(l.debit) : ""}</td><td className="px-4 py-2 text-right tabular-nums">{l.credit ? inr(l.credit) : ""}</td><td className="px-4 py-2 text-right tabular-nums">{inr(l.bal)}</td></tr>)}
        </tbody>
        <tfoot><tr className="border-t border-slate-200 bg-slate-50 font-semibold"><td colSpan={6} className="px-4 py-2.5 text-right" data-testid="party-statement-label">{bal < 0 ? "Advance paid" : "Balance payable"}</td><td className="px-4 py-2.5 text-right tabular-nums" data-testid="party-statement-close">{inr(Math.abs(bal))}</td></tr></tfoot>
      </table>
      {n(party.retention_held) > 0 && <div className="px-4 py-2 text-xs text-ink-500">Retention held {inr(party.retention_held)} is not in this balance — it becomes payable when released.</div>}
    </Section>
  );
}

// ---------------- Bills ----------------
function BillsTab() {
  const [sp, setSp] = useSearchParams();
  const [status, setStatus] = useState("open");
  const [type, setType] = useState("");
  const list = useList("v_bill_balances", { eq: type ? { bill_type: type } : {}, order: [{ col: "bill_date", asc: false }] });
  const rows = (list.data ?? []).filter(b => status === "all" || (status === "open" ? ["unpaid", "partial", "overdue"].includes(b.status) : b.status === status));
  const open = (list.data ?? []).find(b => b.id === sp.get("id")) ?? null;
  const { openForm } = useForms();
  return (
    <div>
      <Toolbar>
        <MiniField label="Status"><Select className="w-44 py-1.5" value={status} onChange={e => setStatus(e.target.value)}><option value="open">Unpaid & partial</option><option value="overdue">Overdue</option><option value="paid">Paid</option><option value="void">Void</option><option value="all">All</option></Select></MiniField>
        <MiniField label="Type"><Select className="w-40 py-1.5" value={type} onChange={e => setType(e.target.value)}><option value="">All bills</option><option value="supplier">Supplier</option><option value="contractor">Contractor</option></Select></MiniField>
        <div className="flex-1" />
        <button className="btn-secondary" onClick={() => openForm("bill", { billType: "supplier" })}><Plus className="h-4 w-4" /> Supplier bill</button>
        <button className="btn-secondary" onClick={() => openForm("bill", { billType: "contractor" })}><Plus className="h-4 w-4" /> Contractor bill</button>
      </Toolbar>
      <BillsTable rows={rows} loading={list.isLoading} onOpen={b => setSp({ tab: "bills", id: b.id })} />
      <BillDrawer bill={open} onClose={() => setSp({ tab: "bills" })} />
    </div>
  );
}

export function BillDrawer({ bill: given, onClose }: { bill: Row | null; onClose: () => void }) {
  // Callers (goods receipts, contractors, projects) may pass only part of the bill: always read the full row by id.
  const fullQ = useList("v_bill_balances", { eq: { id: given?.id }, enabled: !!given?.id });
  const bill: Row | null = given ? { ...given, ...(fullQ.data?.[0] ?? {}) } : null;
  const loadingFull = !!given?.id && !fullQ.data;
  const { openForm } = useForms();
  const { role } = useAuth();
  const items = useList("bill_items", { eq: { bill_id: bill?.id }, order: [{ col: "sort_order" }], enabled: !!bill });
  const gstRow = useList("bills", { select: "id,gst_type", eq: { id: bill?.id }, enabled: !!bill });
  const partyGstin = useList("parties", { select: "id,gstin", eq: { id: bill?.party_id }, enabled: !!bill?.party_id }).data?.[0]?.gstin as string | undefined;
  const gstType = (gstRow.data?.[0]?.gst_type as GstType) ?? "intra";
  const setGst = useAction((t: GstType) => rpc("set_bill_gst_type", { p_id: bill!.id, p_type: t }), "GST type updated");
  const allocs = useList("payment_allocations", { eq: { bill_id: bill?.id }, enabled: !!bill });
  const pays = useList("v_transactions", { select: "id,txn_no,txn_date,account_name,is_void", inList: { id: (allocs.data ?? []).map(a => a.transaction_id) }, enabled: !!allocs.data?.length });
  const history = useList("audit_log", { eq: { record_id: bill?.id }, order: [{ col: "at", asc: false }], enabled: !!bill });
  const [act, setAct] = useState<"void" | "delete" | "close" | null>(null);
  const voidA = useAction((r: string) => rpc("void_record", { p_table: "bills", p_id: bill!.id, p_reason: r }), "Bill voided");
  const unvoid = useAction(() => rpc("unvoid_record", { p_table: "bills", p_id: bill!.id }), "Bill restored");
  const delA = useAction((r: string) => rpc("soft_delete", { p_table: "bills", p_id: bill!.id, p_reason: r }), "Bill deleted");
  const [ro, setRo] = useState<Row | null>(null);
  const company = useCompany().data?.[0];
  const partyRow = useList("parties", { select: "id,name,address,gstin", eq: { id: bill?.party_id }, enabled: !!bill?.party_id }).data?.[0];
  const printIt = () => bill && printBill({ company, bill: { ...bill, gst_type: gstType }, items: items.data ?? [], party: partyRow,
    payments: (allocs.data ?? []).map(a => ({ ...((pays.data ?? []).find(x => x.id === a.transaction_id) ?? {}), amount: a.amount } as Row)).filter(p => p.txn_no && !p.is_void) });
  const saveRo = useAction(() => rpc("set_bill_round_off", { p_bill: bill!.id, p_amount: ro!.auto ? null : n(ro!.amount), p_note: ro!.note || null }), "Round off updated");
  const closeRo = useAction((r: string) => rpc("close_bill_round_off", { p_bill: bill!.id, p_reason: r }), "Bill closed with round-off");
  if (!bill) return null;
  return (
    <Drawer open onClose={onClose} width="max-w-4xl" title={<span>{bill.bill_no} <StatusBadge status={bill.status} /></span>} subtitle={`${bill.party_name} · ${bill.project_name} · ${fmtDate(bill.bill_date)}`}
      actions={bill.is_void ? <button className="btn-secondary py-1.5" onClick={() => unvoid.mutate(undefined, { onSuccess: onClose })}>Un-void</button> : <>
        <button className="btn-secondary py-1.5" disabled={loadingFull || items.isLoading} onClick={printIt}><Printer className="h-4 w-4" /> Print</button>
        {n(bill.balance) > 0 && <button className="btn-primary py-1.5" onClick={() => { onClose(); openForm("payment", { partyType: bill.bill_type, partyId: bill.party_id, billId: bill.id }); }}>Pay {inr(bill.balance)}</button>}
        {!bill.grn_id && <button className="btn-secondary py-1.5" onClick={() => { onClose(); openForm("bill", { initial: bill }); }}><Pencil className="h-4 w-4" /> Edit</button>}
        <button className="btn-secondary py-1.5" onClick={() => setAct("void")}>Void</button>
        <button className="btn-ghost py-1.5 text-red-600" onClick={() => setAct("delete")}>Delete</button>
      </>}>
      <div className="space-y-5 p-6">
        {n(bill.tax_amount) > 0 && (
          <div className="flex items-center gap-3 text-sm">
            <span className="text-ink-500">GST type</span>
            <GstTypeSelect className="w-64 py-1" value={gstType} disabled={bill.is_void || setGst.isPending} onChange={t => setGst.mutate(t)} />
          </div>
        )}
        <VendorRef bill={bill} />
        {loadingFull ? <Loading /> : <>
        <KV cols={4} items={[["Supplier GSTIN", partyGstin || "—"], ["Due date", fmtDate(bill.due_date)], ["From", bill.grn_no ? `GRN ${bill.grn_no}` : bill.wo_no ? `WO ${bill.wo_no}` : bill.grn_id ? "Goods receipt" : bill.work_order_id ? "Work order" : "Manual"], ["Notes", bill.description]]} />
        <div className="rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead><tr><th className="th">Item</th><th className="th">HSN</th><th className="th text-right">Qty</th><th className="th text-right">Rate</th><th className="th text-right">GST</th><th className="th text-right" title="Before GST — the GST is shown below the sub total">Amount (taxable)</th></tr></thead>
            <tbody>{(items.data ?? []).map(i => <tr key={i.id}><td className="td">{i.description}</td><td className="td text-ink-500">{i.hsn ?? "—"}</td><td className="td text-right">{i.qty} {i.unit}</td><td className="td text-right tabular-nums">{inr(i.rate)}</td><td className="td text-right">{n(i.gst_percent)}%{n(i.tax) > 0 && <div className="text-[11px] text-ink-400">{inr(i.tax)}</div>}</td><td className="td text-right tabular-nums">{inr(i.amount)}</td></tr>)}</tbody>
          </table>
          <div className="ml-auto w-72 space-y-1 p-4 text-sm">
            <div className="flex justify-between"><span className="text-ink-500">Sub total</span><span className="tabular-nums">{inr(bill.subtotal)}</span></div>
            <GstLines tax={n(bill.tax_amount)} type={gstType} />
            {n(bill.retention) > 0 && <div className="flex justify-between"><span className="text-ink-500">Retention</span><span className="tabular-nums">− {inr(bill.retention)}</span></div>}
            {n(bill.other_deductions) > 0 && <div className="flex justify-between"><span className="text-ink-500">Deductions</span><span className="tabular-nums">− {inr(bill.other_deductions)}</span></div>}
            <div className="flex items-center justify-between" data-testid="bill-round-off"><span className="text-ink-500" title={bill.round_off_note ?? undefined}>Round off{bill.round_off_note ? " *" : ""}</span>
              <span className="flex items-center gap-2 tabular-nums">{!bill.is_void && <button className="link no-print text-xs" onClick={() => setRo({ amount: String(n(bill.round_off)), note: "" })}>change</button>}{inr(bill.round_off)}</span></div>
            <div className="flex justify-between border-t border-slate-200 pt-1 font-semibold"><span>Net payable</span><span className="tabular-nums">{inr(bill.total)}</span></div>
            <div className="flex justify-between text-emerald-700"><span>Paid</span><span className="tabular-nums">{inr(bill.paid)}</span></div>
            <div className="flex justify-between font-semibold"><span>Balance due</span><span className="tabular-nums">{inr(bill.balance)}</span></div>
            {!bill.is_void && n(bill.paid) > 0 && Math.abs(n(bill.balance)) >= 0.005 && Math.abs(n(bill.balance)) <= 10 && (
              <button className="btn-secondary mt-2 w-full py-1 text-xs" onClick={() => setAct("close")}>Close {inr(bill.balance)} with round-off</button>)}
            {bill.round_off_note && <div className="pt-1 text-[11px] text-ink-400">* {bill.round_off_note}</div>}
          </div>
        </div>
        </>}
        {(allocs.data ?? []).length > 0 && (
          <Section title="Payments">
            <table className="w-full text-sm"><tbody>{(allocs.data ?? []).map(a => { const t = (pays.data ?? []).find(x => x.id === a.transaction_id); return (
              <tr key={a.id} className={cx("border-t border-slate-100", t?.is_void && "opacity-50 line-through")}><td className="px-4 py-2">{t?.txn_no}</td><td className="px-4 py-2">{fmtDate(t?.txn_date)}</td><td className="px-4 py-2">{t?.account_name}</td><td className="px-4 py-2 text-right tabular-nums">{inr(a.amount)}</td></tr>); })}</tbody></table>
          </Section>
        )}
        <History rows={history.data} />
      </div>
      <ReasonDialog open={act === "void"} onClose={() => setAct(null)} title="Void bill" confirmLabel="Void" message={<>The bill stays on record but no longer counts as payable.{role !== "md" && " The MD will be notified."}</>}
        busy={voidA.isPending} onConfirm={r => voidA.mutate(r, { onSuccess: () => { setAct(null); onClose(); } })} />
      <ReasonDialog open={act === "delete"} onClose={() => setAct(null)} title="Delete bill" message={<>Delete {bill.bill_no}?{role !== "md" && " The MD will be notified."}</>}
        busy={delA.isPending} onConfirm={r => delA.mutate(r, { onSuccess: () => { setAct(null); onClose(); } })} />
      <ReasonDialog open={act === "close"} onClose={() => setAct(null)} title="Close with round-off" confirmLabel="Close bill"
        message={<>The {inr(bill.balance)} left open is added to the round-off line, so the bill shows as paid. Taxable value and GST do not change. This is recorded in the audit log{role !== "md" ? " and the MD is notified" : ""}.</>}
        busy={closeRo.isPending} onConfirm={r => closeRo.mutate(r, { onSuccess: () => setAct(null) })} />
      <Modal open={!!ro} onClose={() => setRo(null)} width="max-w-sm" title="Round off"
        footer={<><button className="btn-secondary" onClick={() => setRo(null)}>Cancel</button><button className="btn-primary" disabled={saveRo.isPending || (!ro?.auto && Math.abs(n(ro?.amount)) > 10)} onClick={() => saveRo.mutate(undefined, { onSuccess: () => setRo(null) })}>Save</button></>}>
        <div className="space-y-3 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={!!ro?.auto} onChange={e => setRo({ ...ro, auto: e.target.checked })} /> Round to the whole rupee</label>
          {!ro?.auto && <Field label="Round off (₹, + or −)" hint="At most ₹10 either way. Only the payable changes; taxable value and GST stay as billed."><MoneyInput aria-label="Round off amount" value={ro?.amount ?? ""} onChange={v => setRo({ ...ro, amount: v })} /></Field>}
          <Field label="Note"><Input value={ro?.note ?? ""} onChange={e => setRo({ ...ro, note: e.target.value })} placeholder="e.g. supplier rounded down" /></Field>
        </div>
      </Modal>
    </Drawer>
  );
}

// ---------------- Receivables ----------------
function Receivables() {
  const { openForm } = useForms();
  const nav = useNavigate();
  const list = useList("v_project_summary", { eq: { kind: "site" }, order: [{ col: "name" }] });
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-brand-50/50 px-6 py-2.5 text-sm text-ink-700">
        <span>By project: contract value vs invoiced vs received. What each customer owes on invoices is in <b>Sales → Customers</b>.</span>
        <button className="btn-secondary py-1 text-xs" onClick={() => nav("/sales?tab=customers")}>Open customers</button>
      </div>
      <DataTable rows={(list.data ?? []).filter(p => n(p.contract_value) > 0 || n(p.received) > 0 || n(p.invoiced) > 0)} loading={list.isLoading} exportName="receivables" defaultSort={{ key: "invoice_balance", desc: true }}
        cols={[
          { key: "name", header: "Project", render: r => <div><div className="font-medium">{r.name}</div><div className="text-xs text-ink-500">{r.code}</div></div> },
          { key: "client_name", header: "Client" }, { key: "status", header: "Status", render: r => <StatusBadge status={r.status} /> },
          { key: "contract_value", header: "Contract (incl. variations)", money: true, total: true },
          { key: "invoiced", header: "Invoiced", money: true, total: true },
          { key: "received", header: "Received (incl. TDS)", money: true, total: true },
          { key: "invoice_balance", header: "Due on invoices", money: true, total: true, render: r => <span className="font-semibold">{inr(r.invoice_balance)}</span> },
          { key: "receivable", header: "Contract left to receive", money: true, total: true },
          { key: "pct", header: "Collected", align: "right", value: r => n(r.contract_value) ? Math.round(n(r.received) / n(r.contract_value) * 100) : 0, render: r => n(r.contract_value) ? `${Math.round(n(r.received) / n(r.contract_value) * 100)}%` : "—" },
          { key: "act", header: "", csv: false, render: r => <button className="btn-secondary px-2 py-1 text-xs" onClick={() => openForm("receipt", { projectId: r.id })}>Receive</button> },
        ]} emptyTitle="No contract values yet" emptyHint="Set the contract value on each project to track what clients owe." />
    </div>
  );
}

// ---------------- MD capital ----------------
function Capital() {
  const { openForm } = useForms();
  const list = useList("v_transactions", { inList: { category: ["md_investment", "md_drawing", "other_income"] }, order: [{ col: "txn_date", asc: false }] });
  const [open, setOpen] = useState<Row | null>(null);
  const rows = list.data ?? [];
  const inv = rows.filter(r => r.category === "md_investment" && !r.is_void).reduce((s, r) => s + n(r.amount), 0);
  const draw = rows.filter(r => r.category === "md_drawing" && !r.is_void).reduce((s, r) => s + n(r.amount), 0);
  return (
    <div>
      <div className="grid grid-cols-1 gap-4 p-6 pb-2 md:grid-cols-3">
        <Stat label="Total MD investment" value={inr(inv)} tone="green" />
        <Stat label="Total MD drawings" value={inr(draw)} tone="red" />
        <Stat label="Net capital in business" value={inr(inv - draw)} tone="blue" />
      </div>
      <DataTable rows={rows} loading={list.isLoading} onRowClick={setOpen} exportName="md_capital" rowClass={r => r.is_void ? "opacity-50" : undefined}
        toolbar={<><button className="btn-secondary py-1.5" onClick={() => openForm("capital", { kind: "md_drawing" })}>Record drawing</button><button className="btn-primary py-1.5" onClick={() => openForm("capital", { kind: "md_investment" })}><Plus className="h-4 w-4" /> MD investment</button></>}
        cols={[
          { key: "txn_date", header: "Date", render: r => fmtDate(r.txn_date) }, { key: "txn_no", header: "No." },
          { key: "category", header: "Type", value: r => CATEGORY_LABEL[r.category], render: r => <>{CATEGORY_LABEL[r.category]}{r.is_void && <Badge>Void</Badge>}</> },
          { key: "account_name", header: "Account" }, { key: "description", header: "Notes" },
          { key: "in", header: "In", money: true, total: true, value: r => r.direction === "in" && !r.is_void ? n(r.amount) : null, render: r => r.direction === "in" ? inr(r.amount) : "" },
          { key: "out", header: "Out", money: true, total: true, value: r => r.direction === "out" && !r.is_void ? n(r.amount) : null, render: r => r.direction === "out" ? inr(r.amount) : "" },
        ]} emptyTitle="No MD investments or drawings yet" emptyHint="Record capital the MD puts into the business — split across bank and petty cash if needed." />
      <TxnDrawer txn={open} onClose={() => setOpen(null)} />
    </div>
  );
}

// ---------------- Cash count ----------------
function CashCount() {
  const list = useList("cash_counts", { order: [{ col: "count_date", asc: false }] });
  const accounts = useAccounts();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState<Row>({ account_id: "", count_date: todayISO(), counted: "", notes: "" });
  const save = useAction(() => insertRow("cash_counts", { account_id: f.account_id, count_date: f.count_date, counted: n(f.counted), book_balance: 0, notes: f.notes || null }), "Cash count saved");
  const del = useAction((id: string) => rpc("soft_delete", { p_table: "cash_counts", p_id: id, p_reason: "Removed cash count" }), "Removed");
  const name = (id: string) => (accounts.data ?? []).find(a => a.id === id)?.name ?? "";
  return (
    <div>
      <DataTable rows={list.data} loading={list.isLoading} exportName="cash_counts"
        toolbar={<button className="btn-primary py-1.5" onClick={() => { setF({ account_id: (accounts.data ?? []).find(a => a.type === "petty_cash")?.id ?? "", count_date: todayISO(), counted: "", notes: "" }); setOpen(true); }}><Plus className="h-4 w-4" /> Count cash</button>}
        cols={[
          { key: "count_date", header: "Date", render: r => fmtDate(r.count_date) }, { key: "account", header: "Account", value: r => name(r.account_id) },
          { key: "book_balance", header: "As per book", money: true }, { key: "counted", header: "Counted", money: true },
          { key: "difference", header: "Difference", money: true, render: r => <span className={n(r.difference) === 0 ? "text-emerald-700" : "font-semibold text-red-600"}>{n(r.difference) === 0 ? "Matches" : inr(r.difference)}</span> },
          { key: "notes", header: "Notes" },
          { key: "x", header: "", csv: false, render: r => <button className="text-xs text-red-600 hover:underline" onClick={() => del.mutate(r.id)}>Remove</button> },
        ]} emptyTitle="No cash counts yet" emptyHint="Count the petty cash at day end. The app compares it with the book balance and flags any difference." />
      <Modal open={open} onClose={() => setOpen(false)} width="max-w-md" title="Count cash"
        footer={<><button className="btn-secondary" onClick={() => setOpen(false)}>Cancel</button><button className="btn-primary" disabled={!f.account_id || f.counted === "" || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: () => setOpen(false) })}>{save.isPending && <Spinner className="text-white" />}Save</button></>}>
        <div className="space-y-4">
          <Field label="Account"><AccountSelect value={f.account_id} onChange={v => setF({ ...f, account_id: v })} /></Field>
          <Field label="Date"><Input type="date" value={f.count_date} onChange={e => setF({ ...f, count_date: e.target.value })} /></Field>
          <Field label="Cash counted"><MoneyInput value={f.counted} onChange={v => setF({ ...f, counted: v })} /></Field>
          <Field label="Notes"><Input value={f.notes} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
        </div>
      </Modal>
    </div>
  );
}

/** Supplier's own bill / invoice number — editable on every bill (GRN bills can't be edited line by line). */
function VendorRef({ bill }: { bill: Row }) {
  const [v, setV] = useState(bill.vendor_ref ?? "");
  useEffect(() => setV(bill.vendor_ref ?? ""), [bill.id, bill.vendor_ref]);
  const save = useAction(() => rpc("set_bill_vendor_ref", { p_id: bill.id, p_ref: v }), "Supplier bill no. saved");
  const changed = (v ?? "").trim() !== (bill.vendor_ref ?? "");
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-ink-500">Supplier bill no.</span>
      <Input aria-label="Supplier bill no." className="w-56 py-1" value={v} disabled={bill.is_void} onChange={e => setV(e.target.value)} placeholder="from the supplier's invoice" />
      {changed && <button className="btn-secondary py-1" disabled={save.isPending} onClick={() => save.mutate(undefined)}>Save</button>}
    </div>
  );
}

/** Entries whose date makes the balance card and the cash book disagree:
 *  · dated after today  → counted in the balance, but hidden in the cash book (its "To" date is today);
 *  · dated before the account's opening date → shown in the cash book, but not counted (the opening balance covers them). */
function DateCheck({ accounts }: { accounts: Row[] }) {
  const [, setSp] = useSearchParams();
  const today = todayISO();
  const maxOpen = accounts.reduce((m, a) => (a.opening_date > m ? a.opening_date : m), "1900-01-01");
  const future = useList("v_transactions", { select: "id,txn_no,txn_date,account_id,account_name,amount,direction,is_void", gt: { txn_date: today }, order: [{ col: "txn_date" }] });
  const early = useList("v_transactions", { select: "id,txn_no,txn_date,account_id,account_name,amount,direction,is_void", lt: { txn_date: maxOpen }, order: [{ col: "txn_date" }], enabled: accounts.length > 0 });
  const fut = (future.data ?? []).filter(t => !t.is_void);
  const pre = (early.data ?? []).filter(t => !t.is_void && t.txn_date < (accounts.find(a => a.id === t.account_id)?.opening_date ?? "1900-01-01"));
  if (!fut.length && !pre.length) return null;
  const open = (t: Row) => setSp({ tab: "transactions", account: t.account_id, id: t.id, from: t.txn_date < monthStart() ? t.txn_date : monthStart(), to: t.txn_date > today ? t.txn_date : today });
  const line = (t: Row) => (
    <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      <span className="tabular-nums">{fmtDate(t.txn_date)}</span><span className="font-medium">{t.txn_no}</span><span>{t.account_name}</span>
      <span className="tabular-nums">{t.direction === "in" ? "+" : "−"}{inr(t.amount)}</span>
      <button className="link text-xs" onClick={() => open(t)}>Open</button>
    </li>
  );
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <div className="mb-1 font-semibold">Check these dates</div>
      {fut.length > 0 && <div className="mb-2">
        <div>{fut.length} entr{fut.length === 1 ? "y is" : "ies are"} dated <b>after today</b>. {fut.length === 1 ? "It is" : "They are"} counted in the balance above, but the cash book only shows up to today — if the date is a typo, open and correct it.</div>
        <ul className="mt-1 space-y-0.5 pl-1">{fut.slice(0, 8).map(line)}</ul>
      </div>}
      {pre.length > 0 && <div>
        <div>{pre.length} entr{pre.length === 1 ? "y is" : "ies are"} dated <b>before the account's opening date</b>. {pre.length === 1 ? "It shows" : "They show"} in the cash book but {pre.length === 1 ? "is" : "are"} not counted in the balance (the opening balance already covers that period). Correct the date, or the opening date in Settings → Bank & cash accounts.</div>
        <ul className="mt-1 space-y-0.5 pl-1">{pre.slice(0, 8).map(line)}</ul>
      </div>}
    </div>
  );
}
