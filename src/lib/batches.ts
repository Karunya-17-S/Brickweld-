import type { Row } from "./data";
import { fmtDate, n } from "./format";

/** Wage payments / advances paid to several workers together share a batch_id.
 *  In money lists (cash book, day book, statements) a batch is shown as ONE line —
 *  one bank / petty cash entry — with the per-worker split kept inside `lines`.
 *  Worker balances, the wage register and the P&L still use each worker's own record. */
const BATCHED = new Set(["wage_payment", "labour_advance", "salary_payment"]);

export function groupWageBatches(rows: Row[]): Row[] {
  const groups = new Map<string, Row[]>();
  for (const r of rows) if (r.batch_id && BATCHED.has(r.category)) groups.set(r.batch_id, [...(groups.get(r.batch_id) ?? []), r]);
  const out: Row[] = [];
  const done = new Set<string>();
  for (const r of rows) {
    const g = r.batch_id && BATCHED.has(r.category) ? groups.get(r.batch_id)! : null;
    if (!g || g.length < 2) { out.push(r); continue; }
    if (done.has(r.batch_id)) continue;
    done.add(r.batch_id);
    out.push(batchRow(g));
  }
  return out;
}

export function batchRow(g: Row[]): Row {
  const live = g.filter(x => !x.is_void);
  const nos = g.map(x => String(x.txn_no ?? "")).sort();
  const first = g[0];
  const codes = [...new Set(g.map(x => x.project_code).filter(Boolean))];
  const what = first.category === "wage_payment" ? "Wages" : first.category === "salary_payment" ? "Salaries" : "Advances";
  return {
    ...first,
    id: `batch:${first.batch_id}`,
    is_batch: true,
    lines: g,
    amount: (live.length ? live : g).reduce((t, x) => t + n(x.amount), 0),
    is_void: live.length === 0,
    void_count: g.length - live.length,
    txn_no: nos.length > 1 ? `${nos[0]} – ${nos[nos.length - 1].replace(/^TXN-/, "")}` : nos[0],
    employee_id: null,
    employee_name: `${what} · ${g.length} ${first.category === "salary_payment" ? "staff" : "workers"}`,
    project_code: codes.length === 1 ? codes[0] : codes.length ? "Several" : null,
    description: [first.team_name, first.week_start ? `week of ${fmtDate(first.week_start)}` : null].filter(Boolean).join(" · ") || null,
  };
}
