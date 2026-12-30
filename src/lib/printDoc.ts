/** Printable pages for lists and purchase documents (GRN, supplier bill, contractor bill).
 *  Same look as the reports: company header (logo, name, address, GSTIN), a title, the period or
 *  "as on" date, the columns and totals. Opens in a new tab and starts the browser's Print — choose
 *  "Save as PDF" there for a PDF. */
import { fmtDate, inr, n, pageFooterCss, qty, todayISO } from "./format";
import { gstSplit } from "@/components/gst";
import { signBlock } from "./salesPrint";
import type { Row } from "./data";

export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

const CSS = `
  @page{margin:11mm}   /* size / orientation not locked: Portrait or Landscape from the print dialog */
  thead{display:table-header-group}tfoot{display:table-row-group}   /* headings repeat on each page; totals print once, at the end */
  *{box-sizing:border-box}body{font-family:Inter,Arial,sans-serif;color:#1e2235;margin:0;font-size:12px}
  h1{font-size:19px;margin:0}table{width:100%;border-collapse:collapse;margin-top:12px}
  th,td{border-bottom:1px solid #e2e8f0;padding:6px 7px;text-align:left;vertical-align:top}
  th{background:#f8fafc;font-size:10.5px;text-transform:uppercase;color:#64748b;font-weight:600}
  .r{text-align:right}.nw{white-space:nowrap}.muted{color:#64748b}.small{font-size:11px}
  .top{display:flex;justify-content:space-between;gap:16px;align-items:center;border-bottom:2px solid #1e2235;padding-bottom:10px}
  .co{display:flex;gap:16px;align-items:center}.co .logo{width:30%;flex:0 0 30%;max-width:210px;height:115px;display:flex;align-items:center;justify-content:center}
  .co .logo img{max-width:100%;max-height:115px;object-fit:contain}
  .title{font-size:20px;font-weight:600;letter-spacing:.4px;white-space:nowrap}
  .box{border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;margin-top:12px;display:flex;gap:30px;flex-wrap:wrap}
  .sig{height:65px;display:flex;align-items:center;justify-content:center;margin:6px 0 2px}.sig img{max-height:65px;max-width:210px;object-fit:contain}
  tfoot td{font-weight:600;background:#f8fafc}.tot td{border:0;background:none}
  tr.lead td{font-weight:600;background:#f8fafc}tr.tail td{font-weight:700;background:#eef2f7;border-top:1.5px solid #1e2235;border-bottom:1.5px solid #1e2235}
  tr{page-break-inside:avoid}thead{display:table-header-group}
  .foot{margin-top:14px;font-size:10.5px;color:#64748b}`;

/** In the print window: measure how wide the content needs to be at the portrait (710px) and landscape (1039px)
 *  widths and set a zoom for each orientation, so the list fits whichever Layout the user picks in the dialog. */
const FIT_JS = `function fit(){var b=document.body,need=function(w){b.style.width=w+'px';var r=b.scrollWidth;document.querySelectorAll('table').forEach(function(t){r=Math.max(r,t.getBoundingClientRect().right-b.getBoundingClientRect().left)});return r};
var p=need(710),l=need(1039);b.style.width='';var z=function(n,a){return n>a+2?Math.max(.3,a/n):1};
var s=document.createElement('style');s.textContent='@media print and (orientation: portrait){body{zoom:'+z(p,710).toFixed(3)+'}}@media print and (orientation: landscape){body{zoom:'+z(l,1039).toFixed(3)+'}}';document.head.appendChild(s)}`;

