import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { createPortal } from "react-dom";
import { Plus, Trash2, GripVertical } from "lucide-react";
import { Modal, Field, Input, Textarea, MoneyInput, Select, Spinner, Badge, SearchSelect, cx } from "../ui";
import { AccountSelect, ModeSelect, ProjectSelect, useProjects } from "../pickers";
import { PartyForm } from "./masters";
import { useCompanyState } from "../gst";
import { useAction, useList, useRpc, rpc, insertRow, updateRow, clean, fetchAll, type Row } from "@/lib/data";
import { inr, n, qty, todayISO, fmtDate, addDays } from "@/lib/format";
import {
  DOC_LABEL, GST_RATES, PAYMENT_TERMS, STATES, dueDateFor, gstinProblem, lineAmount, lineTax, r2, stateFromGstin, stateLabel, taxByRate, type DocType,
} from "@/lib/sales";
import { toast } from "../toast";

interface Base { open: boolean; onClose: () => void }

export const useCustomers = () => useList("parties", {
  select: "id,name,gstin,address,shipping_address,place_of_supply,payment_terms,active,email,phone,gst_treatment,pan,customer_kind,contact_person",
  eq: { type: "client" }, order: [{ col: "name" }],
});
export const useSalesItems = () => useList("sales_items", { order: [{ col: "name" }] });
export const useCompany = () => useList("company_settings", { order: [{ col: "id" }] });

/** One box per line: the first line is the item name (bold on the print), the lines after it are its description. */
type Line = { key: string; id?: string; item_id?: string | null; text: string; hsn: string; unit: string; qty: string; rate: string;
  discount_percent: string; gst_percent: string; source_item_id?: string | null; max?: number };
let seq = 0;
const nameOf = (l: Line) => l.text.split("\n")[0].trim();
const descOf = (l: Line) => l.text.split("\n").slice(1).join("\n").trim();
const joinText = (name?: string | null, desc?: string | null) => (name ?? "") + (desc ? `\n${desc}` : "");
const blankLine = (): Line => ({ key: `n${++seq}`, item_id: null, text: "", hsn: "", unit: "", qty: "1", rate: "", discount_percent: "0", gst_percent: "18" });
const toLine = (i: Row, keepId: boolean): Line => ({
  key: `l${++seq}`, id: keepId ? i.id : undefined, item_id: i.item_id ?? null, text: joinText(i.name, i.description), hsn: i.hsn ?? "", unit: i.unit ?? "",
  qty: String(n(i.qty)), rate: String(n(i.rate)), discount_percent: String(n(i.discount_percent)), gst_percent: String(n(i.gst_percent)),
  source_item_id: i.source_item_id ?? null, max: i.max,
});

/**
 * Quote / sales order / invoice form.
 *  initial: an existing document (v_sales_docs row) to edit
 *  prefill: a new document filled from another one (convert / clone): { header, items }
 */
