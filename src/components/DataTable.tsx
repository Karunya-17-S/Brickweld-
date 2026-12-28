import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Download, Printer, Search } from "lucide-react";
import { cx, Empty, Loading, ErrorBox } from "./ui";
import { inr, n, fmtDate } from "@/lib/format";
import { natural } from "@/lib/sort";
import { downloadCsv } from "@/lib/csv";
import { useList, type Row } from "@/lib/data";
import { printList } from "@/lib/printDoc";

/** Columns whose values are short and should never wrap (dates, document numbers, codes). */
const NOWRAP = /(date|_no|^no$|code|^at$|phone|status|mode|amount|total|balance)/;

export interface Col<T = Row> {
  key: string;
  header: ReactNode;
  render?: (r: T) => ReactNode;
  /** value used for sort, search and CSV */
  value?: (r: T) => string | number | null | undefined;
  align?: "left" | "right" | "center";
  money?: boolean;
  total?: boolean;
  width?: string;
  hideOnPrint?: boolean;
  /** only on the printout / export (e.g. a Void note) */
  hideOnScreen?: boolean;
  csv?: boolean;
}

interface Props<T> {
  rows: T[] | undefined;
  cols: Col<T>[];
  loading?: boolean;
  error?: unknown;
  onRowClick?: (r: T) => void;
  rowKey?: (r: T) => string;
  search?: boolean;
  searchPlaceholder?: string;
  exportName?: string;
  emptyTitle?: string;
  emptyHint?: string;
  emptyAction?: ReactNode;
  defaultSort?: { key: string; desc?: boolean };
  rowClass?: (r: T) => string | undefined;
  toolbar?: ReactNode;
  dense?: boolean;
  /** heading on the printed page (default: from exportName) */
  printTitle?: string;
  /** e.g. "1 Dec 2026 – 22 Dec 2026" or "As on 22 Dec 2026 · Site: Shed" (default: as on today) */
  printSubtitle?: string;
  /** a fixed first line (e.g. Opening balance): values by column key; not sorted, searched or totalled */
  leadRow?: Record<string, string | number | null>;
  /** a fixed last line under the totals (e.g. Closing balance) */
  tailRow?: Record<string, string | number | null>;
}

