// Printable / PDF layout for quotes, sales orders and invoices (Zoho Books "Standard" style)
// and for payment receipts. Used both for the on-screen preview (iframe) and Print / PDF.
import { fmtDate, inr, n, pageFooterCss, qty } from "./format";
import type { Row } from "./data";
import { amountInWords, DOC_PRINT_TITLE, lineAmount, savedTax, r2, stateLabel, STATUS_LABEL, taxByRate, termsLabel, type DocType } from "./sales";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const br = (s: unknown) => esc(s).replace(/\n/g, "<br>");
const num2 = (v: unknown) => { const x = n(v); return `${x < -0.004 ? "−" : ""}${new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(x))}`; };
const fmtR = (v: number) => String(Math.round(v * 100) / 100);
/** ₹ on every money figure in the totals box (minus before the ₹) */
const rs = (v: unknown) => { const x = n(v); return `${x < -0.004 ? "−" : ""}₹${num2(Math.abs(x))}`; };
/** The saved terms often start with their own "Terms & Conditions" line — drop it so the heading prints once. */
export const cleanTerms = (t: unknown) => String(t ?? "").replace(/^\s*(terms\s*(&|and)\s*conditions?|t\s*&\s*c)\s*[:\-–]?\s*(\r?\n|$)/i, "").trim();

const CSS = `
  *{box-sizing:border-box} body{font-family:"Times New Roman",Times,serif;color:#000;margin:0;padding:24px;font-size:12px;background:#fff}
  .page{max-width:820px;margin:0 auto;border:1px solid #000;position:relative}
  table{width:100%;border-collapse:collapse} td,th{vertical-align:top}
  .hdr{table-layout:auto}.hdr td{padding:10px 12px}.hdr td.logo,.hdr td.co{vertical-align:middle}
  .logo{width:30%;min-width:90px}.logo .box{height:115px;display:flex;align-items:center;justify-content:center}.logo img{display:block;max-width:100%;max-height:115px;width:auto;height:auto;object-fit:contain}
  .co b{font-size:17px}.co{line-height:1.45}
  .sig{height:65px;display:flex;align-items:center;justify-content:center;margin:6px 0 2px}.sig img{max-height:65px;max-width:210px;object-fit:contain}
  .title{font-size:26px;text-align:right;vertical-align:bottom !important;letter-spacing:.5px;white-space:nowrap}
  .grid{border-top:1px solid #000}.grid td{padding:3px 12px;width:25%}.grid .lbl{color:#000}
  .half{width:50%;border-right:1px solid #000}.half:last-child{border-right:0}
  .band{background:#f0f0f0;border-top:1px solid #000;border-bottom:1px solid #000;font-weight:bold;padding:4px 12px}
  .addr td{padding:6px 12px;line-height:1.45}.addr .nm{color:#1f5fbf}
  .items th{border-top:1px solid #000;border-bottom:1px solid #000;border-right:1px solid #000;background:#f0f0f0;padding:5px 6px;font-size:11.5px;vertical-align:middle;text-align:center !important}
  .items td{border-right:1px solid #000;border-bottom:1px solid #000;padding:6px;vertical-align:middle}
  /* the page frame is the right-hand line; only the real last column drops its own (not the last GST sub-heading) */
  .items tr > :last-child:not(.sub){border-right:0}
  .r{text-align:right}.c{text-align:center}.desc{color:#333;font-size:11px;margin-top:2px;white-space:pre-wrap}
  .items td,.items th{overflow-wrap:anywhere;padding-left:4px;padding-right:4px}.items td.r,.items th.r,.items td.nw{overflow-wrap:normal;white-space:nowrap}
  .items td.num,.items td.r{font-size:11px}.hsn{font-size:10.5px}.unit{font-size:11px;overflow-wrap:normal !important;word-break:normal}
  @page{size:A4;margin:10mm}
  .items tr,.foot,.foot tr,.foot td,.sign{page-break-inside:avoid;break-inside:avoid}
  @media print{.page{max-width:100%}}
  @media screen and (max-width:620px){body{padding:8px}.hdr td{padding:8px}.logo .box{height:70px}.logo img{max-height:70px}.hdr td.title{font-size:15px !important;white-space:normal !important;width:auto !important;overflow-wrap:anywhere}.hdr td.title .small{white-space:normal !important}.co b{font-size:14px}}
  .foot{border-top:1px solid #000}.items + .foot{border-top:0}.foot>tbody>tr>td{padding:0}
  .left{width:55%;border-right:1px solid #000;padding:8px 12px !important;line-height:1.5}
  .tot td{padding:4px 12px}.tot .big td{font-weight:bold;border-top:1px solid #000}
  .sign{border-top:1px solid #000;height:90px;text-align:center;vertical-align:bottom !important;padding:8px !important}
  .muted{color:#444}.small{font-size:11px}
  .ribbon{position:absolute;left:-6px;top:22px;transform:rotate(-45deg);transform-origin:left top;background:#6b8e9b;color:#fff;padding:4px 40px;font:12px Arial,sans-serif}
  .ribbon.paid{background:#2f9e6b}.ribbon.overdue{background:#d9534f}.ribbon.void{background:#777}
  @media print{body{padding:0}.page{border:1px solid #000}.ribbon{display:none}}
`;