/** Mounted only while open, so a closed form loads nothing. */
export function SalesDocForm(props: Parameters<typeof SalesDocFormInner>[0]) { return props.open ? <SalesDocFormInner {...props} /> : null; }
function SalesDocFormInner({ open, onClose, docType = "invoice", initial, prefill, customerId, projectId }: Base & {
  docType?: DocType; initial?: Row | null; prefill?: { header: Row; items: Row[] } | null; customerId?: string; projectId?: string;
}) {
  const nav = useNavigate();
  const t: DocType = (initial?.doc_type ?? prefill?.header?.doc_type ?? docType) as DocType;
  const customers = useCustomers();
  const items = useSalesItems();
  const company = useCompany().data?.[0];
  const projects = useProjects();
  const companyState = useCompanyState();
  const nextNo = useRpc<string>("peek_sales_no", { p_type: t }, open && !initial);
  const [f, setF] = useState<Row>({});
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [addCust, setAddCust] = useState(false);
  const [loading, setLoading] = useState(false);
  const cust = (customers.data ?? []).find(c => c.id === f.customer_id);

  const fillFromCustomer = (cid: string, base: Row): Row => {
    const c = (customers.data ?? []).find(x => x.id === cid);
    if (!c) return { ...base, customer_id: cid };
    const terms = c.payment_terms ?? "due_on_receipt";
    const proj = (projects.data ?? []).find(p => p.id === base.project_id);
    return {
      ...base, customer_id: cid, billing_address: c.address ?? "", customer_gstin: c.gstin ?? "",
      shipping_address: base.shipping_address || c.shipping_address || (proj ? siteText(proj) : "") || c.address || "",
      place_of_supply: c.place_of_supply || stateFromGstin(c.gstin) || companyState,
      ...(t === "invoice" ? { payment_terms: terms, due_date: dueDateFor(base.doc_date, terms) } : {}),
    };
  };

  useEffect(() => {
    if (!open) return;
    const today = todayISO();
    const blank: Row = {
      doc_type: t, doc_no: "", doc_date: today, customer_id: "", project_id: projectId ?? "", reference_no: "", subject: "",
      expiry_date: t === "quote" ? addDays(today, 15) : "", expected_date: "", payment_terms: "due_on_receipt", due_date: today,
      place_of_supply: "", billing_address: "", shipping_address: "", customer_gstin: "", adjustment: "", adjustment_label: "Adjustment",
      customer_notes: company?.invoice_notes ?? "", terms: (t === "quote" ? company?.quote_terms : company?.invoice_terms) ?? "",
      quote_id: null, sales_order_id: null, status: "draft",
    };
    if (initial?.id) {
      setF({ ...blank, ...Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, v ?? ""])), adjustment: n(initial.adjustment) ? String(n(initial.adjustment)) : "" });
      setLoading(true);
      fetchAll("sales_doc_items", { eq: { doc_id: initial.id }, order: [{ col: "sort_order" }] })
        .then(its => setLines(its.length ? its.map(i => toLine(i, true)) : [blankLine()])).finally(() => setLoading(false));
      return;
    }
    if (prefill) {
      const h: Row = { ...blank, ...prefill.header, doc_type: t, doc_no: "", status: "draft" };
      if (t === "invoice") {
        const c = (customers.data ?? []).find(x => x.id === h.customer_id);
        h.payment_terms = prefill.header.payment_terms || c?.payment_terms || "due_on_receipt";
        h.due_date = dueDateFor(h.doc_date, h.payment_terms);
      }
      setF(h);
      setLines(prefill.items.length ? prefill.items.map(i => toLine(i, false)) : [blankLine()]);
      return;
    }
    let h = blank;
    const proj = (projects.data ?? []).find(p => p.id === projectId);
    const cid = customerId || proj?.client_id;
    if (cid) h = fillFromCustomer(cid, h);
    if (proj) h.shipping_address = siteText(proj);
    setF(h); setLines([blankLine()]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initial, prefill]);

  const sub = r2(lines.reduce((s, l) => s + lineAmount(l), 0));
  const gstType = (f.place_of_supply || companyState) !== companyState ? "inter" : "intra";
  const tax = r2(lines.reduce((s, l) => s + lineTax(l, gstType), 0));
  const adj = n(f.adjustment);
  const total = r2(sub + tax + adj);
  const taxes = taxByRate(lines, gstType);
  const setLine = (k: number, patch: Partial<Line>) => setLines(ls => ls.map((l, i) => i === k ? { ...l, ...patch } : l));
  /** Choosing a saved item fills its name, description, SAC/HSN, unit, rate and GST. */
  const pickItem = (k: number, it: Row) => {
    const keepDesc = descOf(lines[k]);
    setLine(k, { item_id: it.id, text: joinText(it.name, keepDesc || it.description), hsn: it.hsn ?? "", unit: it.unit ?? "", rate: String(n(it.rate)), gst_percent: String(n(it.gst_percent)) });
  };
  const typeItem = (k: number, text: string) => {
    const l = lines[k];
    // the item link stays only while the first line still is that item's name
    const linked = (items.data ?? []).find(x => x.id === l.item_id);
    setLine(k, { text, item_id: linked && text.split("\n")[0].trim().toLowerCase() === linked.name.trim().toLowerCase() ? l.item_id : null });
  };
  const overMax = lines.find(l => l.max !== undefined && n(l.qty) > l.max + 0.0005);

  const save = useAction(async (status: string) => {
    const header = { ...f, status, adjustment: n(f.adjustment) };
    const its = lines.filter(l => nameOf(l)).map(l => ({
      id: l.id ?? null, item_id: l.item_id || null, name: nameOf(l), description: descOf(l) || null, hsn: l.hsn || null, unit: l.unit || null,
      qty: n(l.qty), rate: n(l.rate), discount_percent: n(l.discount_percent), gst_percent: n(l.gst_percent), source_item_id: l.source_item_id || null,
    }));
    return rpc<string>("save_sales_doc", { p_id: initial?.id ?? null, p_header: header, p_items: its });
  }, initial ? `${DOC_LABEL[t]} updated` : `${DOC_LABEL[t]} saved`);

  // Every rule the database checks, checked here first so the message says exactly what to fix.
  const lineBad = (l: Line) => !nameOf(l) ? (l.text.trim() || n(l.rate) ? "needs an item name on the first line" : null)
    : n(l.qty) <= 0 ? "quantity must be more than 0" : n(l.rate) < 0 ? "rate cannot be negative"
    : n(l.discount_percent) < 0 || n(l.discount_percent) > 100 ? "discount must be 0–100%" : null;
  const problems: string[] = [];
  if (!f.customer_id) problems.push("Choose the customer.");
  if (!f.doc_date) problems.push(`Enter the ${DOC_LABEL[t].toLowerCase()} date.`);
  // every quote, sales order and invoice belongs to a site, so the project carries quote → sales order → invoice
  if (!f.project_id) problems.push(t === "invoice" ? "Choose the project / site — sales are counted in that site's profit & loss."
    : `Choose the project / site — it is carried to the ${t === "quote" ? "sales order and invoice" : "invoice"} made from this ${DOC_LABEL[t].toLowerCase()}.`);
  if (t === "quote" && f.expiry_date && f.doc_date && f.expiry_date < f.doc_date) problems.push("Expiry date is before the quote date.");
  if (t === "invoice" && f.due_date && f.doc_date && f.due_date < f.doc_date) problems.push("Due date is before the invoice date.");
  const gstErr = gstinProblem(f.customer_gstin);
  if (gstErr) problems.push(`Customer GSTIN: ${gstErr}`);
  if (!lines.some(l => nameOf(l))) problems.push("Add at least one item.");
  lines.forEach((l, i) => { const b = lineBad(l); if (b) problems.push(`Item line ${i + 1}: ${b}.`); });
  if (total < 0) problems.push("The total is below zero — check the adjustment.");
  if (overMax) problems.push(`"${nameOf(overMax)}": more than what is left on the sales order.`);
  if (initial && n(initial.paid) > 0 && total < n(initial.paid) - 0.001) problems.push(`Total cannot go below the ${inr(initial.paid)} already received.`);
  const ok = problems.length === 0 && !loading;
  const submit = (status: string) => save.mutate(status, {
    onSuccess: id => { onClose(); nav(`/sales?tab=${t === "invoice" ? "invoices" : t === "quote" ? "quotes" : "orders"}&id=${id}`); },
  });
  const isDraft = !initial || initial.status === "draft";
  const sendLabel = t === "sales_order" ? "Save and Confirm" : t === "quote" ? "Save and Send" : "Save and Send";
  const sendStatus = t === "sales_order" ? "confirmed" : "sent";

  const custOpts = (customers.data ?? []).filter(c => c.active || c.id === f.customer_id).map(c => ({ value: c.id, label: c.name }));
  const title = initial ? `Edit ${DOC_LABEL[t]} ${initial.doc_no}` : prefill?.header?.quote_id || prefill?.header?.sales_order_id ? `New ${DOC_LABEL[t]} (converted)` : `New ${DOC_LABEL[t]}`;

  return (<>
    <Modal open={open} onClose={onClose} width="max-w-6xl" title={title}
      footer={<>
        <span className="mr-auto text-sm text-ink-500">Total <b className="text-ink-900">{inr(total)}</b></span>
        <button className="btn-secondary" onClick={onClose} type="button">Cancel</button>
        {isDraft ? <>
          <button className="btn-secondary" type="button" disabled={!ok || save.isPending} onClick={() => submit("draft")}>{save.isPending && <Spinner />}Save as Draft</button>
          <button className="btn-primary" type="button" disabled={!ok || save.isPending} onClick={() => submit(sendStatus)}>{save.isPending && <Spinner className="text-white" />}{sendLabel}</button>
        </> : <button className="btn-primary" type="button" disabled={!ok || save.isPending} onClick={() => submit(initial!.status)}>{save.isPending && <Spinner className="text-white" />}Save</button>}
      </>}>
      <form id="sform" onSubmit={e => e.preventDefault()} className="space-y-5">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Customer name" required className="md:col-span-2">
            <div className="flex gap-2">
              <SearchSelect className="flex-1" ariaLabel="Customer" value={f.customer_id ?? ""} options={custOpts} placeholder="Select or type to search a customer"
                disabled={!!initial && n(initial.paid) > 0} onChange={v => setF(fillFromCustomer(v, f))} />
              <button type="button" className="btn-secondary whitespace-nowrap py-1.5" onClick={() => setAddCust(true)}><Plus className="h-4 w-4" /> New</button>
            </div>
          </Field>
          <Field label="Project / site" required hint={t === "quote" ? "Job not won yet? Add the project with status Planning first." : "Used for project P&L and receipts"}>
            <ProjectSelect includeOffice={false} value={f.project_id ?? ""} placeholder="Choose the project / site"
              onChange={v => {
                const p = (projects.data ?? []).find(x => x.id === v);
                let h: Row = { ...f, project_id: v, shipping_address: p ? siteText(p) : f.shipping_address };
                if (p?.client_id && !f.customer_id) h = fillFromCustomer(p.client_id, h);
                setF(h);
              }} />
          </Field>
        </div>
        {cust && <div className="-mt-2 flex flex-wrap gap-x-6 gap-y-1 rounded-md bg-slate-50 px-3 py-2 text-xs text-ink-600">
          <span>GSTIN: <b>{f.customer_gstin || "Unregistered"}</b></span>
          <span>Place of supply: <b>{stateLabel(f.place_of_supply || companyState)}</b> → {gstType === "inter" ? "IGST" : "CGST + SGST"}</span>
          {cust.email && <span>{cust.email}</span>}{cust.phone && <span>{cust.phone}</span>}
        </div>}
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <Field label={`${DOC_LABEL[t]}#`} hint={initial ? undefined : "Leave empty for the next number"}>
            <Input value={f.doc_no ?? ""} onChange={e => setF({ ...f, doc_no: e.target.value })} placeholder={nextNo.data ?? "Auto"} />
          </Field>
          <Field label={t === "invoice" ? "Order number / reference" : "Reference#"}><Input value={f.reference_no ?? ""} onChange={e => setF({ ...f, reference_no: e.target.value })} placeholder={t === "invoice" ? "e.g. WO 1021" : ""} /></Field>
          <Field label={`${t === "quote" ? "Quote" : t === "sales_order" ? "Sales order" : "Invoice"} date`} required>
            <Input type="date" value={f.doc_date ?? ""} onChange={e => {
              const d = e.target.value;
              // keep the expiry after the quote date (it moves with the date when it would fall before it)
              const exp = t === "quote" && f.expiry_date && d && f.expiry_date < d ? addDays(d, 15) : f.expiry_date;
              setF({ ...f, doc_date: d, expiry_date: exp, ...(t === "invoice" ? { due_date: dueDateFor(d, f.payment_terms, f.due_date && f.due_date < d ? d : f.due_date) } : {}) });
            }} />
          </Field>
          {t === "quote" && <Field label="Expiry date" error={f.expiry_date && f.doc_date && f.expiry_date < f.doc_date ? "Must be on or after the quote date" : null}><Input type="date" value={f.expiry_date ?? ""} min={f.doc_date} onChange={e => setF({ ...f, expiry_date: e.target.value })} /></Field>}
          {t === "sales_order" && <Field label="Expected completion / shipment"><Input type="date" value={f.expected_date ?? ""} onChange={e => setF({ ...f, expected_date: e.target.value })} /></Field>}
          {t === "invoice" && <Field label="Terms"><Select value={f.payment_terms || "due_on_receipt"} onChange={e => setF({ ...f, payment_terms: e.target.value, due_date: dueDateFor(f.doc_date, e.target.value, f.due_date) })}>
            {PAYMENT_TERMS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></Field>}
          {t === "invoice" && <Field label="Due date" error={f.due_date && f.doc_date && f.due_date < f.doc_date ? "Must be on or after the invoice date" : null}><Input type="date" value={f.due_date ?? ""} min={f.doc_date} onChange={e => setF({ ...f, due_date: e.target.value, payment_terms: "custom" })} /></Field>}
          <Field label="Place of supply"><Select value={f.place_of_supply || companyState} onChange={e => setF({ ...f, place_of_supply: e.target.value })}>
            {STATES.map(([c, nm]) => <option key={c} value={c}>[{c}] {nm}</option>)}</Select></Field>
          <Field label="Subject" className="col-span-2 md:col-span-3"><Input value={f.subject ?? ""} onChange={e => setF({ ...f, subject: e.target.value })} placeholder="Let your customer know what this is for" /></Field>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Billing address"><Textarea rows={3} value={f.billing_address ?? ""} onChange={e => setF({ ...f, billing_address: e.target.value })} /></Field>
          <Field label="Shipping address (Ship To)"><Textarea rows={3} value={f.shipping_address ?? ""} onChange={e => setF({ ...f, shipping_address: e.target.value })} /></Field>
          <Field label="Customer GSTIN (printed)" error={gstErr}><Input value={f.customer_gstin ?? ""} maxLength={15} onChange={e => setF({ ...f, customer_gstin: e.target.value.toUpperCase() })} /></Field>
        </div>

        <div className="rounded-lg border border-slate-200">
          <div className="border-b border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold">Item table</div>
          <div className="overflow-x-auto">
          <table className="w-full min-w-[1000px] text-sm">
            <thead><tr className="text-left">
              <th className="th w-6" /><th className="th">Item details</th><th className="th w-28">HSN/SAC</th><th className="th w-24 text-right">Quantity</th><th className="th w-20">Unit</th>
              <th className="th w-36 text-right">Rate</th><th className="th w-20 text-right">Disc %</th><th className="th w-28">GST</th><th className="th w-32 text-right">Amount</th><th className="th w-8" />
            </tr></thead>
            <tbody>{lines.map((l, k) => (
              <tr key={l.key} className="border-t border-slate-100 align-top">
                <td className="pl-2 pt-3 text-ink-300"><GripVertical className="h-4 w-4" /></td>
                <td className="px-2 py-2">
                  <ItemBox label={`Item ${k + 1}`} value={l.text} items={items.data ?? []} onChange={v => typeItem(k, v)} onPick={it => pickItem(k, it)} />
                  {l.max !== undefined && <div className={cx("mt-1 text-xs", n(l.qty) > l.max + 0.0005 ? "text-red-600" : "text-ink-500")}>From sales order · {qty(l.max)} still to invoice</div>}
                </td>
                <td className="px-1 py-2"><Input aria-label={`HSN ${k + 1}`} value={l.hsn} onChange={e => setLine(k, { hsn: e.target.value })} /></td>
                <td className="px-1 py-2"><Input aria-label={`Qty ${k + 1}`} type="number" min="0" step="any" className={cx("text-right", nameOf(l) && n(l.qty) <= 0 && "border-red-400")} value={l.qty} onChange={e => setLine(k, { qty: e.target.value })} /></td>
                <td className="px-1 py-2"><Input aria-label={`Unit ${k + 1}`} value={l.unit} onChange={e => setLine(k, { unit: e.target.value })} placeholder="nos" /></td>
                <td className="px-1 py-2"><MoneyInput aria-label={`Rate ${k + 1}`} value={l.rate} onChange={v => setLine(k, { rate: v })} /></td>
                <td className="px-1 py-2"><Input aria-label={`Discount ${k + 1}`} type="number" min="0" max="100" step="any" className={cx("text-right", (n(l.discount_percent) < 0 || n(l.discount_percent) > 100) && "border-red-400")} value={l.discount_percent} onChange={e => setLine(k, { discount_percent: e.target.value })} /></td>
                <td className="px-1 py-2"><Select aria-label={`GST ${k + 1}`} className="min-w-[100px] pr-7" value={l.gst_percent} onChange={e => setLine(k, { gst_percent: e.target.value })}>
                  {[...new Set([...GST_RATES, String(n(l.gst_percent))])].map(g => <option key={g} value={g}>{g === "0" ? "No GST" : `${g}%`}</option>)}</Select></td>
                <td className="px-3 py-2 pt-3 text-right font-medium tabular-nums">{inr(lineAmount(l))}</td>
                <td className="px-1 py-2 pt-3 text-center">{lines.length > 1 && <button type="button" className="text-ink-400 hover:text-red-600" aria-label="Remove line" onClick={() => setLines(lines.filter((_, i) => i !== k))}><Trash2 className="h-4 w-4" /></button>}</td>
              </tr>))}
            </tbody>
          </table>
          </div>
          <div className="flex flex-col gap-4 border-t border-slate-100 p-3 md:flex-row md:items-start md:justify-between">
            <div className="space-y-3 md:w-1/2">
              <button type="button" className="btn-secondary py-1.5" onClick={() => setLines([...lines, blankLine()])}><Plus className="h-4 w-4" /> Add new row</button>
              <Field label="Customer notes"><Textarea rows={2} value={f.customer_notes ?? ""} onChange={e => setF({ ...f, customer_notes: e.target.value })} placeholder="Thanks for your business." /></Field>
              <Field label="Terms & conditions"><Textarea rows={3} value={f.terms ?? ""} onChange={e => setF({ ...f, terms: e.target.value })} placeholder="Payment within 15 days…" /></Field>
            </div>
            <div className="w-full space-y-1.5 rounded-lg bg-slate-50 p-4 text-sm md:w-[380px]">
              <div className="flex justify-between font-medium"><span>Sub Total</span><span className="tabular-nums">{inr(sub)}</span></div>
              {taxes.map(x => <div key={x.label} className="flex justify-between text-ink-600"><span>{x.label}</span><span className="tabular-nums">{inr(x.amount)}</span></div>)}
              <div className="flex items-center justify-between gap-2">
                <Input aria-label="Adjustment label" className="w-36 py-1 text-xs" value={f.adjustment_label ?? "Adjustment"} onChange={e => setF({ ...f, adjustment_label: e.target.value })} />
                <Input aria-label="Adjustment" type="number" step="0.01" className="w-28 py-1 text-right" value={f.adjustment ?? ""} onChange={e => setF({ ...f, adjustment: e.target.value })} placeholder="0.00" />
                <span className="w-24 text-right tabular-nums">{inr(adj)}</span>
              </div>
              <button type="button" className="text-xs text-brand-600 hover:underline" onClick={() => setF({ ...f, adjustment: String(r2(Math.round(sub + tax) - (sub + tax))), adjustment_label: "Round Off" })}>Round off to the rupee</button>
              <div className="flex justify-between border-t border-slate-300 pt-2 text-base font-semibold"><span>Total ( ₹ )</span><span className="tabular-nums">{inr(total)}</span></div>
              {initial && n(initial.paid) > 0 && <div className="text-xs text-ink-500">Already received {inr(initial.paid)} — the total cannot go below that.</div>}
            </div>
          </div>
        </div>
        {overMax && <div className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">"{nameOf(overMax)}": only {qty(overMax.max)} is still to be invoiced on the sales order.</div>}
        {problems.length > 0 && f.customer_id && (
          <div role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <div className="font-medium">To save, fix:</div>
            <ul className="ml-4 list-disc">{problems.map(p => <li key={p}>{p}</li>)}</ul>
          </div>
        )}
      </form>
    </Modal>
    <PartyForm open={addCust} onClose={() => setAddCust(false)} type="client" onSaved={id => { customers.refetch().then(() => setF(x => ({ ...x, customer_id: id }))); toast.success("Customer added — fill in the rest"); }} />
  </>);
}

/**
 * Item details in one box (as in Zoho): first line = item name, next lines = description.
 * While typing the first line, matching saved items are suggested; ↑/↓ + Enter or a click picks one.
 */
function ItemBox({ label, value, items, onChange, onPick }: { label: string; value: string; items: Row[]; onChange: (v: string) => void; onPick: (it: Row) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [focus, setFocus] = useState(false);
  const [onFirst, setOnFirst] = useState(true);
  const [hi, setHi] = useState(0);
  const first = value.split("\n")[0].trim().toLowerCase();
  const matches = useMemo(() => {
    const act = items.filter(i => i.active);
    const list = first ? act.filter(i => i.name.toLowerCase().includes(first) || (i.hsn ?? "").includes(first)) : act;
    return list.filter(i => i.name.trim().toLowerCase() !== first || !value.includes("\n")).slice(0, 8);
  }, [items, first, value]);
  const show = focus && onFirst && matches.length > 0;
  // the list floats above the page (the item table scrolls sideways and would cut it off)
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);
  useEffect(() => {
    if (!show) return;
    const place = () => {
      const r = ref.current?.getBoundingClientRect(); if (!r) return;
      const below = window.innerHeight - r.bottom > 270;          // not enough room below → open upwards
      setPos({ left: r.left, width: Math.max(r.width, 300), ...(below ? { top: r.bottom + 4 } : { bottom: window.innerHeight - r.top + 4 }) });
    };
    place();
    window.addEventListener("scroll", place, true); window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [show, value]);
  const track = () => { const t = ref.current; if (t) setOnFirst(!t.value.slice(0, t.selectionStart).includes("\n")); };
  const rows = Math.min(8, Math.max(3, value.split("\n").length + 1));
  return (
    <div className="relative">
      <textarea ref={ref} aria-label={label} rows={rows} className="input text-[13px] leading-snug" value={value}
        placeholder={"Item name (first line — type to pick a saved item)\nDescription on the next lines, printed under the item"}
        onFocus={() => { setFocus(true); track(); }} onBlur={() => setTimeout(() => setFocus(false), 150)}
        onClick={track} onKeyUp={track}
        onChange={e => { onChange(e.target.value); setHi(0); track(); }}
        onKeyDown={e => {
          if (!show) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setHi(h => Math.min(h + 1, matches.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setHi(h => Math.max(h - 1, 0)); }
          else if (e.key === "Enter" && first) { e.preventDefault(); onPick(matches[hi]); setFocus(false); }
          else if (e.key === "Escape") setFocus(false);
        }} />
      {show && pos && createPortal(
        <div role="listbox" aria-label={`${label} suggestions`} style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width }}
          className="fixed z-[70] max-h-64 overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg">
          {matches.map((it, i) => (
            <button key={it.id} type="button" role="option" aria-selected={i === hi} onMouseDown={e => { e.preventDefault(); onPick(it); setFocus(false); }}
              className={cx("block w-full px-3 py-1.5 text-left text-sm", i === hi ? "bg-brand-50" : "hover:bg-slate-50")}>
              <div className="font-medium">{it.name}</div>
              <div className="text-xs text-ink-500">{[it.hsn && `SAC/HSN ${it.hsn}`, n(it.rate) ? inr(it.rate) + (it.unit ? ` / ${it.unit}` : "") : "", `GST ${n(it.gst_percent)}%`].filter(Boolean).join(" · ")}</div>
            </button>
          ))}
        </div>, document.body
      )}
    </div>
  );
}

function siteText(p: Row) { return [p.name, p.site_address].filter(Boolean).join("\n"); }

// ---------------- Payment received ----------------
/** Mounted only while open, so a closed form loads nothing. */
export function CustomerPaymentForm(props: Parameters<typeof CustomerPaymentFormInner>[0]) { return props.open ? <CustomerPaymentFormInner {...props} /> : null; }
function CustomerPaymentFormInner({ open, onClose, initial, customerId, invoiceId, projectId }: Base & { initial?: Row | null; customerId?: string; invoiceId?: string; projectId?: string }) {
  const nav = useNavigate();
  const customers = useCustomers();
  const projects = useProjects();
  const [f, setF] = useState<Row>({});
  const [tdsOn, setTdsOn] = useState(false);
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  const [own, setOwn] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!open) return;
    const proj = (projects.data ?? []).find(p => p.id === projectId);
    const blank = { customer_id: customerId ?? proj?.client_id ?? "", txn_date: todayISO(), amount: "", tds_amount: "", account_id: "", mode: "neft", reference: "", description: "", project_id: projectId ?? "" };
    setAlloc({}); setOwn({});
    if (initial?.id) {
      setF({ ...blank, customer_id: initial.party_id ?? "", txn_date: initial.txn_date, amount: String(n(initial.amount)), tds_amount: n(initial.tds_amount) ? String(n(initial.tds_amount)) : "",
        account_id: initial.account_id, mode: initial.mode, reference: initial.reference ?? "", description: initial.description ?? "", project_id: initial.project_id ?? "" });
      setTdsOn(n(initial.tds_amount) > 0);
      fetchAll("invoice_payments", { eq: { transaction_id: initial.id } }).then(rows => {
        const o: Record<string, number> = {}; const a: Record<string, string> = {};
        for (const r of rows) { o[r.invoice_id] = (o[r.invoice_id] ?? 0) + n(r.amount); a[r.invoice_id] = String(o[r.invoice_id]); }
        setOwn(o); setAlloc(a);
      });
    } else { setF(blank); setTdsOn(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initial]);
  const invs = useList("v_sales_docs", { select: "id,doc_no,doc_date,due_date,total,paid,status,display_status,project_code,is_void",
    eq: { doc_type: "invoice", customer_id: f.customer_id || undefined }, order: [{ col: "doc_date" }, { col: "doc_no" }], enabled: open && !!f.customer_id });
  const open_ = useMemo(() => (invs.data ?? []).filter(i => !i.is_void).map(i => ({ ...i, due: r2(n(i.total) - n(i.paid) + (own[i.id] ?? 0)) }) as Row)
    .filter(i => i.due > 0.001 || own[i.id]), [invs.data, own]);
  // preselect the invoice we came from
  useEffect(() => {
    if (!open || initial?.id || !invoiceId) return;
    const i = open_.find(x => x.id === invoiceId);
    if (i && !alloc[invoiceId]) { setAlloc({ [invoiceId]: String(i.due) }); setF(x => ({ ...x, amount: x.amount || String(i.due) })); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, invoiceId, open_.length]);
  const amount = n(f.amount), tds = tdsOn ? n(f.tds_amount) : 0;
  const used = r2(Object.entries(alloc).reduce((s, [id, v]) => open_.some(i => i.id === id) ? s + n(v) : s, 0));
  const excess = r2(amount + tds - used);
  const bad = open_.find(i => n(alloc[i.id]) > i.due + 0.001);
  const autoApply = () => {
    let left = amount + tds; const a: Record<string, string> = {};
    for (const i of open_) { if (left <= 0) break; const x = Math.min(left, i.due); a[i.id] = String(r2(x)); left = r2(left - x); }
    setAlloc(a);
  };
  const save = useAction(() => rpc<string>("save_customer_payment", { p_id: initial?.id ?? null, p: {
    ...clean({ customer_id: f.customer_id, txn_date: f.txn_date, account_id: f.account_id, mode: f.mode, reference: f.reference, description: f.description, project_id: f.project_id }),
    amount, tds_amount: tds,
    allocations: Object.entries(alloc).filter(([id, v]) => n(v) > 0 && open_.some(i => i.id === id)).map(([invoice_id, v]) => ({ invoice_id, amount: n(v) })),
  } }), initial ? "Payment updated" : "Payment recorded");
  const ok = f.customer_id && f.account_id && amount > 0 && excess >= -0.001 && !bad;
  const custOpts = (customers.data ?? []).filter(c => c.active || c.id === f.customer_id).map(c => ({ value: c.id, label: c.name }));
  return (
    <Modal open={open} onClose={onClose} width="max-w-4xl" title={initial ? `Edit payment ${initial.txn_no}` : "Record Payment"}
      footer={<>
        <button className="btn-secondary" type="button" onClick={onClose}>Cancel</button>
        <button className="btn-primary" type="submit" form="pform" disabled={!ok || save.isPending}>{save.isPending && <Spinner className="text-white" />}Save as Paid</button>
      </>}>
      <form id="pform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: id => { onClose(); nav(`/sales?tab=payments&id=${id}`); } }); }} className="space-y-4">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
          <Field label="Customer name" required className="col-span-2 md:col-span-1">
            <SearchSelect ariaLabel="Customer" value={f.customer_id ?? ""} options={custOpts} placeholder="Select customer" onChange={v => { setF({ ...f, customer_id: v }); setAlloc({}); setOwn({}); }} />
          </Field>
          <Field label="Amount received" required><MoneyInput value={f.amount ?? ""} onChange={v => setF({ ...f, amount: v })} /></Field>
          <Field label="Payment date" required><Input type="date" value={f.txn_date ?? ""} onChange={e => setF({ ...f, txn_date: e.target.value })} /></Field>
          <Field label="Deposit to" required><AccountSelect value={f.account_id ?? ""} onChange={v => setF({ ...f, account_id: v })} placeholder="Bank / petty cash" /></Field>
          <Field label="Payment mode"><ModeSelect value={f.mode ?? "neft"} onChange={v => setF({ ...f, mode: v })} /></Field>
          <Field label="Reference# (UTR / cheque no.)"><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
          <Field label="Tax deducted?" hint="TDS the customer kept and paid to the government on your behalf">
            <div className="flex items-center gap-4 pt-2 text-sm">
              <label className="flex items-center gap-1.5"><input type="radio" checked={!tdsOn} onChange={() => setTdsOn(false)} /> No tax deducted</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={tdsOn} onChange={() => setTdsOn(true)} /> Yes, TDS</label>
            </div>
          </Field>
          {tdsOn && <Field label="TDS amount"><MoneyInput value={f.tds_amount ?? ""} onChange={v => setF({ ...f, tds_amount: v })} /></Field>}
          <Field label="Project (for advances)" hint="Filled automatically from the invoices paid"><ProjectSelect includeOffice={false} value={f.project_id ?? ""} onChange={v => setF({ ...f, project_id: v })} placeholder="From invoices" /></Field>
          <Field label="Notes" className="col-span-2 md:col-span-3"><Input value={f.description ?? ""} onChange={e => setF({ ...f, description: e.target.value })} placeholder="e.g. 2nd stage payment" /></Field>
        </div>
        <div className="rounded-lg border border-slate-200">
          <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-2">
            <span className="text-sm font-semibold">Unpaid invoices</span>
            {open_.length > 0 && <div className="flex gap-3 text-xs"><button type="button" className="text-brand-600 hover:underline" onClick={autoApply} disabled={amount + tds <= 0}>Apply oldest first</button>
              <button type="button" className="text-ink-500 hover:underline" onClick={() => setAlloc({})}>Clear applied amount</button></div>}
          </div>
          {!f.customer_id ? <div className="px-4 py-6 text-center text-sm text-ink-500">Choose a customer to see their unpaid invoices.</div>
          : open_.length === 0 ? <div className="px-4 py-6 text-center text-sm text-ink-500">No unpaid invoices. The whole amount is saved as the customer's credit (advance) and can be applied to invoices later.</div> : (
            <table className="w-full text-sm">
              <thead><tr><th className="th">Date</th><th className="th">Invoice#</th><th className="th">Project</th><th className="th text-right">Invoice amount</th><th className="th text-right">Amount due</th><th className="th w-44 text-right">Payment</th></tr></thead>
              <tbody>{open_.map(i => (
                <tr key={i.id} className="border-t border-slate-100">
                  <td className="px-4 py-2">{fmtDate(i.doc_date)}<div className="text-xs text-ink-400">Due {fmtDate(i.due_date)}</div></td>
                  <td className="px-4 py-2 font-medium">{i.doc_no} {i.status === "draft" && <Badge>Draft</Badge>}</td>
                  <td className="px-4 py-2 text-ink-500">{i.project_code ?? ""}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{inr(i.total)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{inr(i.due)}</td>
                  <td className="px-2 py-1.5"><MoneyInput aria-label={`Pay ${i.doc_no}`} value={alloc[i.id] ?? ""} onChange={v => setAlloc({ ...alloc, [i.id]: v })} />
                    <button type="button" className="mt-0.5 text-xs text-brand-600 hover:underline" onClick={() => setAlloc({ ...alloc, [i.id]: String(i.due) })}>Pay in full</button></td>
                </tr>))}
              </tbody>
            </table>
          )}
          <div className="flex justify-end border-t border-slate-100 p-3">
            <div className="w-80 space-y-1 text-sm">
              <div className="flex justify-between"><span className="text-ink-500">Amount received</span><span className="tabular-nums">{inr(amount)}</span></div>
              {tdsOn && <div className="flex justify-between"><span className="text-ink-500">TDS deducted</span><span className="tabular-nums">{inr(tds)}</span></div>}
              <div className="flex justify-between"><span className="text-ink-500">Amount used for payments</span><span className="tabular-nums">{inr(used)}</span></div>
              <div className={cx("flex justify-between border-t border-slate-200 pt-1 font-semibold", excess < -0.001 && "text-red-600")}>
                <span>{excess < -0.001 ? "Applied more than received" : "Amount in excess (credit)"}</span><span className="tabular-nums">{inr(excess)}</span></div>
              {bad && <div className="text-xs text-red-600">{bad.doc_no}: more than the amount due.</div>}
            </div>
          </div>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- Apply credits (advance / excess payment) ----------------
/** Mounted only while open, so a closed form loads nothing. */
export function InvoiceCreditForm(props: Parameters<typeof InvoiceCreditFormInner>[0]) { return props.open ? <InvoiceCreditFormInner {...props} /> : null; }
function InvoiceCreditFormInner({ open, onClose, invoice, txn }: Base & { invoice?: Row | null; txn?: Row | null }) {
  const customerId = invoice?.customer_id ?? txn?.party_id;
  const credits = useList("v_transactions", { select: "id,txn_no,txn_date,amount,tds_amount,unapplied,reference,is_void", eq: { category: "client_receipt", party_id: customerId },
    order: [{ col: "txn_date" }], enabled: open && !!customerId && !!invoice });
  const invs = useList("v_sales_docs", { select: "id,doc_no,doc_date,total,paid,balance_due,status,is_void", eq: { doc_type: "invoice", customer_id: customerId },
    order: [{ col: "doc_date" }], enabled: open && !!customerId && !!txn });
  const [a, setA] = useState<Record<string, string>>({});
  useEffect(() => { if (open) setA({}); }, [open]);
  const avail = (credits.data ?? []).filter(c => !c.is_void && n(c.unapplied) > 0.001);
  const due = invoice ? r2(n(invoice.total) - n(invoice.paid)) : 0;
  const openInv = (invs.data ?? []).filter(i => !i.is_void && n(i.total) - n(i.paid) > 0.001);
  const sum = r2(Object.values(a).reduce((s, v) => s + n(v), 0));
  const over = invoice ? sum > due + 0.001 || avail.some(c => n(a[c.id]) > n(c.unapplied) + 0.001)
    : sum > n(txn?.unapplied) + 0.001 || openInv.some(i => n(a[i.id]) > n(i.total) - n(i.paid) + 0.001);
  const save = useAction(async () => {
    if (invoice) {
      for (const [tid, v] of Object.entries(a)) if (n(v) > 0) await rpc("apply_invoice_credit", { p_txn: tid, p_allocations: [{ invoice_id: invoice.id, amount: n(v) }] });
    } else {
      await rpc("apply_invoice_credit", { p_txn: txn!.id, p_allocations: Object.entries(a).filter(([, v]) => n(v) > 0).map(([invoice_id, v]) => ({ invoice_id, amount: n(v) })) });
    }
  }, "Credits applied");
  return (
    <Modal open={open} onClose={onClose} width="max-w-2xl" title={invoice ? `Apply credits to ${invoice.doc_no}` : `Apply ${txn?.txn_no} to invoices`}
      footer={<>
        <button className="btn-secondary" type="button" onClick={onClose}>Cancel</button>
        <button className="btn-primary" type="button" disabled={sum <= 0 || over || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>{save.isPending && <Spinner className="text-white" />}Apply credits</button>
      </>}>
      {invoice ? <>
        <div className="mb-3 text-sm text-ink-600">Invoice balance due: <b>{inr(due)}</b></div>
        {avail.length === 0 ? <div className="py-6 text-center text-sm text-ink-500">This customer has no unused credits.</div> : (
          <table className="w-full text-sm"><thead><tr><th className="th">Payment</th><th className="th">Date</th><th className="th text-right">Credit available</th><th className="th w-44 text-right">Amount to apply</th></tr></thead>
            <tbody>{avail.map(c => <tr key={c.id} className="border-t border-slate-100"><td className="px-4 py-2 font-medium">{c.txn_no}{c.reference ? <span className="ml-1 text-xs text-ink-400">{c.reference}</span> : null}</td><td className="px-4 py-2">{fmtDate(c.txn_date)}</td>
              <td className="px-4 py-2 text-right tabular-nums">{inr(c.unapplied)}</td><td className="px-2 py-1.5"><MoneyInput aria-label={`Apply ${c.txn_no}`} value={a[c.id] ?? ""} onChange={v => setA({ ...a, [c.id]: v })} /></td></tr>)}</tbody></table>
        )}
      </> : <>
        <div className="mb-3 text-sm text-ink-600">Unused amount on {txn?.txn_no}: <b>{inr(txn?.unapplied)}</b></div>
        {openInv.length === 0 ? <div className="py-6 text-center text-sm text-ink-500">No unpaid invoices for this customer.</div> : (
          <table className="w-full text-sm"><thead><tr><th className="th">Invoice</th><th className="th">Date</th><th className="th text-right">Amount due</th><th className="th w-44 text-right">Amount to apply</th></tr></thead>
            <tbody>{openInv.map(i => <tr key={i.id} className="border-t border-slate-100"><td className="px-4 py-2 font-medium">{i.doc_no} {i.status === "draft" && <Badge>Draft</Badge>}</td><td className="px-4 py-2">{fmtDate(i.doc_date)}</td>
              <td className="px-4 py-2 text-right tabular-nums">{inr(n(i.total) - n(i.paid))}</td><td className="px-2 py-1.5"><MoneyInput aria-label={`Apply to ${i.doc_no}`} value={a[i.id] ?? ""} onChange={v => setA({ ...a, [i.id]: v })} /></td></tr>)}</tbody></table>
        )}
      </>}
      <div className={cx("mt-3 text-right text-sm", over && "text-red-600")}>Applying {inr(sum)}{over ? " — more than allowed" : ""}</div>
    </Modal>
  );
}

// ---------------- Item (goods / service you sell) ----------------
/** Mounted only while open, so a closed form loads nothing. */
export function SalesItemForm(props: Parameters<typeof SalesItemFormInner>[0]) { return props.open ? <SalesItemFormInner {...props} /> : null; }
function SalesItemFormInner({ open, onClose, initial }: Base & { initial?: Row | null }) {
  const [f, setF] = useState<Row>({});
  useEffect(() => { if (open) setF(initial ? { ...initial, rate: String(n(initial.rate)), gst_percent: String(n(initial.gst_percent)) } : { name: "", item_type: "service", unit: "", rate: "", hsn: "", gst_percent: "18", description: "", active: true }); }, [open, initial]);
  const save = useAction(async () => {
    const v = clean({ name: f.name.trim(), item_type: f.item_type, unit: f.unit, rate: n(f.rate), hsn: f.hsn?.trim(), gst_percent: n(f.gst_percent), description: f.description, active: f.active });
    if (initial?.id) await updateRow("sales_items", initial.id, v); else await insertRow("sales_items", v);
  }, initial ? "Item updated" : "Item added");
  return (
    <Modal open={open} onClose={onClose} title={initial ? `Edit ${initial.name}` : "New Item"}
      footer={<><button className="btn-secondary" type="button" onClick={onClose}>Cancel</button>
        <button className="btn-primary" type="submit" form="iform" disabled={!f.name?.trim() || save.isPending}>{save.isPending && <Spinner className="text-white" />}Save</button></>}>
      <form id="iform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="grid grid-cols-2 gap-4">
        <Field label="Type" className="col-span-2"><div className="flex gap-5 pt-1 text-sm">
          {[["goods", "Goods"], ["service", "Service"]].map(([k, l]) => <label key={k} className="flex items-center gap-1.5"><input type="radio" checked={f.item_type === k} onChange={() => setF({ ...f, item_type: k })} />{l}</label>)}
        </div></Field>
        <Field label="Name" required className="col-span-2"><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} placeholder="e.g. Interior painting" /></Field>
        <Field label="Unit"><Input value={f.unit ?? ""} onChange={e => setF({ ...f, unit: e.target.value })} placeholder="sqft, nos, lumpsum…" /></Field>
        <Field label={f.item_type === "goods" ? "HSN code" : "SAC code"}><Input value={f.hsn ?? ""} onChange={e => setF({ ...f, hsn: e.target.value })} placeholder={f.item_type === "goods" ? "e.g. 3208" : "e.g. 995472"} /></Field>
        <Field label="Selling price"><MoneyInput value={f.rate ?? ""} onChange={v => setF({ ...f, rate: v })} /></Field>
        <Field label="GST rate"><Select value={f.gst_percent ?? "18"} onChange={e => setF({ ...f, gst_percent: e.target.value })}>
          {GST_RATES.map(g => <option key={g} value={g}>{g === "0" ? "No GST / exempt (0%)" : `GST ${g}%`}</option>)}</Select></Field>
        <Field label="Description" className="col-span-2"><Textarea rows={3} value={f.description ?? ""} onChange={e => setF({ ...f, description: e.target.value })} placeholder="Printed under the item on quotes and invoices" /></Field>
        {initial && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f.active} onChange={e => setF({ ...f, active: e.target.checked })} /> Active</label>}
      </form>
    </Modal>
  );
}
