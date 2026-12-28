import { addDays, fmtDate, n, parseISO, toISO } from "./format";
import type { Row } from "./data";

export type DocType = "quote" | "sales_order" | "invoice";
export const DOC_LABEL: Record<DocType, string> = { quote: "Quote", sales_order: "Sales Order", invoice: "Invoice" };
export const DOC_PRINT_TITLE: Record<DocType, string> = { quote: "QUOTE", sales_order: "SALES ORDER", invoice: "TAX INVOICE" };
export const DOC_NO_LABEL: Record<DocType, string> = { quote: "Quote#", sales_order: "Sales Order#", invoice: "Invoice#" };

/** GST state codes (place of supply), as on the GST portal. */
export const STATES: [string, string][] = [
  ["01", "Jammu and Kashmir"], ["02", "Himachal Pradesh"], ["03", "Punjab"], ["04", "Chandigarh"], ["05", "Uttarakhand"],
  ["06", "Haryana"], ["07", "Delhi"], ["08", "Rajasthan"], ["09", "Uttar Pradesh"], ["10", "Bihar"], ["11", "Sikkim"],
  ["12", "Arunachal Pradesh"], ["13", "Nagaland"], ["14", "Manipur"], ["15", "Mizoram"], ["16", "Tripura"], ["17", "Meghalaya"],
  ["18", "Assam"], ["19", "West Bengal"], ["20", "Jharkhand"], ["21", "Odisha"], ["22", "Chhattisgarh"], ["23", "Madhya Pradesh"],
  ["24", "Gujarat"], ["26", "Dadra and Nagar Haveli and Daman and Diu"], ["27", "Maharashtra"], ["29", "Karnataka"], ["30", "Goa"],
  ["31", "Lakshadweep"], ["32", "Kerala"], ["33", "Tamil Nadu"], ["34", "Puducherry"], ["35", "Andaman and Nicobar Islands"],
  ["36", "Telangana"], ["37", "Andhra Pradesh"], ["38", "Ladakh"], ["96", "Foreign Country"], ["97", "Other Territory"],
];
export const stateName = (code?: string | null) => STATES.find(s => s[0] === code)?.[1] ?? (code ?? "");
export const stateLabel = (code?: string | null) => code ? `${stateName(code)} (${code})` : "";
/** GSTIN: 2-digit state + PAN (5 letters, 4 digits, 1 letter) + entity no. + Z + check character, e.g. 33AAOCB3181E1ZU. */
export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export function gstinProblem(g?: string | null) {
  const v = (g ?? "").trim().toUpperCase();
  if (!v) return null;
  if (v.length !== 15) return `GSTIN must be 15 characters (it has ${v.length}).`;
  if (!GSTIN_RE.test(v)) return "GSTIN format looks wrong — e.g. 33AAOCB3181E1ZU (state code, PAN, 1, Z, check letter).";
  if (!STATES.some(st => st[0] === v.slice(0, 2))) return `GSTIN starts with ${v.slice(0, 2)}, which is not a state code.`;
  return null;
}
export const stateFromGstin = (g?: string | null) => (/^\d\d/.test(g ?? "") ? (g as string).slice(0, 2) : "");

export const GST_TREATMENT: [string, string][] = [
  ["registered", "Registered Business - Regular"], ["composition", "Registered Business - Composition"],
  ["unregistered", "Unregistered Business"], ["consumer", "Consumer"], ["overseas", "Overseas"], ["sez", "Special Economic Zone"],
];
export const gstTreatmentLabel = (v?: string | null) => GST_TREATMENT.find(x => x[0] === v)?.[1] ?? "";

export const PAYMENT_TERMS: [string, string][] = [
  ["due_on_receipt", "Due on Receipt"], ["net15", "Net 15"], ["net30", "Net 30"], ["net45", "Net 45"], ["net60", "Net 60"],
  ["eom", "Due end of the month"], ["eonm", "Due end of next month"], ["custom", "Custom"],
];
export const termsLabel = (v?: string | null) => PAYMENT_TERMS.find(x => x[0] === v)?.[1] ?? "Custom";
/** Due date from invoice date + terms (custom keeps whatever was typed). */
export function dueDateFor(date: string, terms: string, current?: string) {
  if (!date) return current ?? "";
  switch (terms) {
    case "due_on_receipt": return date;
    case "net15": return addDays(date, 15);
    case "net30": return addDays(date, 30);
    case "net45": return addDays(date, 45);
    case "net60": return addDays(date, 60);
    case "eom": { const d = parseISO(date); return toISO(new Date(d.getFullYear(), d.getMonth() + 1, 0)); }
    case "eonm": { const d = parseISO(date); return toISO(new Date(d.getFullYear(), d.getMonth() + 2, 0)); }
    default: return current || date;
  }
}

export const GST_RATES = ["0", "0.25", "3", "5", "12", "18", "28"];

/** Same maths as the database (generated columns): amount after discount, then GST. */
export const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
export const lineAmount = (l: Row) => r2(n(l.qty) * n(l.rate) * (100 - n(l.discount_percent)) / 100);
/** GST on one line. Within state CGST and SGST are each rounded (so they are always equal); other state = IGST on the line. */
export const lineTax = (l: Row, gstType?: string) => gstType === "inter" ? r2(lineAmount(l) * n(l.gst_percent) / 100) : 2 * r2(lineAmount(l) * n(l.gst_percent) / 200);
/** The tax saved on a line (documents saved before 24 Dec 2026 keep their figures); falls back to working it out. */
export const savedTax = (l: Row, gstType?: string) => l.tax != null && l.tax !== "" ? n(l.tax) : lineTax(l, gstType);

