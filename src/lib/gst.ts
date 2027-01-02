import { useList, type Row } from "./data";
import { n } from "./format";

const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
export const GST_SOURCE_LABEL: Record<string, string> = { sales: "Sales invoices", supplier: "Supplier bills", contractor: "Contractor bills", expense: "Expenses (shop bills)" };

/** Every line carrying GST in the period (database view v_gst_lines: CGST / SGST / IGST already split). */
export function useGstLines(from: string, to: string, project?: string) {
  return useList("v_gst_lines", { select: "side,source,doc_id,doc_no,doc_date,project_id,party_id,gst_type,gst_percent,amount,tax,cgst,sgst,igst,hsn",
    eq: { project_id: project || undefined }, gte: { doc_date: from }, lte: { doc_date: to } });
}

/** The GST summary: by side × month × rate, by source, and output − input. Used by Reports → GST summary and the GST bills tab. */
export function summariseGst(lines: Row[]) {
  const m = new Map<string, Row>(); const src = new Map<string, Row>();
  const net = { out: { cgst: 0, sgst: 0, igst: 0 }, in: { cgst: 0, sgst: 0, igst: 0 } };
  for (const l of lines) {
    const side = l.side as "out" | "in", month = String(l.doc_date).slice(0, 7), rate = n(l.gst_percent);
    const k = `${side}|${month}|${rate}`;
    const r = m.get(k) ?? { side, month, rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, gst: 0 };
    const source = GST_SOURCE_LABEL[l.source] ?? l.source;
    const s2 = src.get(source) ?? { side, source, taxable: 0, cgst: 0, sgst: 0, igst: 0, gst: 0 };
    for (const o of [r, s2]) { o.taxable = r2(o.taxable + n(l.amount)); o.cgst = r2(o.cgst + n(l.cgst)); o.sgst = r2(o.sgst + n(l.sgst)); o.igst = r2(o.igst + n(l.igst)); o.gst = r2(o.gst + n(l.tax)); }
    m.set(k, r); src.set(source, s2);
    net[side].cgst = r2(net[side].cgst + n(l.cgst)); net[side].sgst = r2(net[side].sgst + n(l.sgst)); net[side].igst = r2(net[side].igst + n(l.igst));
  }
  const rows = [...m.values()].sort((a, b) => (a.side === b.side ? 0 : a.side === "out" ? -1 : 1) || a.month.localeCompare(b.month) || a.rate - b.rate);
  const bySource = [...src.values()].sort((a, b) => (a.side === b.side ? 0 : a.side === "out" ? -1 : 1) || a.source.localeCompare(b.source));
  const total = (side: "out" | "in") => r2(net[side].cgst + net[side].sgst + net[side].igst);
  return { rows, bySource, net, output: total("out"), input: total("in") };
}

/** CGST / SGST / IGST of one line — the database's rule (CGST = half rounded, SGST = the rest). */
export function lineSplit(tax: number, type?: string | null) {
  const cents = Math.round(n(tax) * 100);
  if (type === "inter") return { cgst: 0, sgst: 0, igst: cents / 100 };
  const c = Math.sign(cents) * Math.round(Math.abs(cents) / 2);
  return { cgst: c / 100, sgst: (cents - c) / 100, igst: 0 };
}
