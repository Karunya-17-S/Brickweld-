import { Badge } from "@/components/ui";
import { inr, n } from "@/lib/format";
import type { Row } from "@/lib/data";

/** GST status of a bill / invoice row from v_gst_docs / v_bills_gst (rates, igst, gst, gstin). */
export function gstLabel(r: Row) {
  const rates = ((r.rates ?? []) as unknown[]).map(x => n(x)).filter(x => x > 0);
  if (rates.length) return `${n(r.igst) > 0 ? "IGST " : ""}${rates.map(x => `${Number(x.toFixed(2))}%`).join(" + ")}`;
  return r.gstin || r.source === "sales" ? "No GST (0% lines)" : "No GST · GSTIN missing";
}
export const hasGst = (r: Row) => n(r.gst) !== 0 || ((r.rates ?? []) as unknown[]).some(x => n(x) > 0);

/** green "18%" / "5% + 18%" / "IGST 18%"; amber "No GST · GSTIN missing"; grey "No GST (0% lines)" */
export function GstChip({ r }: { r: Row }) {
  const label = gstLabel(r);
  const tone = hasGst(r) ? "green" : label.includes("GSTIN missing") ? "amber" : "gray";
  return <span className="whitespace-nowrap"><Badge tone={tone}>{label}</Badge></span>;
}

/** "10 bills carry no GST (₹1,44,856.00) · 5 suppliers have no GSTIN" */
export function noGstSummary(rows: Row[], what = "bills", who = "suppliers") {
  const live = rows.filter(r => !r.is_void);
  const no = live.filter(r => !hasGst(r));
  const noGstin = new Set(live.filter(r => !r.gstin && r.party_id).map(r => r.party_id));
  const parts: string[] = [];
  parts.push(no.length ? `${no.length} ${no.length === 1 ? what.replace(/s$/, "") : what} carry no GST (${inr(no.reduce((s, r) => s + n(r.total), 0))})` : `Every ${what.replace(/s$/, "")} here carries GST`);
  if (noGstin.size) parts.push(`${noGstin.size} ${noGstin.size === 1 ? who.replace(/s$/, "") : who} ha${noGstin.size === 1 ? "s" : "ve"} no GSTIN (add it in Masters)`);
  return parts.join(" · ");
}