export function DataTable<T extends Row>({ rows, cols, loading, error, onRowClick, rowKey, search = true, searchPlaceholder = "Search…",
  exportName, emptyTitle = "Nothing here yet", emptyHint, emptyAction, defaultSort, rowClass, toolbar, dense, printTitle, printSubtitle, leadRow, tailRow }: Props<T>) {
  const company = useList("company_settings", { order: [{ col: "id" }], enabled: !!exportName });
  const [q, setQ] = useState("");
  const [sort, setSort] = useState(defaultSort ?? null);

  const valueOf = (c: Col<T>, r: T) => (c.value ? c.value(r) : r[c.key]);

  const filtered = useMemo(() => {
    let list = rows ?? [];
    const s = q.trim().toLowerCase();
    if (s) list = list.filter(r => cols.some(c => String(valueOf(c, r) ?? "").toLowerCase().includes(s)));
    if (sort) {
      const c = cols.find(x => x.key === sort.key);
      if (c) {
        list = [...list].sort((a, b) => {
          const va = valueOf(c, a), vb = valueOf(c, b);
          const num = typeof va === "number" || typeof vb === "number" || c.money;
          // text sorts "naturally": L-007, L-18, L-100 (numbers inside text compare as numbers)
          const r = num ? Math.sign(n(va) - n(vb)) : natural.compare(String(va ?? ""), String(vb ?? ""));
          return sort.desc ? -r : r;
        });
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, q, sort, cols]);

  const fixed = !q.trim() && !sort;
  const lead = fixed ? leadRow : undefined, tail = fixed ? tailRow : undefined;
  const fixedCell = (c: Col<T>, v: string | number | null | undefined) => v == null || v === "" ? "" : c.money && typeof v === "number" ? inr(v) : String(v);
  const hasTotals = cols.some(c => c.total);
  const totals = useMemo(() => {
    const t: Record<string, number> = {};
    for (const c of cols) if (c.total) t[c.key] = filtered.reduce((s, r) => s + n(valueOf(c, r)), 0);
    return t;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, cols]);

  function exportCsv() {
    const cs = cols.filter(c => c.csv !== false);
    downloadCsv(exportName ?? "export", cs.map(c => typeof c.header === "string" ? c.header : c.key),
      filtered.map(r => cs.map(c => { const v = valueOf(c, r); return v ?? ""; })));
  }

  function printTable() {
    const cs = cols.filter(c => c.csv !== false && !c.hideOnPrint);
    const title = printTitle ?? (exportName ?? "List").replace(/_/g, " ").replace(/^\w/, ch => ch.toUpperCase());
    printList({ company: company.data?.[0], title, subtitle: [printSubtitle, q.trim() ? `Search: “${q.trim()}”` : ""].filter(Boolean).join(" · ") || undefined,
      lead: lead ? cs.map(c => lead[c.key] ?? "") : undefined, tail: tail ? cs.map(c => tail[c.key] ?? "") : undefined,
      cols: cs.map(c => ({ header: typeof c.header === "string" ? c.header : c.key, money: c.money, total: c.total, align: c.align === "right" ? "right" : undefined })),
      rows: filtered.map(r => cs.map(c => {
        const v = valueOf(c, r);
        if (v == null || v === "") return "";
        if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return fmtDate(v);           // dates as on screen
        if (typeof v === "string" && /status|type|mode/.test(c.key) && /^[a-z_]+$/.test(v)) return v.replace(/_/g, " ");
        return v as string | number;
      })) });
  }

  const screenCols = cols.filter(c => !c.hideOnScreen);
  const pad = dense ? "py-2" : "";
  return (
    <div className="bg-white">
      {(search || exportName || toolbar) && (
        <div className="no-print flex flex-wrap items-center gap-2 px-4 py-2.5">
          {search && (
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder={searchPlaceholder} className="input py-1.5 pl-8" />
            </div>
          )}
          <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
            {toolbar}
            {exportName && (rows?.length ?? 0) > 0 && (
              <button className="btn-ghost py-1.5" onClick={exportCsv} title="Download for Excel"><Download className="h-4 w-4" /> Export</button>
            )}
            {exportName && (rows?.length ?? 0) > 0 && (
              <button className="btn-ghost py-1.5" onClick={printTable} title="Print, or choose “Save as PDF” in the print window"><Printer className="h-4 w-4" /> Print / PDF</button>
            )}
          </div>
        </div>
      )}
      <ErrorBox error={error} />
      {loading ? <Loading /> : filtered.length === 0 ? (
        <Empty title={q ? "No matches" : emptyTitle} hint={q ? `Nothing matches “${q}”.` : emptyHint} action={q ? undefined : emptyAction} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead className="sticky top-0 z-[1]">
              <tr>
                {screenCols.map(c => (
                  <th key={c.key} style={{ width: c.width }}
                    className={cx("th cursor-pointer select-none hover:text-ink-900", c.align === "right" || c.money ? "text-right" : c.align === "center" ? "text-center" : "", c.hideOnPrint && "no-print")}
                    onClick={() => setSort(s => s?.key === c.key ? (s.desc ? null : { key: c.key, desc: true }) : { key: c.key })}>
                    <span className="inline-flex items-center gap-1">
                      {c.header}
                      {sort?.key === c.key && (sort.desc ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {lead && <tr className="bg-slate-50/70 font-medium" data-testid="lead-row">{screenCols.map(c => <td key={c.key} className={cx("td", (c.money || NOWRAP.test(c.key)) && "whitespace-nowrap", c.align === "right" || c.money ? "text-right tabular-nums" : "", c.hideOnPrint && "no-print")}>{fixedCell(c, lead[c.key])}</td>)}</tr>}
              {filtered.map((r, i) => (
                <tr key={rowKey ? rowKey(r) : (r.id as string) ?? i}
                  onClick={onRowClick ? () => onRowClick(r) : undefined}
                  className={cx("group", onRowClick && "cursor-pointer hover:bg-brand-50/40", rowClass?.(r))}>
                  {screenCols.map(c => (
                    <td key={c.key} className={cx("td", pad, (c.money || NOWRAP.test(c.key)) && "whitespace-nowrap", c.align === "right" || c.money ? "text-right tabular-nums" : c.align === "center" ? "text-center" : "", c.hideOnPrint && "no-print")}>
                      {c.render ? c.render(r) : c.money ? inr(valueOf(c, r)) : (valueOf(c, r) ?? "—")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            {hasTotals && (
              <tfoot>
                <tr className="bg-slate-50 font-semibold">
                  {screenCols.map((c, i) => (
                    <td key={c.key} className={cx("px-4 py-2.5 text-sm", c.align === "right" || c.money ? "text-right tabular-nums" : "", c.hideOnPrint && "no-print")}>
                      {c.total ? (c.money !== false ? inr(totals[c.key]) : totals[c.key]) : i === 0 ? `Total (${filtered.length})` : ""}
                    </td>
                  ))}
                </tr>
                {tail && <tr className="bg-slate-100 font-semibold" data-testid="tail-row">{screenCols.map(c => <td key={c.key} className={cx("px-4 py-2.5 text-sm whitespace-nowrap", c.align === "right" || c.money ? "text-right tabular-nums" : "", c.hideOnPrint && "no-print")}>{fixedCell(c, tail[c.key])}</td>)}</tr>}
              </tfoot>
            )}
          </table>
        </div>
      )}
    </div>
  );
}
