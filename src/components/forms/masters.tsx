import { useEffect, useState } from "react";
import { Modal, Field, Input, Textarea, MoneyInput, Select, Spinner } from "../ui";
import { PartySelect, TeamSelect, ProjectSelect, UnitSelect, EmployeeSelect, useProjects, projectLabel } from "../pickers";
import { useAction, useList, insertRow, updateRow, upsertRow, fetchAll, clean, type Row } from "@/lib/data";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { can } from "@/lib/perms";
import { n, todayISO, inr, fmtDate } from "@/lib/format";
import { GST_TREATMENT, PAYMENT_TERMS, STATES, gstinProblem, stateFromGstin, stateLabel } from "@/lib/sales";
import { useCompanyState } from "../gst";

interface Base { open: boolean; onClose: () => void; initial?: Row }
function Footer({ onClose, busy, disabled }: { onClose: () => void; busy?: boolean; disabled?: boolean }) {
  return <>
    <button className="btn-secondary" onClick={onClose} type="button">Cancel</button>
    <button className="btn-primary" type="submit" form="xform" disabled={busy || disabled}>{busy && <Spinner className="text-white" />}Save</button>
  </>;
}

export function ProjectForm({ open, onClose, initial }: Base) {
  const { role } = useAuth();
  const [f, setF] = useState<Row>({});
  useEffect(() => {
    if (!open) return;
    const blank = { code: "", name: "", client_id: "", kind: "site", status: "active", site_address: "", start_date: todayISO(), end_date: "", progress: "0", notes: "", contract_value: "" };
    if (initial?.id) {
      setF({ ...blank, ...initial, progress: String(initial.progress ?? 0) });
      if (can.money(role)) supabase.from("project_financials").select("contract_value").eq("project_id", initial.id).maybeSingle()
        .then(({ data }) => setF(x => ({ ...x, contract_value: data ? String((data as Row).contract_value) : "" })));
    } else setF(blank);
  }, [open, initial, role]);
  const save = useAction(async () => {
    const v = clean({ code: f.code.trim(), name: f.name.trim(), client_id: f.client_id, kind: f.kind, status: f.status, site_address: f.site_address, start_date: f.start_date, end_date: f.end_date, progress: Math.min(100, Math.max(0, n(f.progress))), notes: f.notes });
    let id = initial?.id as string | undefined;
    if (id) await updateRow("projects", id, v); else id = (await insertRow("projects", v)).id;
    if (can.money(role)) await upsertRow("project_financials", { project_id: id, contract_value: n(f.contract_value) }, "project_id");
  }, initial ? "Project updated" : "Project created");
  const ok = f.code?.trim() && f.name?.trim();
  return (
    <Modal open={open} onClose={onClose} title={initial ? `Edit ${initial.code}` : "New project"} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} />}>
      <form id="xform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="grid grid-cols-2 gap-4">
        <Field label="Project code" required hint="Short unique code, e.g. HSR-VILLA-07"><Input value={f.code ?? ""} onChange={e => setF({ ...f, code: e.target.value.toUpperCase() })} /></Field>
        <Field label="Project name" required><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Client"><PartySelect type="client" value={f.client_id ?? ""} onChange={v => setF({ ...f, client_id: v })} /></Field>
        {can.money(role) && <Field label="Contract value" hint="Base value. Add quotations/variations on the project page."><MoneyInput value={f.contract_value ?? ""} onChange={v => setF({ ...f, contract_value: v })} /></Field>}
        <Field label="Type"><Select value={f.kind} onChange={e => setF({ ...f, kind: e.target.value })}><option value="site">Construction site</option><option value="office">Office / yard (no P&L)</option></Select></Field>
        <Field label="Status"><Select value={f.status} onChange={e => setF({ ...f, status: e.target.value })}><option value="planning">Planning</option><option value="active">Active</option><option value="on_hold">On hold</option><option value="completed">Completed</option></Select></Field>
        <Field label="Start date"><Input type="date" value={f.start_date ?? ""} onChange={e => setF({ ...f, start_date: e.target.value })} /></Field>
        <Field label="Target completion"><Input type="date" value={f.end_date ?? ""} onChange={e => setF({ ...f, end_date: e.target.value })} /></Field>
        <Field label="Progress %"><Input type="number" min="0" max="100" value={f.progress ?? "0"} onChange={e => setF({ ...f, progress: e.target.value })} /></Field>
        <Field label="Site address"><Input value={f.site_address ?? ""} onChange={e => setF({ ...f, site_address: e.target.value })} /></Field>
        <Field label="Notes" className="col-span-2"><Textarea value={f.notes ?? ""} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
      </form>
    </Modal>
  );
}