export function openPrint(title: string, body: string, landscape = false, footer = "") {
  const w = window.open("", "_blank");
  if (!w) { alert("Allow pop-ups for this site to print."); return null; }
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS.replace("var(--orient)", landscape ? "landscape" : "portrait")}${pageFooterCss(footer || title)}</style></head>
    <body>${body}<script>${FIT_JS}window.onload=()=>{fit();setTimeout(()=>window.print(),150)}</script></body></html>`);
  w.document.close();
  return w;
}

const coName = (c?: Row) => c?.company_name || "Brickweld Private Limited";

export function companyHeader(company: Row | undefined, title: string, right = "") {
  const c = company ?? {};
  const name = c.company_name || "Brickweld Private Limited";
  return `<div class=top><div class=co>${c.logo_data ? `<div class=logo><img src="${esc(c.logo_data)}" alt=""></div>` : ""}<div><h1>${esc(name)}</h1>
    <div class="muted small" style="white-space:pre-line">${esc(c.address ?? "")}</div>${c.gstin ? `<div class=small>GSTIN ${esc(c.gstin)}</div>` : ""}${c.phone ? `<div class=small>${esc(c.phone)}</div>` : ""}</div></div>
    <div class=r><div class=title>${esc(title)}</div>${right}</div></div>`;
}

export interface PrintCol { header: string; align?: "left" | "right"; money?: boolean; total?: boolean }

/** A list printed like a report. `cells` are the values already as text / numbers. */
type PCell = string | number | null | undefined;
export function printList(opts: { company?: Row; title: string; subtitle?: string; cols: PrintCol[]; rows: PCell[][]; note?: string; lead?: PCell[]; tail?: PCell[] }) {
  const { cols, rows } = opts;
  const landscape = cols.length > 7;
  const fmt = (c: PrintCol, v: unknown) => c.money ? (v === "" || v == null ? "" : inr(n(v))) : esc(v ?? "");
  const head = cols.map(c => `<th class="${c.money || c.align === "right" ? "r" : ""}">${esc(c.header)}</th>`).join("");
  const fixedRow = (r: PCell[], cls: string) => `<tr class="${cls}">${r.map((v, i) => `<td class="${cols[i].money || cols[i].align === "right" ? "r nw" : ""}">${fmt(cols[i], v)}</td>`).join("")}</tr>`;
  const body = (opts.lead ? fixedRow(opts.lead, "lead") : "") + rows.map(r => `<tr>${r.map((v, i) => `<td class="${cols[i].money || cols[i].align === "right" ? "r nw" : ""}">${fmt(cols[i], v)}</td>`).join("")}</tr>`).join("");
  const hasTot = cols.some(c => c.total);
  const foot = hasTot ? `<tfoot><tr>${cols.map((c, i) => `<td class="${c.money || c.align === "right" ? "r nw" : ""}">${c.total ? (c.money ? inr(rows.reduce((s, r) => s + n(r[i]), 0)) : qty(rows.reduce((s, r) => s + n(r[i]), 0))) : i === 0 ? `Total (${rows.length})` : ""}</td>`).join("")}</tr>${opts.tail ? fixedRow(opts.tail, "tail") : ""}</tfoot>` : (opts.tail ? `<tfoot>${fixedRow(opts.tail, "tail")}</tfoot>` : "");
  const right = `<div class=small>${esc(opts.subtitle || `As on ${fmtDate(todayISO())}`)}</div>`;
  return openPrint(opts.title, `${companyHeader(opts.company, opts.title, right)}
    <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table>
    ${opts.note ? `<div class=foot>${esc(opts.note)}</div>` : ""}`, landscape, `${coName(opts.company)} · ${opts.title}`);
}

/** Goods received note. */
export function printGrn(opts: { company?: Row; grn: Row; items: Row[]; supplier?: Row; project?: Row; bill?: Row }) {
  const { grn, items, supplier, project, company, bill } = opts;
  const rows = items.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.material_name)}</td><td>${esc(i.unit ?? "")}</td><td class=r>${qty(i.qty)}</td></tr>`).join("");
  const right = `<div>${esc(grn.grn_no)}</div><div>${fmtDate(grn.grn_date)}</div>`;
  return openPrint(grn.grn_no ?? "GRN", `${companyHeader(company, "GOODS RECEIVED NOTE", right)}
    <div class=box><div><div class="muted small">Supplier</div>${esc(supplier?.name)}${supplier?.gstin ? `<div class=small>GSTIN ${esc(supplier.gstin)}</div>` : ""}</div>
      <div><div class="muted small">Received at</div>${esc(project?.name)}${project?.site_address ? `<div class=small style="white-space:pre-line">${esc(project.site_address)}</div>` : ""}</div>
      <div><div class="muted small">Challan / DC no.</div>${esc(grn.challan_no || "—")}</div><div><div class="muted small">Vehicle no.</div>${esc(grn.vehicle_no || "—")}</div>
      ${grn.po_no ? `<div><div class="muted small">Against PO</div>${esc(grn.po_no)}</div>` : ""}${bill ? `<div><div class="muted small">Supplier bill</div>${esc(bill.bill_no)}</div>` : ""}</div>
    <table><thead><tr><th>S.No</th><th>Material</th><th>Unit</th><th class=r>Qty received</th></tr></thead><tbody>${rows}</tbody></table>
    ${grn.notes ? `<p class=small><b>Notes:</b> ${esc(grn.notes)}</p>` : ""}
    <div style="display:flex;justify-content:space-between;margin-top:40px"><div class=small style="border-top:1px solid #94a3b8;padding-top:4px;width:200px;text-align:center">Received by (site)</div>
      <div style="width:260px">${signBlock(company ?? {}, "right").replace("border-top:1px solid #000;", "")}</div></div>`, false, `${coName(company)} · Goods received note ${grn.grn_no ?? ""}`);
}

