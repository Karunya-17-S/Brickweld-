import { useList } from "@/lib/data";
import { inr, n } from "@/lib/format";
import { Select } from "./ui";

/** intra = same state → CGST + SGST (half each); inter = other state → IGST (full). */
export type GstType = "intra" | "inter";
export const GST_TYPE_LABEL: Record<GstType, string> = { intra: "Within state (CGST + SGST)", inter: "Other state (IGST)" };

/** Same rule as the database: different first-2-digit state codes in the two GSTINs → IGST. */
export function gstTypeFor(companyGstin?: string | null, partyGstin?: string | null): GstType {
  const a = (companyGstin ?? "").slice(0, 2), b = (partyGstin ?? "").slice(0, 2);
  return /^\d\d$/.test(a) && /^\d\d$/.test(b) && a !== b ? "inter" : "intra";
}

/** The company's GST state code (from its GSTIN, else Settings, else Tamil Nadu 33). */
export function useCompanyState() {
  const s = useList("company_settings", { select: "id,gstin,state_code", order: [{ col: "id" }] });
  const r = s.data?.[0];
  return (/^\d\d/.test(r?.gstin ?? "") ? String(r!.gstin).slice(0, 2) : r?.state_code) || "33";
}

export function useCompanyGstin() {
  const s = useList("company_settings", { select: "id,gstin", order: [{ col: "id" }] });
  return (s.data?.[0]?.gstin as string | undefined) ?? "";
}

export function GstTypeSelect({ value, onChange, className, disabled }: { value: GstType; onChange: (v: GstType) => void; className?: string; disabled?: boolean }) {
  return (
    <Select className={className} value={value} disabled={disabled} onChange={e => onChange(e.target.value as GstType)}>
      <option value="intra">{GST_TYPE_LABEL.intra}</option>
      <option value="inter">{GST_TYPE_LABEL.inter}</option>
    </Select>
  );
}

const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
/** GST on one line, as the database works it out: within state CGST and SGST are each rounded (always equal); other state = IGST. */
export function lineGst(amount: number, gstPercent: number, type: GstType | string | null | undefined) {
  const a = r2(n(amount)), g = n(gstPercent);
  return type === "inter" ? r2(a * g / 100) : 2 * r2(a * g / 200);
}

/** Split of a GST amount for display. */
export function gstSplit(tax: number, type: GstType | string | null | undefined) {
  const t = n(tax);
  if (type === "inter") return { cgst: 0, sgst: 0, igst: t };
  const half = Math.round(t * 50) / 100; // half, to the paisa
  return { cgst: half, sgst: Math.round((t - half) * 100) / 100, igst: 0 };
}

/** The GST rows of a totals box: CGST + SGST, or IGST. */
export function GstLines({ tax, type, className = "flex justify-between" }: { tax: number; type: GstType | string | null | undefined; className?: string }) {
  const s = gstSplit(tax, type);
  if (n(tax) === 0) return <div className={className}><span className="text-ink-500">GST</span><span className="tabular-nums">{inr(0)}</span></div>;
  return type === "inter"
    ? <div className={className}><span className="text-ink-500">IGST</span><span className="tabular-nums">{inr(s.igst)}</span></div>
    : <>
        <div className={className}><span className="text-ink-500">CGST</span><span className="tabular-nums">{inr(s.cgst)}</span></div>
        <div className={className}><span className="text-ink-500">SGST</span><span className="tabular-nums">{inr(s.sgst)}</span></div>
      </>;
}