export function PartyForm({ open, onClose, initial, type = "supplier", onSaved }: Base & { type?: "client" | "supplier" | "contractor"; onSaved?: (id: string) => void }) {
  const [f, setF] = useState<Row>({});
  const companyState = useCompanyState();
  useEffect(() => {
    if (open) setF(initial ? { ...initial } : { type, name: "", code: "", contact_person: "", phone: "", email: "", gstin: "", address: "", notes: "", active: true,
      customer_kind: "business", gst_treatment: "registered", place_of_supply: "", pan: "", payment_terms: "due_on_receipt", shipping_address: "" });
  }, [open, initial, type]);
  const isClient = f.type === "client";
  const save = useAction(async () => {
    const base = { type: f.type, name: f.name.trim(), code: f.code, contact_person: f.contact_person, phone: f.phone, email: f.email, gstin: f.gstin?.trim().toUpperCase(), address: f.address, notes: f.notes, active: f.active };
    const extra = isClient ? { customer_kind: f.customer_kind || "business", gst_treatment: f.gst_treatment || null, place_of_supply: f.place_of_supply || stateFromGstin(f.gstin) || companyState,
      pan: f.pan?.toUpperCase(), payment_terms: f.payment_terms || "due_on_receipt", shipping_address: f.shipping_address } : {};
    const v = clean({ ...base, ...extra });
    if (initial?.id) { await updateRow("parties", initial.id, v); return initial.id as string; }
    return (await insertRow("parties", v)).id as string;
  }, "Saved");
  const label = f.type === "client" ? "customer" : f.type === "contractor" ? "contractor" : "supplier";
  const setGstin = (g: string) => {
    const up = g.toUpperCase();
    const st = stateFromGstin(up);
    setF({ ...f, gstin: up, ...(st ? { place_of_supply: st } : {}), ...(up.length >= 12 && !f.pan ? { pan: up.slice(2, 12) } : {}) });
  };
  const gstinBad = gstinProblem(f.gstin);
  return (
    <Modal open={open} onClose={onClose} width={isClient ? "max-w-3xl" : "max-w-2xl"} title={initial ? `Edit ${initial.name}` : `New ${label}`} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!f.name?.trim() || !!gstinBad} />}>
      <form id="xform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: id => { onSaved?.(id); onClose(); } }); }} className="grid grid-cols-2 gap-4">
        {isClient && <Field label="Customer type" className="col-span-2"><div className="flex gap-5 pt-1 text-sm">
          {[["business", "Business"], ["individual", "Individual"]].map(([k, l]) => <label key={k} className="flex items-center gap-1.5"><input type="radio" checked={f.customer_kind === k} onChange={() => setF({ ...f, customer_kind: k })} />{l}</label>)}
        </div></Field>}
        <Field label={isClient ? "Customer display name" : "Name"} required className="col-span-2"><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} placeholder={isClient ? "e.g. M/S. Embassy Pristine" : ""} /></Field>
        {!initial && <Field label="Type"><Select value={f.type} onChange={e => setF({ ...f, type: e.target.value })}><option value="supplier">Supplier</option><option value="contractor">Contractor</option><option value="client">Customer (client)</option></Select></Field>}
        <Field label="Contact person"><Input value={f.contact_person ?? ""} onChange={e => setF({ ...f, contact_person: e.target.value })} /></Field>
        <Field label="Phone"><Input value={f.phone ?? ""} onChange={e => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="Email"><Input type="email" value={f.email ?? ""} onChange={e => setF({ ...f, email: e.target.value })} /></Field>
        {isClient && <Field label="GST treatment"><Select value={f.gst_treatment ?? ""} onChange={e => setF({ ...f, gst_treatment: e.target.value })}>
          <option value="">Select</option>{GST_TREATMENT.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></Field>}
        <Field label="GSTIN" error={gstinBad}><Input value={f.gstin ?? ""} maxLength={15} onChange={e => isClient ? setGstin(e.target.value) : setF({ ...f, gstin: e.target.value })} /></Field>
        {isClient && <>
          <Field label="Place of supply" hint="Filled from the GSTIN. Other state → IGST on invoices"><Select value={f.place_of_supply || ""} onChange={e => setF({ ...f, place_of_supply: e.target.value })}>
            <option value="">{stateLabel(companyState)} (same as company)</option>{STATES.map(([c, nm]) => <option key={c} value={c}>[{c}] {nm}</option>)}</Select></Field>
          <Field label="PAN"><Input value={f.pan ?? ""} maxLength={10} onChange={e => setF({ ...f, pan: e.target.value.toUpperCase() })} /></Field>
          <Field label="Payment terms"><Select value={f.payment_terms ?? "due_on_receipt"} onChange={e => setF({ ...f, payment_terms: e.target.value })}>
            {PAYMENT_TERMS.filter(([k]) => k !== "custom").map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></Field>
        </>}
        <Field label="Code"><Input value={f.code ?? ""} onChange={e => setF({ ...f, code: e.target.value })} /></Field>
        <Field label={isClient ? "Billing address" : "Address"} className={isClient ? "" : "col-span-2"}><Textarea rows={isClient ? 4 : 2} value={f.address ?? ""} onChange={e => setF({ ...f, address: e.target.value })} /></Field>
        {isClient && <Field label="Shipping address" hint="Site address printed as Ship To. Leave empty to use the project's site."><Textarea rows={4} value={f.shipping_address ?? ""} onChange={e => setF({ ...f, shipping_address: e.target.value })} />
          <button type="button" className="mt-1 text-xs text-brand-600 hover:underline" onClick={() => setF({ ...f, shipping_address: f.address ?? "" })}>Copy billing address</button></Field>}
        <Field label="Notes" className="col-span-2"><Input value={f.notes ?? ""} onChange={e => setF({ ...f, notes: e.target.value })} placeholder={isClient ? "Remarks (not printed)" : "Bank details, payment terms…"} /></Field>
        {initial && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f.active} onChange={e => setF({ ...f, active: e.target.checked })} /> Active</label>}
      </form>
    </Modal>
  );
}

