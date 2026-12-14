/** Natural order: numbers inside text compare as numbers, so L-007 < L-18 < L-100 (no renumbering needed). */
export const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export type WorkerSort = { by: "code" | "name"; desc: boolean };
export const WORKER_SORT_KEY = "bw.att.sort";
export function loadWorkerSort(): WorkerSort {
  try { const s = JSON.parse(localStorage.getItem(WORKER_SORT_KEY) ?? ""); if (s?.by === "code" || s?.by === "name") return { by: s.by, desc: !!s.desc }; } catch { /* ignore */ }
  return { by: "code", desc: false };
}
export function saveWorkerSort(s: WorkerSort) { try { localStorage.setItem(WORKER_SORT_KEY, JSON.stringify(s)); } catch { /* ignore */ } }
/** Compare two workers by code or name (the other one breaks ties). */
export function compareWorkers(s: WorkerSort, a: { code?: string | null; name?: string | null }, b: { code?: string | null; name?: string | null }) {
  const c = s.by === "code"
    ? natural.compare(a.code ?? "", b.code ?? "") || natural.compare(a.name ?? "", b.name ?? "")
    : natural.compare(a.name ?? "", b.name ?? "") || natural.compare(a.code ?? "", b.code ?? "");
  return s.desc ? -c : c;
}
