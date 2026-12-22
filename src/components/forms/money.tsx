import { useEffect, useMemo, useState } from "react";
import { Modal, Field, Input, Textarea, MoneyInput, Select, Spinner, Badge, cx } from "../ui";
import { AccountSelect, CategorySelect, ModeSelect, PartySelect, ProjectSelect, EmployeeSelect, useAccounts, useEmployees } from "../pickers";
import { useAction, useList, useRpc, insertRow, updateRow, rpc, fetchAll, type Row } from "@/lib/data";
import { GstLines, GstTypeSelect, gstTypeFor, useCompanyGstin, type GstType } from "../gst";
import { inr, n, todayISO, fmtDate, addDays } from "@/lib/format";
import { toast } from "../toast";

interface Base { open: boolean; onClose: () => void }

function Footer({ onClose, busy, disabled, label = "Save" }: { onClose: () => void; busy?: boolean; disabled?: boolean; label?: string }) {
  return <>
    <button className="btn-secondary" onClick={onClose} type="button">Cancel</button>
    <button className="btn-primary" type="submit" form="mform" disabled={busy || disabled}>{busy && <Spinner className="text-white" />}{label}</button>
  </>;
}

function useBalanceWarning(accountId: string, amount: string, editingAmount = 0) {
  const { data } = useAccounts();
  const acc = (data ?? []).find((a: Row) => a.id === accountId);
  if (!acc || !amount) return null;
  const after = n(acc.balance) + editingAmount - n(amount);
  return after < 0 ? `This takes ${acc.name} below zero (${inr(after)}). Check the account or add funds first.` : null;
}

// ---------------- Expense (one shop bill, one or more items) ----------------
type Item = { description: string; qty: string; unit: string; rate: string; gst_percent: string; hsn?: string };
const blankItem = (): Item => ({ description: "", qty: "1", unit: "", rate: "", gst_percent: "0" });
const lineAmt = (it: Item) => Math.round(n(it.qty) * n(it.rate) * 100) / 100;
const lineTax = (it: Item) => Math.round(lineAmt(it) * n(it.gst_percent)) / 100;