/** "For COMPANY", the signature image, the line "Authorised Signature", then the signatory's name and designation. */
export function signBlock(c: Row, align: "center" | "right") {
  return `<div style="border-top:1px solid #000;padding:8px 16px;display:flex;justify-content:${align === "center" ? "center" : "flex-end"}">
    <div style="display:flex;flex-direction:column;align-items:center;text-align:center;min-width:190px;max-width:260px">
      <div class="small">For ${esc((c.company_name ?? "").toUpperCase())}</div>
      <div class="sig">${c.signature_data ? `<img src="${esc(c.signature_data)}" alt="">` : ""}</div>
      <div style="border-top:1px solid #000;align-self:stretch;padding-top:3px">Authorised Signature</div>
      ${c.signatory_name ? `<div>${esc(c.signatory_name)}${c.signatory_title ? `<div class="small">${esc(c.signatory_title)}</div>` : ""}</div>` : ""}
    </div>
  </div>`;
}

const DOC_LABEL_SHORT: Record<DocType, string> = { quote: "Quote", sales_order: "Sales order", invoice: "Invoice" };

export interface PrintCtx { doc: Row; items: Row[]; company: Row; customer?: Row | null; preview?: boolean }

function companyBlock(c: Row) {
  return `<td class="logo"><div class="box">${c.logo_data ? `<img src="${esc(c.logo_data)}" alt="">` : ""}</div></td>
    <td class="co"><b>${esc((c.company_name ?? "").toUpperCase())}</b><br>${br(c.address)}${c.gstin ? `<br>GSTIN ${esc(c.gstin)}` : ""}${c.phone ? `<br>${esc(c.phone)}` : ""}${c.email ? `<br>${esc(c.email)}` : ""}${c.website ? `<br>${esc(c.website)}` : ""}</td>`;
}