export function EmployeeForm({ open, onClose, initial }: Base) {
  const { role } = useAuth();
  const fin = can.money(role);
  const [f, setF] = useState<Row>({});
  const [p, setP] = useState<Row>({});
  const [rates, setRates] = useState<Row[]>([]);
  const [ob, setOb] = useState<Row>({});
  const [ob0, setOb0] = useState<Row | null>(null);
  useEffect(() => {
    if (!open) return;
    setOb({ opening_balance: "", opening_advance: "", opening_date: "", note: "" }); setOb0(null);
    if (initial?.id && fin) supabase.from("employee_openings").select("*").eq("employee_id", initial.id).maybeSingle().then(({ data }) => {
      if (data) { const d = data as Row; setOb0(d); setOb({ opening_balance: n(d.opening_balance) ? String(d.opening_balance) : "", opening_advance: n(d.opening_advance) ? String(d.opening_advance) : "", opening_date: d.opening_date ?? "", note: d.note ?? "" }); }
    });
    setF(initial ?? { code: "", name: "", phone: "", team_id: "", designation: "", staff_type: "labour", wage_type: "daily", joined_on: todayISO(), active: true, rate: "", rate_from: todayISO() });
    setP({}); setRates([]);
    if (initial?.id && fin) {
      supabase.from("employee_private").select("*").eq("employee_id", initial.id).maybeSingle().then(({ data }) => setP((data as Row) ?? {}));
      fetchAll("employee_rates", { eq: { employee_id: initial.id }, order: [{ col: "effective_from", asc: false }] }).then(setRates);
    }
    if (initial?.id) setF((x: Row) => ({ ...x, rate: "", rate_from: todayISO() }));
  }, [open, initial, fin]);
  const save = useAction(async () => {
    const v = clean({ code: f.code.trim(), name: f.name.trim(), phone: f.phone, team_id: f.team_id, designation: f.designation, staff_type: f.staff_type, wage_type: f.wage_type, joined_on: f.joined_on, active: f.active });
    let id = initial?.id as string | undefined;
    if (id) await updateRow("employees", id, v); else id = (await insertRow("employees", v)).id;
    if (fin && n(f.rate) > 0) await upsertRow("employee_rates", { employee_id: id, rate: n(f.rate), effective_from: f.rate_from || todayISO() }, "employee_id,effective_from");
    // opening balance: saved when entered, or when an existing one is changed (set both to 0 to clear it)
    if (fin && (ob0 || n(ob.opening_balance) > 0 || n(ob.opening_advance) > 0))
      await upsertRow("employee_openings", { employee_id: id, opening_balance: n(ob.opening_balance), opening_advance: n(ob.opening_advance), opening_date: ob.opening_date || ob0?.opening_date || todayISO(), note: ob.note || null }, "employee_id");
    if (fin && Object.keys(p).length) await upsertRow("employee_private", clean({ employee_id: id, aadhaar: p.aadhaar, bank_name: p.bank_name, bank_account: p.bank_account, ifsc: p.ifsc, pf_no: p.pf_no, esic_no: p.esic_no, address: p.address, emergency_contact: p.emergency_contact }), "employee_id");
  }, initial ? "Worker updated" : "Worker added");
  const obNeedsDate = (n(ob.opening_balance) > 0 || n(ob.opening_advance) > 0) && !ob.opening_date;
  const ok = f.code?.trim() && f.name?.trim() && (!fin || initial?.id || n(f.rate) > 0) && !obNeedsDate;
  return (
    <Modal open={open} onClose={onClose} width="max-w-3xl" title={initial ? `Edit ${initial.name}` : "New worker / staff"} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!ok} />}>
      <form id="xform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="space-y-5">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
          <Field label="Code" required><Input value={f.code ?? ""} onChange={e => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="L-001" /></Field>
          <Field label="Name" required className="md:col-span-2"><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Phone"><Input value={f.phone ?? ""} onChange={e => setF({ ...f, phone: e.target.value })} /></Field>
          <Field label="Team"><TeamSelect value={f.team_id ?? ""} onChange={v => setF({ ...f, team_id: v })} placeholder="No team" /></Field>
          <Field label="Designation"><Input value={f.designation ?? ""} onChange={e => setF({ ...f, designation: e.target.value })} placeholder="Mason / Helper / Engineer" /></Field>
          <Field label="Staff type"><Select value={f.staff_type} onChange={e => setF({ ...f, staff_type: e.target.value })}><option value="labour">Labour</option><option value="staff">Staff</option></Select></Field>
          <Field label="Paid" hint={f.wage_type === "monthly" ? (initial && initial.wage_type !== "monthly" ? "Switching to salary: pay already earned from attendance is carried into monthly salary slips, and they move to Attendance → Office salary." : "Office staff: full monthly salary from Attendance → Office salary, not in the wage run.") : undefined}>
            <Select value={f.wage_type} onChange={e => setF({ ...f, wage_type: e.target.value })}><option value="daily">Daily wage</option><option value="monthly">Monthly salary</option></Select></Field>
          <Field label="Joined on"><Input type="date" value={f.joined_on ?? ""} onChange={e => setF({ ...f, joined_on: e.target.value })} /></Field>
          {initial && <label className="flex items-center gap-2 pt-6 text-sm"><input type="checkbox" checked={!!f.active} onChange={e => setF({ ...f, active: e.target.checked })} /> Active</label>}
        </div>
        {fin && (
          <div className="rounded-lg border border-slate-200 p-4">
            <div className="mb-3 text-sm font-semibold text-ink-700">Wage rate</div>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              <Field label={f.wage_type === "monthly" ? (initial ? "New monthly salary" : "Monthly salary") : (initial ? "New daily rate" : "Daily rate")} required={!initial}
                hint={initial ? "Leave empty to keep the current rate" : undefined}><MoneyInput value={f.rate ?? ""} onChange={v => setF({ ...f, rate: v })} /></Field>
              <Field label="Effective from" hint="Past attendance keeps the old rate"><Input type="date" value={f.rate_from ?? ""} onChange={e => setF({ ...f, rate_from: e.target.value })} /></Field>
            </div>
            {rates.length > 0 && (
              <div className="mt-3 text-sm">
                <div className="mb-1 text-xs font-medium uppercase text-ink-400">Rate history</div>
                {rates.map(r => <div key={r.id} className="flex justify-between border-t border-slate-100 py-1"><span>{fmtDate(r.effective_from)}</span><span className="tabular-nums">{inr(r.rate)}</span></div>)}
              </div>
            )}
          </div>
        )}
        {fin && (
          <div className="rounded-lg border border-slate-200 p-4">
            <div className="mb-1 text-sm font-semibold text-ink-700">Opening balance <span className="font-normal text-ink-500">(only for money from before you started using this app)</span></div>
            <div className="mb-3 text-xs text-ink-500">Balance = opening owed − opening advance + earned + allowances − deductions − advances − paid. Leave empty if the worker starts fresh.</div>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <Field label="Wages we owe him" hint="Unpaid wages on that date"><MoneyInput value={ob.opening_balance ?? ""} onChange={v => setOb({ ...ob, opening_balance: v })} /></Field>
              <Field label="Advance he holds" hint="Still to recover on that date"><MoneyInput value={ob.opening_advance ?? ""} onChange={v => setOb({ ...ob, opening_advance: v })} /></Field>
              <Field label="As on date" required={n(ob.opening_balance) > 0 || n(ob.opening_advance) > 0} error={obNeedsDate ? "Enter the date these figures were true on" : undefined}>
                <Input type="date" max={todayISO()} value={ob.opening_date ?? ""} onChange={e => setOb({ ...ob, opening_date: e.target.value })} /></Field>
              <Field label="Note"><Input value={ob.note ?? ""} onChange={e => setOb({ ...ob, note: e.target.value })} placeholder="e.g. from old register" /></Field>
            </div>
          </div>
        )}
        {fin && (
          <details className="rounded-lg border border-slate-200 p-4" open={!!initial && Object.keys(p).length > 1}>
            <summary className="cursor-pointer text-sm font-semibold text-ink-700">ID & bank details (visible to MD / Accountant only)</summary>
            <div className="mt-3 grid grid-cols-2 gap-4 md:grid-cols-3">
              <Field label="Aadhaar"><Input value={p.aadhaar ?? ""} onChange={e => setP({ ...p, aadhaar: e.target.value })} /></Field>
              <Field label="Bank name"><Input value={p.bank_name ?? ""} onChange={e => setP({ ...p, bank_name: e.target.value })} /></Field>
              <Field label="Account no."><Input value={p.bank_account ?? ""} onChange={e => setP({ ...p, bank_account: e.target.value })} /></Field>
              <Field label="IFSC"><Input value={p.ifsc ?? ""} onChange={e => setP({ ...p, ifsc: e.target.value.toUpperCase() })} /></Field>
              <Field label="PF no."><Input value={p.pf_no ?? ""} onChange={e => setP({ ...p, pf_no: e.target.value })} /></Field>
              <Field label="ESIC no."><Input value={p.esic_no ?? ""} onChange={e => setP({ ...p, esic_no: e.target.value })} /></Field>
              <Field label="Address" className="md:col-span-2"><Input value={p.address ?? ""} onChange={e => setP({ ...p, address: e.target.value })} /></Field>
              <Field label="Emergency contact"><Input value={p.emergency_contact ?? ""} onChange={e => setP({ ...p, emergency_contact: e.target.value })} /></Field>
            </div>
          </details>
        )}
      </form>
    </Modal>
  );
}