/** GST grouped by rate (Zoho shows "CGST9 (9%)", "SGST9 (9%)" or "IGST18 (18%)"). */
export function taxByRate(lines: Row[], gstType: string, saved = false) {
  const m = new Map<number, { rate: number; taxable: number; tax: number }>();
  for (const l of lines) {
    const rate = n(l.gst_percent); if (!rate) continue;
    const e = m.get(rate) ?? { rate, taxable: 0, tax: 0 };
    e.taxable = r2(e.taxable + lineAmount(l)); e.tax = r2(e.tax + (saved ? savedTax(l, gstType) : lineTax(l, gstType))); m.set(rate, e);
  }
  return [...m.values()].sort((a, b) => a.rate - b.rate).flatMap(e => gstType === "inter"
    ? [{ label: `IGST${fmtRate(e.rate)} (${fmtRate(e.rate)}%)`, amount: e.tax }]
    : [{ label: `CGST${fmtRate(e.rate / 2)} (${fmtRate(e.rate / 2)}%)`, amount: r2(e.tax / 2) }, { label: `SGST${fmtRate(e.rate / 2)} (${fmtRate(e.rate / 2)}%)`, amount: r2(e.tax - r2(e.tax / 2)) }]);
}
export const fmtRate = (v: number) => String(Math.round(v * 100) / 100);

export const STATUS_LABEL: Record<string, string> = {
  draft: "Draft", sent: "Sent", accepted: "Accepted", declined: "Declined", invoiced: "Invoiced", expired: "Expired",
  confirmed: "Confirmed", closed: "Closed", void: "Void", paid: "Paid", partially_paid: "Partially Paid", overdue: "Overdue",
  not_invoiced: "Not invoiced", partially_invoiced: "Partially invoiced", unpaid: "Unpaid",
};
export const STATUS_TONE: Record<string, string> = {
  draft: "gray", sent: "blue", accepted: "green", declined: "red", invoiced: "violet", expired: "amber",
  confirmed: "blue", closed: "green", void: "gray", paid: "green", partially_paid: "amber", overdue: "red",
  not_invoiced: "gray", partially_invoiced: "amber", unpaid: "red",
};
export function statusText(r: Row) {
  if (r.display_status === "overdue") return `Overdue by ${r.overdue_days} day${n(r.overdue_days) === 1 ? "" : "s"}`;
  return STATUS_LABEL[r.display_status] ?? r.display_status;
}

// ---------- amount in words (Indian system, like Zoho's "Total In Words") ----------
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen",
  "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
function two(x: number) { return x < 20 ? ONES[x] : TENS[Math.floor(x / 10)] + (x % 10 ? "-" + ONES[x % 10] : ""); }
function three(x: number) { const h = Math.floor(x / 100), r = x % 100; return [h ? ONES[h] + " Hundred" : "", r ? two(r) : ""].filter(Boolean).join(" "); }
export function inWords(num: number): string {
  let x = Math.floor(Math.abs(num));
  if (x === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(x / 10000000); x %= 10000000;
  const lakh = Math.floor(x / 100000); x %= 100000;
  const thousand = Math.floor(x / 1000); x %= 1000;
  if (crore) parts.push(inWords(crore) + " Crore");
  if (lakh) parts.push(two(lakh) + " Lakh");
  if (thousand) parts.push(two(thousand) + " Thousand");
  if (x) parts.push(three(x));
  return parts.join(" ");
}
export function amountInWords(v: unknown) {
  const t = r2(Math.abs(n(v)));
  const rupees = Math.floor(t), paise = Math.round((t - rupees) * 100);
  return `Indian Rupee ${inWords(rupees)}${paise ? ` and ${two(paise)} Paise` : ""} Only`;
}

/** Customer statement lines: invoices (debit), payments and TDS (credit), by date. */
export function statementLines(docs: Row[], pays: Row[]) {
  const out: Row[] = [];
  for (const d of docs) if (d.doc_type === "invoice" && !d.is_void && d.status !== "draft")
    out.push({ date: d.doc_date, type: "Invoice", ref: d.doc_no, details: `${d.project_code ?? ""}${d.due_date ? ` · due ${fmtDate(d.due_date)}` : ""}`, debit: n(d.total), credit: 0, sort: 0 });
  for (const p of pays) if (!p.is_void) {
    out.push({ date: p.txn_date, type: "Payment Received", ref: p.txn_no, details: p.invoice_nos ? `for ${p.invoice_nos}` : "Advance / credit", debit: 0, credit: n(p.amount), sort: 1 });
    if (n(p.tds_amount)) out.push({ date: p.txn_date, type: "TDS deducted", ref: p.txn_no, details: "Tax deducted by customer", debit: 0, credit: n(p.tds_amount), sort: 2 });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.sort - b.sort);
}


/** Supplier / contractor statement lines: bills (what we owe, +) and payments made (−), oldest first; a bill before a payment on the same day.
 *  bills: v_bill_balances rows; pays: v_transactions rows of the party. Void entries are left out. */
export function partyStatementLines(bills: Row[], pays: Row[]) {
  const out: Row[] = [];
  for (const b of bills) if (!b.is_void)
    out.push({ date: b.bill_date, type: "Bill", ref: b.bill_no, details: [b.vendor_ref ? `Supplier bill no. ${b.vendor_ref}` : "", b.project_code ?? ""].filter(Boolean).join(" · "), debit: n(b.total), credit: 0, sort: 0 });
  for (const p of pays) if (!p.is_void && ["supplier_payment", "contractor_payment"].includes(p.category))
    out.push({ date: p.txn_date, type: "Payment Made", ref: p.txn_no, details: [p.account_name, p.reference ? `ref ${p.reference}` : "", p.project_code ?? ""].filter(Boolean).join(" · "), debit: 0, credit: n(p.amount), sort: 1 });
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.sort - b.sort);
}