export function ExpenseForm({ open, onClose, initial, projectId }: Base & { initial?: Row; projectId?: string }) {
  const blank = { txn_date: todayISO(), account_id: "", expense_category_id: "", project_id: projectId ?? "", mode: "cash", reference: "", description: "", vendor_name: "", vendor_gstin: "" };
  const [f, setF] = useState<Row>(blank);
  const [items, setItems] = useState<Item[]>([blankItem()]);
  const [gstType, setGstType] = useState<GstType>("intra");
  const [gstTouched, setGstTouched] = useState(false);
  const companyGstin = useCompanyGstin();
  const materials = useList("materials", { select: "id,name,unit,hsn", order: [{ col: "name" }] });
  useEffect(() => {
    if (!open) return;
    setGstTouched(!!initial?.id);
    if (!initial?.id) { setF(blank); setItems([blankItem()]); setGstType("intra"); return; }
    setF({ ...blank, ...initial, description: initial.description ?? "" });
    // load the bill's items; an older single-amount expense opens as one item
    Promise.all([
      fetchAll("expense_items", { eq: { transaction_id: initial.id }, order: [{ col: "sort_order" }] }),
      fetchAll("expense_bills", { eq: { transaction_id: initial.id }, order: [{ col: "transaction_id" }] }),
    ]).then(([its, eb]) => {
      setItems(its.length ? its.map(x => ({ description: x.description, qty: String(n(x.qty)), unit: x.unit ?? "", rate: String(n(x.rate)), gst_percent: String(n(x.gst_percent)), hsn: x.hsn ?? "" }))
        : [{ description: initial.description || "Expense", qty: "1", unit: "", rate: String(n(initial.amount)), gst_percent: "0" }]);
      const b = eb[0];
      if (b) { setF(x => ({ ...x, vendor_name: b.vendor_name ?? "", vendor_gstin: b.vendor_gstin ?? "" })); setGstType(b.gst_type ?? "intra"); }
    });
    /* eslint-disable-next-line */
  }, [open, initial]);
  useEffect(() => { if (!gstTouched && f.vendor_gstin) setGstType(gstTypeFor(companyGstin, f.vendor_gstin)); }, [f.vendor_gstin, companyGstin, gstTouched]);
  const sub = items.reduce((t, it) => t + lineAmt(it), 0);
  const tax = Math.round(items.reduce((t, it) => t + lineTax(it), 0) * 100) / 100;
  const total = Math.round((sub + tax) * 100) / 100;
  const warn = useBalanceWarning(f.account_id, String(total), initial ? n(initial.amount) : 0);
  const setItem = (k: number, patch: Partial<Item>) => setItems(items.map((it, i) => i === k ? { ...it, ...patch } : it));
  const pickMaterial = (k: number, name: string) => {
    const m = (materials.data ?? []).find(x => x.name.toLowerCase() === name.trim().toLowerCase());
    setItem(k, { description: name, ...(m && !items[k].unit ? { unit: m.unit ?? "" } : {}) });
  };
  const save = useAction(() => rpc("save_expense", {
    p_id: initial?.id ?? null,
    p_header: { ...f, gst_type: gstType },
    p_items: items.filter(it => it.description.trim() && n(it.qty) > 0).map(it => ({ description: it.description.trim(), qty: n(it.qty), unit: it.unit || null, rate: n(it.rate), gst_percent: n(it.gst_percent), hsn: it.hsn || null })),
  }), initial ? "Expense updated" : "Expense recorded");
  const ok = f.account_id && f.expense_category_id && total > 0 && items.some(it => it.description.trim() && n(it.qty) > 0);
  return (
    <Modal open={open} onClose={onClose} width="max-w-3xl" title={initial ? "Edit expense" : "Record expense"} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} label={`Save ${inr(total)}`} />}>
      <form id="mform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="space-y-4">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
          <Field label="Date" required><Input type="date" value={f.txn_date} onChange={e => setF({ ...f, txn_date: e.target.value })} /></Field>
          <Field label="Category" required><CategorySelect value={f.expense_category_id} onChange={v => setF({ ...f, expense_category_id: v })} /></Field>
          <Field label="Project / site" hint="Empty = company overhead"><ProjectSelect value={f.project_id} onChange={v => setF({ ...f, project_id: v })} placeholder="Company overhead (no project)" /></Field>
          <Field label="Paid from" required error={warn}><AccountSelect value={f.account_id} onChange={v => setF({ ...f, account_id: v })} /></Field>
          <Field label="Mode"><ModeSelect value={f.mode} onChange={v => setF({ ...f, mode: v })} /></Field>
          <Field label="Bill / reference no."><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
          <Field label="Shop / vendor"><Input value={f.vendor_name ?? ""} onChange={e => setF({ ...f, vendor_name: e.target.value })} placeholder="optional" /></Field>
          <Field label="Shop GSTIN"><Input value={f.vendor_gstin ?? ""} onChange={e => setF({ ...f, vendor_gstin: e.target.value.toUpperCase() })} placeholder="optional" maxLength={15} /></Field>
          <Field label="Note"><Input value={f.description ?? ""} onChange={e => setF({ ...f, description: e.target.value })} placeholder="optional — item names are used if empty" /></Field>
        </div>
        <div className="rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead><tr className="bg-slate-50">
              <th className="th">Item</th><th className="th w-20 text-right">Qty</th><th className="th w-16">Unit</th><th className="th w-28 text-right">Rate</th>
              <th className="th w-24 text-right">GST %</th><th className="th w-28 text-right">Amount</th><th className="th w-8" />
            </tr></thead>
            <tbody>{items.map((it, k) => (
              <tr key={k} className="border-t border-slate-100">
                <td className="px-2 py-1"><Input aria-label={`Item ${k + 1}`} list="exp-materials" value={it.description} onChange={e => pickMaterial(k, e.target.value)} placeholder="e.g. Thinner" /></td>
                <td className="px-1 py-1"><Input aria-label={`Qty ${k + 1}`} type="number" min="0" step="any" className="text-right" value={it.qty} onChange={e => setItem(k, { qty: e.target.value })} /></td>
                <td className="px-1 py-1"><Input aria-label={`Unit ${k + 1}`} value={it.unit} onChange={e => setItem(k, { unit: e.target.value })} placeholder="nos" /></td>
                <td className="px-1 py-1"><MoneyInput value={it.rate} onChange={v => setItem(k, { rate: v })} /></td>
                <td className="px-1 py-1"><Select aria-label={`GST ${k + 1}`} className="min-w-[84px] pr-7" value={it.gst_percent} onChange={e => setItem(k, { gst_percent: e.target.value })}>{["0", "5", "12", "18", "28"].map(g => <option key={g} value={g}>{g}%</option>)}</Select></td>
                <td className="px-3 py-1 text-right tabular-nums">{inr(lineAmt(it) + lineTax(it))}</td>
                <td className="px-1 py-1 text-center">{items.length > 1 && <button type="button" className="text-ink-400 hover:text-red-600" aria-label="Remove item" onClick={() => setItems(items.filter((_, i) => i !== k))}>×</button>}</td>
              </tr>))}
            </tbody>
          </table>
          <datalist id="exp-materials">{(materials.data ?? []).map(m => <option key={m.id} value={m.name} />)}</datalist>
          <div className="flex flex-wrap items-start justify-between gap-4 border-t border-slate-100 p-3">
            <button type="button" className="btn-secondary py-1.5" onClick={() => setItems([...items, blankItem()])}>+ Add item</button>
            <div className="w-64 space-y-1 text-sm">
              <div className="flex justify-between"><span className="text-ink-500">Items</span><span className="tabular-nums">{inr(sub)}</span></div>
              {tax > 0 && <GstLines tax={tax} type={gstType} />}
              {tax > 0 && <GstTypeSelect className="py-1 text-xs" value={gstType} onChange={v => { setGstType(v); setGstTouched(true); }} />}
              <div className="flex justify-between border-t border-slate-200 pt-1 font-semibold"><span>Bill total</span><span className="tabular-nums">{inr(total)}</span></div>
            </div>
          </div>
        </div>
        <div className="text-xs text-ink-500">One shop bill = one entry in the cash book, with the items listed inside it.</div>
      </form>
    </Modal>
  );
}