export function TeamForm({ open, onClose, initial }: Base) {
  const [f, setF] = useState<Row>({});
  useEffect(() => { if (open) setF(initial ?? { name: "", leader_id: "", notes: "", active: true }); }, [open, initial]);
  const save = useAction(async () => {
    const v = clean({ name: f.name.trim(), leader_id: f.leader_id, notes: f.notes, active: f.active });
    if (initial?.id) await updateRow("teams", initial.id, v); else await insertRow("teams", v);
  }, "Team saved");
  return (
    <Modal open={open} onClose={onClose} width="max-w-lg" title={initial ? `Edit ${initial.name}` : "New team"} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!f.name?.trim()} />}>
      <form id="xform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="space-y-4">
        <Field label="Team name" required><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} placeholder="e.g. Murugan Mason Team" /></Field>
        <Field label="Team leader"><EmployeeSelect value={f.leader_id ?? ""} onChange={v => setF({ ...f, leader_id: v })} placeholder="—" teamId={initial?.id} /></Field>
        <Field label="Notes"><Input value={f.notes ?? ""} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
      </form>
    </Modal>
  );
}

export function AccountForm({ open, onClose, initial }: Base) {
  const [f, setF] = useState<Row>({});
  useEffect(() => { if (open) setF(initial ? { ...initial, opening_balance: String(initial.opening_balance) } : { name: "", type: "bank", bank_name: "", account_last4: "", opening_balance: "0", opening_date: todayISO(), active: true }); }, [open, initial]);
  const save = useAction(async () => {
    const v = clean({ name: f.name.trim(), type: f.type, bank_name: f.bank_name, account_last4: f.account_last4, opening_balance: n(f.opening_balance), opening_date: f.opening_date, active: f.active });
    if (initial?.id) await updateRow("money_accounts", initial.id, v); else await insertRow("money_accounts", v);
  }, "Account saved");
  return (
    <Modal open={open} onClose={onClose} width="max-w-lg" title={initial ? `Edit ${initial.name}` : "New bank / cash account"} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!f.name?.trim()} />}>
      <form id="xform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="grid grid-cols-2 gap-4">
        <Field label="Account name" required className="col-span-2"><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} placeholder="e.g. HDFC Current A/c" /></Field>
        <Field label="Type"><Select value={f.type} onChange={e => setF({ ...f, type: e.target.value })} disabled={!!initial}><option value="bank">Bank</option><option value="petty_cash">Petty cash</option></Select></Field>
        {f.type === "bank" && <Field label="Last 4 digits"><Input maxLength={4} value={f.account_last4 ?? ""} onChange={e => setF({ ...f, account_last4: e.target.value.replace(/\D/g, "") })} /></Field>}
        {f.type === "bank" && <Field label="Bank" className="col-span-2"><Input value={f.bank_name ?? ""} onChange={e => setF({ ...f, bank_name: e.target.value })} /></Field>}
        <Field label="Opening balance" hint="Balance on the date you start using this app"><MoneyInput value={f.opening_balance ?? "0"} onChange={v => setF({ ...f, opening_balance: v })} /></Field>
        <Field label="As on date"><Input type="date" value={f.opening_date ?? ""} onChange={e => setF({ ...f, opening_date: e.target.value })} /></Field>
        {initial && <label className="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f.active} onChange={e => setF({ ...f, active: e.target.checked })} /> Active</label>}
      </form>
    </Modal>
  );
}