/** Supplier bill or contractor (RA) bill, as entered: taxable lines, GST, retention, deductions, round off, payable. */
export function printBill(opts: { company?: Row; bill: Row; items: Row[]; party?: Row; payments?: Row[] }) {
  const { bill, items, party, company, payments = [] } = opts;
  const t = bill.gst_type ?? "intra";
  const sp = gstSplit(n(bill.tax_amount), t);
  const contractor = bill.bill_type === "contractor";
  const rows = items.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.description)}</td><td>${esc(i.hsn ?? "")}</td><td class=r>${qty(i.qty)} ${esc(i.unit ?? "")}</td><td class=r>${inr(i.rate)}</td><td class=r>${n(i.gst_percent)}%</td><td class=r>${inr(i.amount)}</td></tr>`).join("");
  const line = (l: string, v: string, b = false) => `<tr class=tot><td colspan=6 class=r>${b ? `<b>${l}</b>` : l}</td><td class=r>${b ? `<b>${v}</b>` : v}</td></tr>`;
  const totals = [
    line("Sub total (taxable)", inr(bill.subtotal)),
    ...(n(bill.tax_amount) ? (t === "inter" ? [line("IGST", inr(bill.tax_amount))] : [line("CGST", inr(sp.cgst)), line("SGST", inr(sp.sgst))]) : []),
    ...(n(bill.retention) ? [line("Less: retention", `− ${inr(bill.retention)}`)] : []),
    ...(n(bill.other_deductions) ? [line("Less: deductions", `− ${inr(bill.other_deductions)}`)] : []),
    ...(n(bill.round_off) ? [line("Round off", inr(bill.round_off))] : []),
    line("Net payable", inr(bill.total), true),
    ...(n(bill.paid) ? [line("Paid", inr(bill.paid)), line("Balance due", inr(bill.balance), true)] : []),
  ].join("");
  const right = `<div>${esc(bill.bill_no)}</div><div>${fmtDate(bill.bill_date)}</div>`;
  const pays = payments.length ? `<table style="margin-top:18px"><thead><tr><th>Payment</th><th>Date</th><th>Account</th><th class=r>Amount</th></tr></thead><tbody>${payments.map(p => `<tr><td>${esc(p.txn_no)}</td><td>${fmtDate(p.txn_date)}</td><td>${esc(p.account_name)}</td><td class=r>${inr(p.amount)}</td></tr>`).join("")}</tbody></table>` : "";
  return openPrint(bill.bill_no ?? "Bill", `${companyHeader(company, contractor ? "CONTRACTOR BILL" : "SUPPLIER BILL", right)}
    <div class=box><div><div class="muted small">${contractor ? "Contractor" : "Supplier"}</div>${esc(party?.name ?? bill.party_name)}${party?.address ? `<div class=small style="white-space:pre-line">${esc(party.address)}</div>` : ""}${party?.gstin ? `<div class=small>GSTIN ${esc(party.gstin)}</div>` : ""}</div>
      <div><div class="muted small">Project / site</div>${esc(bill.project_name)}</div>
      <div><div class="muted small">${contractor ? "Contractor's bill no." : "Supplier invoice no."}</div>${esc(bill.vendor_ref || "—")}</div>
      ${bill.wo_no ? `<div><div class="muted small">Work order</div>${esc(bill.wo_no)}</div>` : ""}${bill.grn_no ? `<div><div class="muted small">Goods receipt</div>${esc(bill.grn_no)}</div>` : ""}
      ${bill.due_date ? `<div><div class="muted small">Due</div>${fmtDate(bill.due_date)}</div>` : ""}</div>
    <table><thead><tr><th>S.No</th><th>${contractor ? "Work" : "Item"}</th><th>HSN</th><th class=r>Qty</th><th class=r>Rate</th><th class=r>GST</th><th class=r>Amount (taxable)</th></tr></thead><tbody>${rows}</tbody><tbody>${totals}</tbody></table>
    ${pays}
    ${bill.description ? `<p class=small><b>Notes:</b> ${esc(bill.description)}</p>` : ""}
    <div class=foot>Round off changes only the amount payable; taxable value and GST are as billed.</div>
    <div style="margin-top:28px;margin-left:auto;width:280px;page-break-inside:avoid">${signBlock(company ?? {}, "right").replace("border-top:1px solid #000;", "")}</div>`, false, `${coName(company)} · ${contractor ? "Contractor bill" : "Supplier bill"} ${bill.bill_no ?? ""}`);
}