// ---------------- Supplier / contractor payment ----------------
export function PaymentForm({ open, onClose, partyType: initialType = "supplier", partyId, billId }: Base & { partyType?: "supplier" | "contractor"; partyId?: string; billId?: string }) {
  const [type, setType] = useState<"supplier" | "contractor">(initialType);
  const [f, setF] = useState<Row>({});
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!open) return;
    setType(initialType);
    setF({ txn_date: todayISO(), account_id: "", amount: "", party_id: partyId ?? "", mode: "neft", reference: "", description: "" });
    setAlloc({});
  }, [open, initialType, partyId]);
  const bills = useList("v_bill_balances", { eq: { party_id: f.party_id }, order: [{ col: "bill_date" }], enabled: open && !!f.party_id });
  const open_bills = useMemo(() => (bills.data ?? []).filter(b => !b.is_void && n(b.balance) > 0.001), [bills.data]);
  useEffect(() => {
    if (billId && open_bills.length) {
      const b = open_bills.find(x => x.id === billId);
      if (b) { setAlloc({ [b.id]: String(n(b.balance)) }); setF(x => ({ ...x, amount: String(n(b.balance)) })); }
    }
  }, [billId, open_bills]);
  const applied = Object.values(alloc).reduce((s, v) => s + n(v), 0);
  const advance = n(f.amount) - applied;
  const warn = useBalanceWarning(f.account_id, f.amount);
  const overBill = open_bills.find(b => n(alloc[b.id]) > n(b.balance) + 0.001);

  function autoAllocate(total: number) {
    let left = total; const a: Record<string, string> = {};
    for (const b of open_bills) { if (left <= 0) break; const x = Math.min(left, n(b.balance)); a[b.id] = String(Math.round(x * 100) / 100); left -= x; }
    setAlloc(a);
  }
  const save = useAction(() => rpc("record_payment", {
    p: {
      category: type === "supplier" ? "supplier_payment" : "contractor_payment", account_id: f.account_id, txn_date: f.txn_date,
      amount: n(f.amount), party_id: f.party_id, mode: f.mode, reference: f.reference || null, description: f.description || null,
      allocations: Object.entries(alloc).filter(([, v]) => n(v) > 0).map(([bill_id, v]) => ({ bill_id, amount: n(v) })),
    },
  }), "Payment recorded");
  const ok = f.account_id && f.party_id && n(f.amount) > 0 && advance >= -0.001 && !overBill;
  return (
    <Modal open={open} onClose={onClose} width="max-w-3xl" title={`Pay ${type}`} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} label="Record payment" />}>
      <form id="mform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <Field label="Pay to">
            <div className="flex gap-2">
              <Select className="w-36" value={type} onChange={e => { setType(e.target.value as "supplier" | "contractor"); setF({ ...f, party_id: "" }); setAlloc({}); }}>
                <option value="supplier">Supplier</option><option value="contractor">Contractor</option>
              </Select>
              <PartySelect type={type} value={f.party_id ?? ""} onChange={v => { setF({ ...f, party_id: v }); setAlloc({}); }} />
            </div>
          </Field>
          <Field label="Date" required><Input type="date" value={f.txn_date ?? ""} onChange={e => setF({ ...f, txn_date: e.target.value })} /></Field>
          <Field label="Amount paid" required>
            <MoneyInput value={f.amount ?? ""} onChange={v => { setF({ ...f, amount: v }); autoAllocate(n(v)); }} />
          </Field>
          <Field label="Paid from" required error={warn}><AccountSelect value={f.account_id ?? ""} onChange={v => setF({ ...f, account_id: v })} /></Field>
          <Field label="Mode"><ModeSelect value={f.mode ?? "neft"} onChange={v => setF({ ...f, mode: v })} /></Field>
          <Field label="Reference (UTR / cheque no.)"><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
        </div>
        {f.party_id && (
          <div className="rounded-lg border border-slate-200">
            <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
              <div className="text-sm font-semibold text-ink-700">Apply to pending bills</div>
              {open_bills.length > 0 && <button type="button" className="text-xs font-medium text-brand-600 hover:underline"
                onClick={() => { const t = open_bills.reduce((s, b) => s + n(b.balance), 0); setF({ ...f, amount: String(t) }); autoAllocate(t); }}>Pay all pending ({inr(open_bills.reduce((s, b) => s + n(b.balance), 0))})</button>}
            </div>
            {bills.isLoading ? <div className="p-4"><Spinner /></div> : open_bills.length === 0 ? (
              <div className="px-3 py-4 text-sm text-ink-500">No pending bills. The full amount will be saved as an <b>advance</b> you can apply to future bills.</div>
            ) : (
              <table className="w-full text-sm">
                <thead><tr className="text-left text-xs uppercase text-ink-500">
                  <th className="px-3 py-1.5">Bill</th><th className="px-3 py-1.5">Date</th><th className="px-3 py-1.5">Project</th>
                  <th className="px-3 py-1.5 text-right">Pending</th><th className="w-40 px-3 py-1.5 text-right">Apply now</th></tr></thead>
                <tbody>
                  {open_bills.map(b => (
                    <tr key={b.id} className="border-t border-slate-100">
                      <td className="px-3 py-1.5 font-medium">{b.bill_no}{b.vendor_ref && <span className="ml-1 text-xs text-ink-400">({b.vendor_ref})</span>}</td>
                      <td className="px-3 py-1.5">{fmtDate(b.bill_date)}{b.status === "overdue" && <Badge tone="red">Overdue</Badge>}</td>
                      <td className="px-3 py-1.5 text-ink-600">{b.project_code}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{inr(b.balance)}</td>
                      <td className="px-3 py-1"><MoneyInput value={alloc[b.id] ?? ""} onChange={v => setAlloc({ ...alloc, [b.id]: v })} className={n(alloc[b.id]) > n(b.balance) + 0.001 ? "border-red-400" : ""} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="flex flex-wrap justify-end gap-6 border-t border-slate-100 bg-slate-50 px-3 py-2 text-sm">
              <span>Applied to bills: <b className="tabular-nums">{inr(applied)}</b></span>
              <span className={advance < -0.001 ? "text-red-600" : ""}>{advance < -0.001 ? "Applied more than amount paid" : <>Saved as advance: <b className="tabular-nums">{inr(Math.max(advance, 0))}</b></>}</span>
            </div>
          </div>
        )}
        <Field label="Notes"><Textarea value={f.description ?? ""} onChange={e => setF({ ...f, description: e.target.value })} /></Field>
      </form>
    </Modal>
  );
}

// ---------------- Apply an advance to bills ----------------
export function ApplyCreditForm({ open, onClose, txn }: Base & { txn: Row | null }) {
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  useEffect(() => { if (open) setAlloc({}); }, [open]);
  const bills = useList("v_bill_balances", { eq: { party_id: txn?.party_id }, order: [{ col: "bill_date" }], enabled: open && !!txn });
  const list = (bills.data ?? []).filter(b => !b.is_void && n(b.balance) > 0.001);
  const applied = Object.values(alloc).reduce((s, v) => s + n(v), 0);
  const save = useAction(() => rpc("apply_credit", { p_txn: txn!.id, p_allocations: Object.entries(alloc).filter(([, v]) => n(v) > 0).map(([bill_id, v]) => ({ bill_id, amount: n(v) })) }), "Advance applied to bills");
  const avail = n(txn?.unapplied);
  return (
    <Modal open={open} onClose={onClose} title={`Apply advance ${txn?.txn_no ?? ""}`} footer={<Footer onClose={onClose} busy={save.isPending} disabled={applied <= 0 || applied > avail + 0.001} label="Apply" />}>
      <form id="mform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }}>
        <div className="mb-3 text-sm text-ink-600">Available to apply: <b>{inr(avail)}</b> · Applying: <b className={applied > avail ? "text-red-600" : ""}>{inr(applied)}</b></div>
        {list.length === 0 ? <div className="text-sm text-ink-500">No pending bills for this party.</div> : (
          <table className="w-full text-sm"><tbody>
            {list.map(b => (
              <tr key={b.id} className="border-t border-slate-100">
                <td className="py-1.5 font-medium">{b.bill_no}</td><td className="py-1.5">{fmtDate(b.bill_date)}</td>
                <td className="py-1.5 text-right tabular-nums">{inr(b.balance)}</td>
                <td className="w-40 py-1 pl-3"><MoneyInput value={alloc[b.id] ?? ""} onChange={v => setAlloc({ ...alloc, [b.id]: v })} /></td>
              </tr>
            ))}
          </tbody></table>
        )}
      </form>
    </Modal>
  );
}

// ---------------- Transfer between accounts ----------------
export function TransferForm({ open, onClose }: Base) {
  const [f, setF] = useState<Row>({});
  useEffect(() => { if (open) setF({ from: "", to: "", amount: "", date: todayISO(), mode: "cash", reference: "", notes: "" }); }, [open]);
  const warn = useBalanceWarning(f.from, f.amount);
  const save = useAction(() => rpc("transfer_funds", { p_from: f.from, p_to: f.to, p_amount: n(f.amount), p_date: f.date, p_mode: f.mode, p_reference: f.reference || null, p_notes: f.notes || null }), "Transfer saved");
  const ok = f.from && f.to && f.from !== f.to && n(f.amount) > 0;
  return (
    <Modal open={open} onClose={onClose} title="Transfer between accounts" width="max-w-lg" footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} label="Transfer" />}>
      <form id="mform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="grid grid-cols-2 gap-4">
        <Field label="From" required error={warn} className="col-span-2"><AccountSelect value={f.from ?? ""} onChange={v => setF({ ...f, from: v })} placeholder="Take money from" /></Field>
        <Field label="To" required className="col-span-2" error={f.from && f.from === f.to ? "Choose a different account" : null}><AccountSelect value={f.to ?? ""} onChange={v => setF({ ...f, to: v })} placeholder="Put money into" /></Field>
        <Field label="Amount" required><MoneyInput value={f.amount ?? ""} onChange={v => setF({ ...f, amount: v })} /></Field>
        <Field label="Date" required><Input type="date" value={f.date ?? ""} onChange={e => setF({ ...f, date: e.target.value })} /></Field>
        <Field label="Mode"><ModeSelect value={f.mode ?? "cash"} onChange={v => setF({ ...f, mode: v })} /></Field>
        <Field label="Reference"><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
        <Field label="Notes" className="col-span-2"><Input value={f.notes ?? ""} onChange={e => setF({ ...f, notes: e.target.value })} placeholder="e.g. Cash withdrawn for site expenses" /></Field>
      </form>
    </Modal>
  );
}

// ---------------- MD investment / drawing / other income ----------------
export function CapitalForm({ open, onClose, kind = "md_investment", initial }: Base & { kind?: "md_investment" | "md_drawing" | "other_income"; initial?: Row }) {
  const [k, setK] = useState(kind);
  const [lines, setLines] = useState<{ account_id: string; amount: string }[]>([{ account_id: "", amount: "" }]);
  const [f, setF] = useState<Row>({});
  useEffect(() => {
    if (!open) return;
    setK(initial?.category ?? kind);
    setLines(initial ? [{ account_id: initial.account_id, amount: String(initial.amount) }] : [{ account_id: "", amount: "" }]);
    setF({ txn_date: initial?.txn_date ?? todayISO(), mode: initial?.mode ?? "neft", reference: initial?.reference ?? "", description: initial?.description ?? "" });
  }, [open, kind, initial]);
  const total = lines.reduce((s, l) => s + n(l.amount), 0);
  const save = useAction(async () => {
    const dir = k === "md_drawing" ? "out" : "in";
    if (initial?.id) {
      await updateRow("transactions", initial.id, { account_id: lines[0].account_id, amount: n(lines[0].amount), txn_date: f.txn_date, mode: f.mode, reference: f.reference || null, description: f.description || null });
      return;
    }
    for (const l of lines.filter(l => l.account_id && n(l.amount) > 0)) {
      await insertRow("transactions", { account_id: l.account_id, amount: n(l.amount), direction: dir, category: k, txn_date: f.txn_date, mode: f.mode, reference: f.reference || null, description: f.description || null });
    }
  }, k === "md_drawing" ? "Drawing recorded" : k === "md_investment" ? "Investment recorded" : "Income recorded");
  const ok = lines.every(l => !l.amount || l.account_id) && total > 0;
  const title = k === "md_investment" ? "MD investment (capital in)" : k === "md_drawing" ? "MD drawing (capital out)" : "Other income";
  return (
    <Modal open={open} onClose={onClose} title={initial ? "Edit " + title.toLowerCase() : title} width="max-w-xl" footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} />}>
      <form id="mform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="space-y-4">
        {!initial && (
          <div className="flex gap-2">
            {(["md_investment", "md_drawing", "other_income"] as const).map(x => (
              <button type="button" key={x} onClick={() => setK(x)} className={`rounded-full border px-3 py-1 text-sm ${k === x ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-300 text-ink-600"}`}>
                {x === "md_investment" ? "Investment" : x === "md_drawing" ? "Drawing" : "Other income"}
              </button>
            ))}
          </div>
        )}
        <div className="space-y-2">
          <div className="label">{k === "md_drawing" ? "Taken from" : "Put into"} <span className="text-ink-400">(split across bank and petty cash if needed)</span></div>
          {lines.map((l, i) => (
            <div key={i} className="flex gap-2">
              <AccountSelect className="flex-1" value={l.account_id} onChange={v => setLines(lines.map((x, j) => j === i ? { ...x, account_id: v } : x))} />
              <MoneyInput className="w-40" value={l.amount} onChange={v => setLines(lines.map((x, j) => j === i ? { ...x, amount: v } : x))} />
              {lines.length > 1 && <button type="button" className="btn-ghost px-2" onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</button>}
            </div>
          ))}
          {!initial && lines.length < 4 && <button type="button" className="text-sm font-medium text-brand-600 hover:underline" onClick={() => setLines([...lines, { account_id: "", amount: "" }])}>+ Add another account</button>}
          <div className="text-right text-sm text-ink-600">Total: <b>{inr(total)}</b></div>
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Date" required><Input type="date" value={f.txn_date ?? ""} onChange={e => setF({ ...f, txn_date: e.target.value })} /></Field>
          <Field label="Mode"><ModeSelect value={f.mode ?? "neft"} onChange={v => setF({ ...f, mode: v })} /></Field>
          <Field label="Reference"><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
          <Field label="Notes"><Input value={f.description ?? ""} onChange={e => setF({ ...f, description: e.target.value })} /></Field>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- Wage payment / advance for one worker ----------------
export function WagePayForm({ open, onClose, employeeId, kind = "wage_payment", weekStart, suggested, projectId }: Base & { employeeId?: string; kind?: "wage_payment" | "labour_advance"; weekStart?: string; suggested?: number; projectId?: string }) {
  const [f, setF] = useState<Row>({});
  const [touched, setTouched] = useState(false);   // amount typed by hand → stop filling it in
  useEffect(() => { if (open) { setTouched(false); setF({ employee_id: employeeId ?? "", kind, amount: suggested ? String(suggested) : "", recover: "", deduction: "", deduction_label: "", account_id: "", date: todayISO(), mode: "cash", reference: "", week_start: weekStart ?? "", project_id: projectId ?? "" }); } }, [open, employeeId, kind, weekStart, suggested, projectId]);
  const isPay = (f.kind ?? "wage_payment") === "wage_payment";
  const emps = useEmployees();
  const emp = (emps.data ?? []).find(e => e.id === f.employee_id);
  const salaried = isPay && emp?.wage_type === "monthly";
  // an ADVANCE takes the site the worker last worked at; a WAGE PAYMENT carries no site (labour cost by site comes from attendance)
  const last = useList("attendance", { select: "id,project_id,work_date", eq: { employee_id: f.employee_id || undefined }, lte: { work_date: f.date || undefined },
    order: [{ col: "work_date", asc: false }], limit: 1, enabled: open && !!f.employee_id && !isPay });
  const lastSite = last.data?.[0]?.project_id as string | undefined;
  useEffect(() => { if (open && !isPay && lastSite && !f.project_id) setF(x => ({ ...x, project_id: lastSite })); }, [open, lastSite, f.project_id, isPay]);
  // paying for a week = owed up to the END OF THAT WEEK (same as the wage sheet row); otherwise owed up to today
  const asOf = isPay && f.week_start ? addDays(f.week_start, 6) : todayISO();
  const posQ = useRpc<Row[]>("labour_position", { p_as_of: asOf }, open && !!f.employee_id);
  const b = (posQ.data ?? []).find(x => x.employee_id === f.employee_id);
  const due = n(b?.wages_due), out = Math.max(0, n(b?.advance_outstanding));
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const cashFor = (rec: number, ded: number) => Math.max(0, r2(due - rec - ded));
  useEffect(() => {
    if (!open || !b || !isPay) return;
    const rec = r2(Math.min(out, Math.max(0, due)));
    setF(x => ({ ...x, recover: rec ? String(rec) : "", amount: touched ? x.amount : (cashFor(rec, n(x.deduction)) ? String(cashFor(rec, n(x.deduction))) : "") }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, b?.employee_id, b?.wages_due, b?.advance_outstanding, isPay, asOf]);
  const setRecover = (v: string) => setF(x => ({ ...x, recover: v, amount: touched ? x.amount : (cashFor(n(v), n(x.deduction)) ? String(cashFor(n(v), n(x.deduction))) : "") }));
  const setDeduction = (v: string) => setF(x => ({ ...x, deduction: v, amount: touched ? x.amount : (cashFor(n(x.recover), n(v)) ? String(cashFor(n(x.recover), n(v))) : "") }));
  const warn = useBalanceWarning(f.account_id, f.amount);
  const rec = isPay ? n(f.recover) : 0;
  const ded = isPay ? n(f.deduction) : 0;
  const save = useAction(() => rpc("pay_wages", {
    p_account: f.account_id || null, p_date: f.date, p_week_start: isPay && f.week_start ? f.week_start : null, p_mode: f.mode,
    p_reference: f.reference || null, p_team: null,
    p_lines: [{ employee_id: f.employee_id, amount: n(f.amount), recover: rec, deduction: ded, deduction_label: f.deduction_label || null, project_id: f.project_id || null }], p_kind: f.kind,
  }), !isPay ? "Advance given" : n(f.amount) > 0 ? "Wage paid" : "Saved");
  const tooMuch = rec > out + 0.001;
  const ok = f.employee_id && !salaried && (isPay || f.project_id) && !tooMuch && (!ded || f.deduction_label?.trim())
    && ((n(f.amount) > 0 && f.account_id) || (isPay && (rec > 0 || ded > 0) && !n(f.amount)));
  return (
    <Modal open={open} onClose={onClose} title={isPay ? (f.week_start ? `Pay wages · up to the end of week of ${fmtDate(f.week_start)}` : "Pay wages · total owed to date") : "Give advance"} width="max-w-lg" footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} />}>
      <form id="mform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="grid grid-cols-2 gap-4">
        <Field label="Type" className="col-span-2">
          <Select value={f.kind ?? "wage_payment"} onChange={e => setF({ ...f, kind: e.target.value, project_id: e.target.value === "wage_payment" ? "" : f.project_id })}>
            <option value="wage_payment">Wage payment (settles earned wages)</option>
            <option value="labour_advance">Advance (deducted from future wages)</option>
          </Select>
        </Field>
        <Field label="Worker" required className="col-span-2"><EmployeeSelect value={f.employee_id ?? ""} onChange={v => { setTouched(false); setF({ ...f, employee_id: v, project_id: isPay ? f.project_id : (projectId ?? ""), amount: "", recover: "" }); }} /></Field>
        {salaried && <div className="col-span-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">{emp?.name} is office staff on a monthly salary. Pay them from <b>Attendance → Office salary</b>.</div>}
        {isPay && b && !salaried && (
          <div className="col-span-2 rounded-md bg-slate-50 px-3 py-2 text-xs" data-testid="pay-summary">
            <div className="mb-1 font-medium text-ink-700" data-testid="pay-basis">{f.week_start ? `Owed up to the end of the week of ${fmtDate(f.week_start)} (${fmtDate(asOf)})` : "Total owed to date (today)"}</div>
            <div className="grid grid-cols-3 gap-2">
              <div><div className="text-ink-500">Wages owed</div><div className="text-sm font-semibold tabular-nums">{inr(due)}</div></div>
              <div><div className="text-ink-500">Advance to recover</div><div className={cx("text-sm font-semibold tabular-nums", out > 0 && "text-amber-700")}>{inr(out)}</div></div>
              <div><div className="text-ink-500">Net (owed − advance)</div><div className="text-sm font-semibold tabular-nums">{inr(n(b.net))}</div></div>
            </div>
            {n(b.overpaid) > 0.009 && <div className="mt-1 text-amber-700">Paid {inr(b.overpaid)} more than earned so far — nothing is due.</div>}
          </div>
        )}
        {!isPay && <Field label="Site / project" required className="col-span-2" hint={f.employee_id && !lastSite && !last.isLoading ? "No attendance yet — choose the site" : lastSite && f.project_id === lastSite ? "Where the worker last worked" : undefined}>
          <ProjectSelect value={f.project_id ?? ""} onChange={v => setF({ ...f, project_id: v })} onlyOpen placeholder="Choose the site" /></Field>}
        {isPay && out > 0 && (
          <Field label="Recover from advance" className="col-span-2" error={tooMuch ? `Only ${inr(out)} is still to recover` : undefined}
            hint="Cut from this payment and set against the advance. Put a smaller figure to recover it over several weeks.">
            <MoneyInput value={f.recover ?? ""} onChange={setRecover} /></Field>
        )}
        {isPay && <Field label="Deduction" hint="Fine, damage, food… cut from this payment"><MoneyInput value={f.deduction ?? ""} onChange={setDeduction} /></Field>}
        {isPay && <Field label="Deduction for" required={ded > 0}><Input value={f.deduction_label ?? ""} onChange={e => setF({ ...f, deduction_label: e.target.value })} placeholder="e.g. Tools damage" list="ded-labels" /><datalist id="ded-labels"><option value="Food" /><option value="Room rent" /><option value="Fine" /><option value="Tools damage" /></datalist></Field>}
        <Field label={isPay ? "Cash paid now" : "Amount"} required={!isPay || (!rec && !ded)} hint={isPay && b ? `Wages owed ${inr(due)}${rec ? ` − recovered ${inr(rec)}` : ""}${ded ? ` − deduction ${inr(ded)}` : ""} = ${inr(cashFor(rec, ded))}` : suggested ? `Balance due ${inr(suggested)}` : undefined}>
          <MoneyInput value={f.amount ?? ""} onChange={v => { setTouched(true); setF({ ...f, amount: v }); }} /></Field>
        <Field label="Date" required><Input type="date" value={f.date ?? ""} onChange={e => setF({ ...f, date: e.target.value })} /></Field>
        {(!isPay || n(f.amount) > 0) && <Field label="Paid from" required error={warn} className="col-span-2"><AccountSelect value={f.account_id ?? ""} onChange={v => setF({ ...f, account_id: v })} /></Field>}
        {(!isPay || n(f.amount) > 0) && <Field label="Mode"><ModeSelect value={f.mode ?? "cash"} onChange={v => setF({ ...f, mode: v })} /></Field>}
        {isPay && <Field label="For week starting" hint={f.week_start ? "Pays up to the end of this week" : "Empty = everything owed to date"}><Input type="date" value={f.week_start ?? ""} onChange={e => setF({ ...f, week_start: e.target.value })} /></Field>}
        {isPay && n(f.amount) > 0 && <Field label="Site (optional)" className="col-span-2" hint="Only for the day book. Labour cost by site comes from attendance.">
          <ProjectSelect value={f.project_id ?? ""} onChange={v => setF({ ...f, project_id: v })} placeholder="No site" /></Field>}
        {isPay && (rec > 0 || ded > 0) && !n(f.amount) && <div className="col-span-2 text-xs text-ink-500">No cash is paid: only the {[rec > 0 && "advance recovery", ded > 0 && "deduction"].filter(Boolean).join(" and ")} is saved.</div>}
      </form>
    </Modal>
  );
}

// ---------------- Edit any simple entry (date/amount/account/notes) ----------------
export function quickEditable(t: Row) {
  return ["expense", "client_receipt", "md_investment", "md_drawing", "other_income"].includes(t.category);
}
export { toast };
