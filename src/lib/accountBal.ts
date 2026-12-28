import { n } from "./format";
import type { Row } from "./data";

/** Bank / petty cash balance rules — the same everywhere (Bank & cash card, cash book, account statement, dashboard):
 *  balance = opening balance (as on the account's opening date) + entries dated ON or AFTER the opening date.
 *  An entry dated before the opening date is already inside the opening balance, so it does not move the balance. */
export const countsInBalance = (acc: Row | undefined, date: string) => !acc?.opening_date || date >= acc.opening_date;
export const effect = (r: Row) => (r.is_void ? 0 : r.direction === "in" ? n(r.amount) : -n(r.amount));

/** Balance at the start of `from` (before any entry dated `from`). `txns`: the account's entries (any dates, void allowed). */
export function balanceBefore(acc: Row | undefined, txns: Row[], from: string) {
  const v = n(acc?.opening_balance) + txns.filter(r => r.txn_date < from && countsInBalance(acc, r.txn_date)).reduce((s, r) => s + effect(r), 0);
  return Math.round(v * 100) / 100;
}

/** Adds `running` (balance after the entry) to entries sorted oldest first; entries before the opening date get running = null. */
export function withRunning<T extends Row>(acc: Row | undefined, opening: number, rows: T[]): (T & { running: number | null })[] {
  let bal = opening;
  return rows.map(r => {
    if (!countsInBalance(acc, r.txn_date)) return { ...r, running: null };
    bal = Math.round((bal + effect(r)) * 100) / 100;
    return { ...r, running: bal };
  });
}