export function salesDocHtml({ doc, items, company, customer, preview }: PrintCtx) {
  const t = doc.doc_type as DocType;
  const inter = doc.gst_type === "inter";
  const anyDisc = items.some(i => n(i.discount_percent) > 0);
  const anyTax = items.some(i => n(i.gst_percent) > 0);
  const taxCols = !anyTax ? "" : inter ? `<th class="c" colspan="2">IGST</th>` : `<th class="c" colspan="2">CGST</th><th class="c" colspan="2">SGST</th>`;
  const taxSub = !anyTax ? "" : inter ? `<th class="c sub">%</th><th class="r sub">Amt</th>` : `<th class="c sub">%</th><th class="r sub">Amt</th><th class="c sub">%</th><th class="r sub">Amt</th>`;
  // column widths (A4): the item column takes what is left, so long descriptions wrap instead of pushing columns off the page
  const taxW = !anyTax ? "" : inter ? `<col style="width:32px"><col style="width:70px">` : `<col style="width:30px"><col style="width:62px"><col style="width:30px"><col style="width:62px">`;
  const cols = `<colgroup><col style="width:34px"><col><col style="width:50px"><col style="width:40px"><col style="width:42px"><col style="width:68px">${anyDisc ? `<col style="width:36px">` : ""}${taxW}<col style="width:80px"></colgroup>`;
  const rows = items.map((i, k) => {
    const amt = lineAmount(i), tax = savedTax(i, doc.gst_type), g = n(i.gst_percent);
    const tcells = !anyTax ? "" : inter ? `<td class="c nw">${fmtR(g)}%</td><td class="r">${num2(tax)}</td>`
      : `<td class="c nw">${fmtR(g / 2)}%</td><td class="r">${num2(r2(tax / 2))}</td><td class="c nw">${fmtR(g / 2)}%</td><td class="r">${num2(r2(tax - r2(tax / 2)))}</td>`;
    return `<tr><td class="c">${k + 1}</td><td>${esc(i.name)}${i.description ? `<div class="desc">${esc(i.description)}</div>` : ""}</td>
      <td class="c hsn">${esc(i.hsn ?? "")}</td><td class="c unit">${esc(i.unit ?? "")}</td><td class="r">${qty(i.qty)}</td><td class="r">${num2(i.rate)}</td>
      ${anyDisc ? `<td class="r">${n(i.discount_percent) ? fmtR(n(i.discount_percent)) + "%" : ""}</td>` : ""}${tcells}<td class="r">${num2(amt)}</td></tr>`;
  }).join("");
  const taxes = taxByRate(items, doc.gst_type, true).map(x => `<tr><td class="r">${esc(x.label)}</td><td class="r">${rs(x.amount)}</td></tr>`).join("");
  const isInv = t === "invoice";
  const paid = n(doc.paid);
  const info: [string, string][] = t === "invoice"
    ? [["Invoice No", doc.doc_no], ["Invoice Date", fmtDate(doc.doc_date)], ["Terms", termsLabel(doc.payment_terms)], ["Due Date", fmtDate(doc.due_date)]]
    : t === "quote" ? [["Quote No", doc.doc_no], ["Quote Date", fmtDate(doc.doc_date)], ...(doc.expiry_date ? [["Expiry Date", fmtDate(doc.expiry_date)] as [string, string]] : [])]
    : [["Sales Order No", doc.doc_no], ["Order Date", fmtDate(doc.doc_date)], ...(doc.expected_date ? [["Expected Date", fmtDate(doc.expected_date)] as [string, string]] : [])];
  if (doc.reference_no) info.push([t === "invoice" ? "Order / Ref No" : "Reference#", doc.reference_no]);
  if (doc.sales_order_no && t === "invoice" && !doc.reference_no) info.push(["Sales Order", doc.sales_order_no]);
  const right: [string, string][] = [["Place Of Supply", stateLabel(doc.place_of_supply)]];
  if (doc.project_name) right.push(["Project", `${doc.project_name}${doc.project_code ? ` (${doc.project_code})` : ""}`]);
  const kv = (a: [string, string][]) => a.map(([k, v]) => `<tr><td class="lbl" style="width:42%">${esc(k)}</td><td>: ${esc(v)}</td></tr>`).join("");
  const ribbonState = doc.display_status as string | undefined;
  const bank = [company.bank_account_name && `A/c Name: ${esc(company.bank_account_name)}`, company.bank_name && `Bank: ${esc(company.bank_name)}`,
    company.bank_account_no && `A/c No: ${esc(company.bank_account_no)}`, company.bank_ifsc && `IFSC: ${esc(company.bank_ifsc)}`,
    company.bank_branch && `Branch: ${esc(company.bank_branch)}`, company.upi_id && `UPI: ${esc(company.upi_id)}`].filter(Boolean).join("<br>");
  const custName = customer?.name ?? doc.customer_name;
  // Terms & Conditions print on quotes and sales orders; an invoice prints the bank details instead
  const terms = isInv ? "" : cleanTerms(doc.terms);
  const foot = `${(company.company_name ?? "").toUpperCase()} · ${DOC_LABEL_SHORT[t]} ${doc.doc_no ?? ""}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(doc.doc_no)}</title><style>${CSS}${preview ? "" : pageFooterCss(foot)}</style></head><body>
  <div class="page">
    ${preview && ribbonState ? `<div class="ribbon ${ribbonState === "paid" ? "paid" : ribbonState === "overdue" ? "overdue" : ribbonState === "void" ? "void" : ""}">${esc(STATUS_LABEL[ribbonState] ?? ribbonState)}</div>` : ""}
    <table class="hdr"><tr>${companyBlock(company)}<td class="title">${DOC_PRINT_TITLE[t]}</td></tr></table>
    <table class="grid"><tr><td class="half" style="padding:6px 0"><table>${kv(info)}</table></td><td class="half" style="padding:6px 0"><table>${kv(right)}</table></td></tr></table>
    <table><tr><td class="half" style="padding:0"><div class="band">Bill To</div></td><td class="half" style="padding:0"><div class="band">Ship To</div></td></tr>
      <tr class="addr"><td class="half"><span class="nm">${esc(custName)}</span><br>${br(doc.billing_address)}${doc.customer_gstin ? `<br>GSTIN ${esc(doc.customer_gstin)}` : ""}</td>
      <td class="half">${br(doc.shipping_address)}</td></tr></table>
    ${doc.subject ? `<div style="border-top:1px solid #000;padding:6px 12px">Subject : ${esc(doc.subject)}</div>` : ""}
    <table class="items" style="table-layout:fixed">${cols}<thead><tr><th rowspan="2" class="c">S.No</th><th rowspan="2" style="text-align:left">Item &amp; Description</th><th rowspan="2" class="c">HSN/<br>SAC</th>
      <th rowspan="2" class="c">Unit</th><th rowspan="2" class="r">Qty</th><th rowspan="2" class="r">Rate</th>${anyDisc ? `<th rowspan="2" class="r">Disc.</th>` : ""}${taxCols}<th rowspan="2" class="r">Amount</th></tr>
      ${anyTax ? `<tr>${taxSub}</tr>` : ""}</thead><tbody>${rows}</tbody></table>
    <table class="foot"><tr><td class="left">
        <div>Total In Words</div><div><i>${esc(amountInWords(doc.total))}</i></div>
        ${doc.customer_notes ? `<div style="margin-top:10px">Notes</div><div class="muted" style="white-space:pre-wrap">${esc(doc.customer_notes)}</div>` : ""}
        ${bank && isInv ? `<div style="margin-top:10px"><b>Bank details</b><br>${bank}</div>` : ""}
        ${terms ? `<div style="margin-top:10px">Terms &amp; Conditions</div><div class="muted small" style="white-space:pre-wrap">${esc(terms)}</div>` : ""}
      </td><td style="padding:0">
        <table class="tot"><tr><td class="r">Sub Total</td><td class="r">${rs(doc.subtotal)}</td></tr>${taxes}
          ${n(doc.adjustment) ? `<tr><td class="r">${esc(doc.adjustment_label || "Adjustment")}</td><td class="r">${rs(doc.adjustment)}</td></tr>` : ""}
          <tr class="big"><td class="r">Total</td><td class="r">${rs(doc.total)}</td></tr>
          ${isInv && paid > 0 ? `<tr><td class="r">Payment Made</td><td class="r" style="color:#c00">(−) ${rs(paid)}</td></tr>` : ""}
          ${isInv && doc.status !== "draft" ? `<tr class="big"><td class="r">Balance Due</td><td class="r">${rs(n(doc.total) - paid)}</td></tr>` : ""}
        </table>
        ${signBlock(company, "center")}
      </td></tr></table>
  </div>
  ${preview ? "" : "<script>window.onload=()=>{window.focus();window.print()}</script>"}
  </body></html>`;
}