/** Small masters: expense categories, job types, materials, machines. */
export function SimpleForm({ open, onClose, initial, table, title }: Base & { table: "expense_categories" | "job_types" | "materials" | "machines"; title: string }) {
  const [f, setF] = useState<Row>({});
  useEffect(() => { if (open) setF({ ...(initial ?? { name: "", unit: "nos", category: "", reg_no: "", ownership: "owned", project_id: "", notes: "", active: true }), move_date: todayISO(), move_note: "" }); }, [open, initial]);
  // an existing machine changing site = a move: recorded in its history with the date and note
  const moved = table === "machines" && !!initial?.id && (initial.project_id ?? "") !== (f.project_id ?? "");
  const save = useAction(async () => {
    const v: Row = { name: f.name.trim(), active: f.active ?? true };
    if (table === "materials") Object.assign(v, { unit: f.unit, category: f.category || null, hsn: (f.hsn ?? "").trim() || null });
    if (table === "machines") Object.assign(v, clean({ reg_no: f.reg_no, ownership: f.ownership, notes: f.notes }), moved ? {} : { project_id: f.project_id || null });
    if (initial?.id) await updateRow(table, initial.id, v); else await insertRow(table, v);
    if (moved) { const { error } = await supabase.rpc("move_machine", { p_machine: initial!.id, p_project: f.project_id || null, p_date: f.move_date, p_note: f.move_note || null }); if (error) throw error; }
  }, "Saved");
  const history = useList("machine_movements", { select: "id,project_id,from_date,to_date,note", eq: { machine_id: initial?.id }, order: [{ col: "from_date", asc: false }, { col: "created_at", asc: false }], enabled: open && table === "machines" && !!initial?.id });
  const projects = useProjects();
  const pname = (id?: string | null) => { if (!id) return "Yard / not assigned"; const p = (projects.data ?? []).find(x => x.id === id); return p ? projectLabel(p) : "Removed site"; };
  return (
    <Modal open={open} onClose={onClose} width="max-w-md" title={initial ? `Edit ${initial.name}` : `New ${title}`} footer={<Footer onClose={onClose} busy={save.isPending} disabled={!f.name?.trim() || (moved && !f.move_date)} />}>
      <form id="xform" onSubmit={e => { e.preventDefault(); save.mutate(undefined, { onSuccess: onClose }); }} className="space-y-4">
        <Field label="Name" required><Input value={f.name ?? ""} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
        {table === "materials" && <div className="grid grid-cols-2 gap-4"><Field label="Unit"><UnitSelect value={f.unit ?? "nos"} onChange={v => setF({ ...f, unit: v })} /></Field><Field label="Category"><Input value={f.category ?? ""} onChange={e => setF({ ...f, category: e.target.value })} /></Field></div>}
        {table === "materials" && <Field label="HSN code" hint="Fills into PO and bill lines for this material, for the GST reports."><Input value={f.hsn ?? ""} onChange={e => setF({ ...f, hsn: e.target.value.replace(/[^0-9]/g, "") })} placeholder="e.g. 2523" maxLength={8} /></Field>}
        {table === "machines" && <>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Reg. no."><Input value={f.reg_no ?? ""} onChange={e => setF({ ...f, reg_no: e.target.value })} /></Field>
            <Field label="Ownership"><Select value={f.ownership} onChange={e => setF({ ...f, ownership: e.target.value })}><option value="owned">Owned</option><option value="hired">Hired</option></Select></Field>
          </div>
          <Field label="Currently at"><ProjectSelect value={f.project_id ?? ""} onChange={v => setF({ ...f, project_id: v })} placeholder="Yard / not assigned" /></Field>
          {moved && <div className="grid grid-cols-2 gap-4 rounded-md bg-brand-50/60 p-3">
            <Field label="Moved on" required><Input type="date" max={todayISO()} value={f.move_date ?? ""} onChange={e => setF({ ...f, move_date: e.target.value })} /></Field>
            <Field label="Move note"><Input value={f.move_note ?? ""} onChange={e => setF({ ...f, move_note: e.target.value })} placeholder="e.g. lorry from Hosur yard" /></Field>
          </div>}
          <Field label="Notes"><Input value={f.notes ?? ""} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
          {initial?.id && <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-500">History</div>
            {(history.data ?? []).length === 0 ? <div className="text-sm text-ink-500">No moves recorded yet.</div> :
              <ul className="max-h-48 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 text-sm" data-testid="machine-history">
                {(history.data ?? []).map(h => <li key={h.id} className="px-3 py-1.5">
                  <div className="flex justify-between gap-2"><span className="font-medium">{pname(h.project_id)}</span><span className="whitespace-nowrap text-xs text-ink-500">{fmtDate(h.from_date)} – {h.to_date ? fmtDate(h.to_date) : "now"}</span></div>
                  {h.note && <div className="text-xs text-ink-500">{h.note}</div>}
                </li>)}
              </ul>}
          </div>}
        </>}
        {initial && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f.active} onChange={e => setF({ ...f, active: e.target.checked })} /> Active</label>}
      </form>
    </Modal>
  );
}