export function paymentReceiptHtml({ txn, allocs, company, customer, preview }: { txn: Row; allocs: Row[]; company: Row; customer?: Row | null; preview?: boolean }) {
  const used = allocs.reduce((s, a) => s + n(a.amount), 0);
  const excess = n(txn.amount) + n(txn.tds_amount) - used;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Payment ${esc(txn.txn_no)}</title><style>${CSS}${preview ? "" : pageFooterCss(`${(company.company_name ?? "").toUpperCase()} · Payment receipt ${txn.txn_no ?? ""}`)}
    .pr td{padding:6px 12px}.amt{background:#78ae54;color:#fff;text-align:center;padding:18px;width:220px}</style></head><body>
  <div class="page">
    <table class="hdr"><tr>${companyBlock(company)}<td class="title">PAYMENT RECEIPT</td></tr></table>
    <table class="grid pr"><tr><td style="width:60%;padding:12px">
        <table><tr><td style="width:45%">Payment Date</td><td>${fmtDate(txn.txn_date)}</td></tr>
          <tr><td>Payment#</td><td>${esc(txn.txn_no)}</td></tr>
          <tr><td>Reference Number</td><td>${esc(txn.reference ?? "")}</td></tr>
          <tr><td>Payment Mode</td><td>${esc(String(txn.mode ?? "").toUpperCase())}</td></tr>
          ${n(txn.tds_amount) ? `<tr><td>Amount received</td><td>₹${num2(txn.amount)}</td></tr><tr><td>TDS deducted</td><td>₹${num2(txn.tds_amount)}</td></tr>` : ""}
          <tr><td>Amount Received In Words</td><td><i>${esc(amountInWords(n(txn.amount)))}</i></td></tr></table>
      </td><td style="vertical-align:middle;padding:12px"><div class="amt">Amount Received<br><span style="font-size:22px">₹${num2(txn.amount)}</span></div></td></tr></table>
    <div style="border-top:1px solid #000;padding:10px 12px"><div class="muted">Received From</div><div class="nm" style="color:#1f5fbf">${esc(customer?.name ?? txn.party_name)}</div>${br(customer?.address)}</div>
    ${allocs.length ? `<table class="items"><thead><tr><th style="text-align:left">Invoice Number</th><th>Invoice Date</th><th class="r">Invoice Amount</th><th class="r">Payment Amount</th></tr></thead>
      <tbody>${allocs.map(a => `<tr><td>${esc(a.invoice_no)}</td><td class="c">${fmtDate(a.invoice_date)}</td><td class="r">${num2(a.invoice_total)}</td><td class="r">${num2(a.amount)}</td></tr>`).join("")}</tbody></table>` : ""}
    ${excess > 0.001 ? `<div style="border-top:1px solid #000;padding:8px 12px">Excess amount kept as credit (advance): ₹${num2(excess)}</div>` : ""}
    ${signBlock(company, "right")}
  </div>
  ${preview ? "" : "<script>window.onload=()=>{window.focus();window.print()}</script>"}
  </body></html>`;
}

/** Statement of accounts (Zoho style) — customers, and suppliers / contractors.
 *  lines: {date, type, ref, details, debit, credit}. Customer: debit = invoice, credit = receipt (balance = due from customer).
 *  Supplier / contractor: debit = bill, credit = payment made (balance = payable; below zero = advance paid). */
export function statementHtml({ company, customer, from, to, opening, lines, kind = "customer", retention = 0 }:
  { company: Row; customer: Row; from: string; to: string; opening: number; lines: Row[]; kind?: "customer" | "supplier" | "contractor"; retention?: number }) {
  const party = kind !== "customer";
  let bal = r2(opening);
  const rows = lines.map(l => { bal = r2(bal + n(l.debit) - n(l.credit));
    return `<tr><td class="nw">${fmtDate(l.date)}</td><td>${esc(l.type)}</td><td class="nw">${esc(l.ref)}</td><td>${esc(l.details ?? "")}</td><td class="r">${n(l.debit) ? num2(l.debit) : ""}</td><td class="r">${n(l.credit) ? num2(l.credit) : ""}</td><td class="r">${num2(bal)}</td></tr>`; }).join("");
  const inv = r2(lines.reduce((s, l) => s + n(l.debit), 0)), rec = r2(lines.reduce((s, l) => s + n(l.credit), 0));
  const close = r2(opening + inv - rec);
  const L = party
    ? { inv: "Bills Amount", rec: "Amount Paid", due: close < 0 ? "Advance Paid" : "Balance Payable", amt: "Bills", pay: "Payments" }
    : { inv: "Invoiced Amount", rec: "Amount Received", due: "Balance Due", amt: "Amount", pay: "Payments" };
  const dueVal = party && close < 0 ? -close : close;
  const kindLabel = kind === "supplier" ? "Supplier" : kind === "contractor" ? "Contractor" : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Statement ${esc(customer.name)}</title><style>${CSS}
    .stmt td{vertical-align:middle}${pageFooterCss(`${(company.company_name ?? "").toUpperCase()} · Statement · ${customer.name ?? ""}`)}</style></head><body>
  <div class="page">
    <table class="hdr"><tr>${companyBlock(company)}<td class="title" style="font-size:19px;white-space:normal;width:32%;line-height:1.2">STATEMENT OF ACCOUNTS<div class="small" style="font-size:12px">${fmtDate(from)} To ${fmtDate(to)}</div></td></tr></table>
    <table class="grid"><tr><td class="half" style="padding:10px 12px"><div class="muted">To${kindLabel ? ` (${kindLabel})` : ""}</div><div style="color:#1f5fbf">${esc(customer.name)}</div>${br(customer.address)}${customer.gstin ? `<br>GSTIN ${esc(customer.gstin)}` : ""}</td>
      <td class="half" style="padding:0"><div class="band">Account Summary</div><table class="tot">
        <tr><td>Opening Balance</td><td class="r">₹${num2(opening)}</td></tr><tr><td>${L.inv}</td><td class="r">₹${num2(inv)}</td></tr>
        <tr><td>${L.rec}</td><td class="r">₹${num2(rec)}</td></tr><tr class="big"><td>${L.due}</td><td class="r">₹${num2(dueVal)}</td></tr>
        ${party && retention > 0.004 ? `<tr><td class="small">Retention held (not yet payable)</td><td class="r small">₹${num2(retention)}</td></tr>` : ""}</table></td></tr></table>
    <table class="items stmt"><thead><tr><th>Date</th><th>Transactions</th><th>Ref</th><th>Details</th><th>${L.amt}</th><th>${L.pay}</th><th>Balance</th></tr></thead>
      <tbody><tr><td class="nw">${fmtDate(from)}</td><td>***Opening Balance***</td><td></td><td></td><td class="r">${num2(opening)}</td><td></td><td class="r">${num2(opening)}</td></tr>${rows}</tbody>
      <tfoot><tr><td colspan="6" class="r"><b>${L.due}</b></td><td class="r"><b>₹${num2(party ? Math.abs(bal) : bal)}</b></td></tr></tfoot></table>
  </div><script>window.onload=()=>{window.focus();window.print()}</script></body></html>`;
}

export function openPrint(html: string) {
  const w = window.open("", "_blank");
  if (!w) return false;
  w.document.write(html);
  w.document.close();
  return true;
}
export { inr };
