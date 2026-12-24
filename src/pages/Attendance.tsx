import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, CheckCheck, Printer, Users, Plus, ArrowUp, ArrowDown, Pencil, Trash2, Upload } from "lucide-react";
import { useList, useRpc, useAction, rpc, insertRow, type Row } from "@/lib/data";
import { useAuth } from "@/lib/auth";
import { can } from "@/lib/perms";
import { addDays, dayName, dayNum, fmtDate, inr, n, qty, todayISO, weekStartOf, monthStart, monthEnd, parseISO, toISO } from "@/lib/format";
import { dayValue, timeWarning } from "@/lib/dayValue";
import { PageHeader, Tabs, Toolbar, MiniField, Select, Input, Modal, Field, Spinner, Loading, Empty, Badge, cx, MoneyInput, ReasonDialog } from "@/components/ui";
import { ProjectSelect, projectLabel, TeamSelect, useProjects, useEmployees, useTeams, AccountSelect, ModeSelect, CategorySelect, useCategories } from "@/components/pickers";
import { useForms } from "@/components/FormHost";
import { ImportDialog } from "@/components/ImportDialog";
import { toast } from "@/components/toast";
import { compareWorkers, loadWorkerSort, saveWorkerSort, type WorkerSort } from "@/lib/sort";

type View = "sheet" | "wages" | "month" | "salary";

/** All of a worker's entries for one day (one per site), summed: day_value = total, is_leave = whole-day leave. */
function buildDayMap(rows: Row[] | undefined) {
  const m = new Map<string, Row>();
  for (const a of rows ?? []) {
    const k = a.employee_id + a.work_date;
    const c = m.get(k) ?? { day_value: 0, is_leave: false, entries: [] as Row[] };
    c.day_value = n(c.day_value) + n(a.day_value); c.is_leave = c.is_leave || a.is_leave; c.entries.push(a);
    m.set(k, c);
  }
  return m;
}
const markOf = (r?: Row) => !r ? "" : r.is_leave ? "L" : n(r.day_value) === 0 ? "A" : n(r.day_value) === 0.5 ? "½" : qty(r.day_value);
const valueText = (e: Row) => e.is_leave ? "leave" : n(e.day_value) === 0 ? "absent" : n(e.day_value) === 0.5 ? "½ day" : `${qty(e.day_value)} day`;

/** Site label everywhere: the project's name (code as a fallback; never blank). */
function useSiteLabels() {
  const projects = useProjects();
  return useMemo(() => {
    const m = new Map<string, Row>((projects.data ?? []).map(p => [p.id, p]));
    const name = (id?: string | null) => { const p = id ? m.get(id) : null; return p ? (p.name || p.code || "Site") : "Unknown site (removed)"; };
    const full = (id?: string | null) => { const p = id ? m.get(id) : null; return p ? projectLabel(p) : "Unknown site (removed)"; };
    return { name, full };
  }, [projects.data]);
}

export function AttendancePage() {
  const { role } = useAuth();
  const fin = can.money(role);
  const [sp, setSp] = useSearchParams();
  const view = (sp.get("view") as View) || "sheet";
  const settings = useList("company_settings", { select: "week_start,full_day_hours,ot_day_hours,half_day_hours", order: [{ col: "week_start" }] });
  const ws = n(settings.data?.[0]?.week_start ?? 0);
  const [week, setWeek] = useState(() => weekStartOf(todayISO(), 0));
  useEffect(() => { setWeek(w => weekStartOf(w, ws)); }, [ws]);
  const [projectId, setProjectId] = useState(() => localStorage.getItem("bw.att.project") ?? "");
  const projectsQ = useProjects();
  useEffect(() => {
    // Default to the first running site so supervisors land on a usable sheet.
    if (view !== "sheet" || projectId || !projectsQ.data) return;
    const first = projectsQ.data.find(p => p.kind === "site" && p.status === "active") ?? projectsQ.data.find(p => p.kind === "site" && p.status !== "completed");
    if (first) setProjectId(first.id);
  }, [projectsQ.data, projectId, view]);
  useEffect(() => { try { localStorage.setItem("bw.att.project", projectId); } catch { /* ignore */ } }, [projectId]);
  const [filterProject, setFilterProject] = useState(""); // wages & monthly views: all sites unless chosen
  const [teamId, setTeamId] = useState("");
  const [month, setMonth] = useState(todayISO().slice(0, 7));
  const [sort, setSortState] = useState<WorkerSort>(loadWorkerSort);
  const [imp, setImp] = useState(false);
  const setSort = (v: WorkerSort) => { setSortState(v); saveWorkerSort(v); };

  const viewLabel = view === "month" ? "Monthly register" : view === "salary" ? "Office salary" : view === "wages" ? "Wages & payments" : "Weekly attendance";
  const period = view === "month" || view === "salary" ? fmtDate(`${month}-01`).replace(/^\d+ /, "") : `Week of ${fmtDate(week)} – ${fmtDate(addDays(week, 6))}`;
  const siteLabel = view === "sheet" ? (projectsQ.data ?? []).find(p => p.id === projectId)?.name : view !== "salary" && filterProject ? (projectsQ.data ?? []).find(p => p.id === filterProject)?.name : "";
  return (
    <div data-print-title={[viewLabel, period, siteLabel].filter(Boolean).join(" · ")}>
      <PageHeader title={<><span className="print:hidden">Attendance</span><span className="hidden print:inline">{viewLabel}</span></>}
        subtitle={[period, siteLabel].filter(Boolean).join(" · ")}
        actions={<>
          {view === "sheet" && <button className="btn-secondary" onClick={() => setImp(true)}><Upload className="h-4 w-4" /> Import CSV</button>}
          <button className="btn-secondary" onClick={() => window.print()}><Printer className="h-4 w-4" /> Print</button></>}>
        <Tabs value={view} onChange={v => setSp({ view: v })} tabs={[
          { key: "sheet", label: "Weekly attendance" }, { key: "wages", label: "Wages & payments", hidden: !fin }, { key: "month", label: "Monthly register" },
          { key: "salary", label: "Office salary", hidden: !fin },
        ]} />
      </PageHeader>
      <Toolbar>
        {view !== "month" && view !== "salary" ? (
          <MiniField label="Week">
            <div className="flex items-center gap-1">
              <button className="btn-secondary px-2 py-1.5" onClick={() => setWeek(addDays(week, -7))} aria-label="Previous week"><ChevronLeft className="h-4 w-4" /></button>
              <Input type="date" className="w-40 py-1.5" value={week} onChange={e => e.target.value && setWeek(weekStartOf(e.target.value, ws))} />
              <button className="btn-secondary px-2 py-1.5" onClick={() => setWeek(addDays(week, 7))} aria-label="Next week"><ChevronRight className="h-4 w-4" /></button>
              <button className="btn-ghost py-1.5" onClick={() => setWeek(weekStartOf(todayISO(), ws))}>This week</button>
            </div>
          </MiniField>
        ) : (
          <MiniField label="Month"><Input type="month" className="w-44 py-1.5" value={month} onChange={e => setMonth(e.target.value)} /></MiniField>
        )}
        {view !== "salary" && <MiniField label={view === "sheet" ? "Marking for site" : "Site filter"}>
          {view === "sheet"
            ? <ProjectSelect className="w-72 py-1.5" value={projectId} onChange={setProjectId} onlyOpen placeholder="Choose a site first" />
            : <ProjectSelect className="w-72 py-1.5" value={filterProject} onChange={setFilterProject} placeholder="All sites" />}
        </MiniField>}
        <MiniField label="Team"><TeamSelect className="w-52 py-1.5" value={teamId} onChange={setTeamId} /></MiniField>
        <MiniField label="Sort workers by">
          <div className="flex gap-1">
            <Select aria-label="Sort workers by" className="w-40 py-1.5" value={sort.by} onChange={e => setSort({ ...sort, by: e.target.value as WorkerSort["by"] })}>
              <option value="code">Worker code</option><option value="name">Name</option>
            </Select>
            <button className="btn-secondary px-2 py-1.5" aria-label={sort.desc ? "Descending" : "Ascending"} title={sort.desc ? "Descending (Z→A, 9→1)" : "Ascending (A→Z, 1→9)"} onClick={() => setSort({ ...sort, desc: !sort.desc })}>
              {sort.desc ? <ArrowDown className="h-4 w-4" /> : <ArrowUp className="h-4 w-4" />}
            </button>
          </div>
        </MiniField>
      </Toolbar>
      <ImportDialog kind="attendance" open={imp} onClose={() => setImp(false)} />
      {view === "sheet" && <WeekSheet week={week} projectId={projectId} teamId={teamId} rules={settings.data?.[0]} sort={sort} setSort={setSort} />}
      {view === "wages" && fin && <WageSheet week={week} projectId={filterProject} teamId={teamId} sort={sort} />}
      {view === "month" && <MonthRegister month={month} projectId={filterProject} teamId={teamId} fin={fin} sort={sort} />}
      {view === "salary" && fin && <SalarySheet month={month} teamId={teamId} sort={sort} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
function WeekSheet({ week, projectId, teamId, rules, sort, setSort }: { week: string; projectId: string; teamId: string; rules?: Row; sort: WorkerSort; setSort: (s: WorkerSort) => void }) {
  const { role } = useAuth();
  const fin = can.money(role);
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(week, i)), [week]);
  const emps = useEmployees();
  const teams = useTeams();
  const site = useSiteLabels();
  const att = useList("attendance", { select: "id,employee_id,project_id,work_date,in_time,out_time,day_value,is_leave,notes", gte: { work_date: week }, lte: { work_date: addDays(week, 6) } });
  const [q, setQ] = useState("");
  const [cell, setCell] = useState<{ emp: Row; date: string } | null>(null);
  const [markAll, setMarkAll] = useState(false);
  const teamName = (id: string) => (teams.data ?? []).find(t => t.id === id)?.name ?? "No team";
  const map = useMemo(() => buildDayMap(att.data), [att.data]);
  /** every entry of the worker that day, this site first */
  const entriesOf = (empId: string, d: string) => [...((map.get(empId + d)?.entries as Row[] | undefined) ?? [])]
    .sort((x, y) => Number(y.project_id === projectId) - Number(x.project_id === projectId) || n(y.day_value) - n(x.day_value));
  const here = (empId: string, d: string) => entriesOf(empId, d).find(e => e.project_id === projectId);
  const workers = useMemo(() => (emps.data ?? [])
    .filter(e => (e.active || (att.data ?? []).some(a => a.employee_id === e.id)) && (!teamId || e.team_id === teamId)
      && (!q || `${e.name} ${e.code}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => teamName(a.team_id).localeCompare(teamName(b.team_id)) || compareWorkers(sort, a, b)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [emps.data, att.data, teamId, q, teams.data, sort]);
  const cellEntries = cell ? entriesOf(cell.emp.id, cell.date) : [];
  if (emps.isLoading || att.isLoading) return <Loading />;
  if (!projectId) return <Empty title="Choose the site you are marking attendance for" hint="Every attendance entry is saved against a project / site so labour cost goes to the right project. Use “Head Office” for office staff." />;
  const grouped: [string, Row[]][] = [];
  for (const w of workers) { const t = teamName(w.team_id); const g = grouped.find(x => x[0] === t); if (g) g[1].push(w); else grouped.push([t, [w]]); }
  const dayHere = (d: string) => workers.reduce((s, w) => s + n(here(w.id, d)?.day_value), 0);
  const dayAll = (d: string) => workers.reduce((s, w) => s + n(map.get(w.id + d)?.day_value), 0);
  // a day counts as leave / absent once, whatever site it was marked at
  const weekLA = (empId: string) => { let l = 0, a = 0; for (const d of days) { const r = map.get(empId + d); if (!r) continue; if (r.is_leave) l++; else if (n(r.day_value) === 0) a++; } return { l, a }; };
  const sortHead = (by: WorkerSort["by"], label: string) => (
    <button className={cx("inline-flex items-center gap-0.5 hover:text-ink-900", sort.by === by && "text-ink-900")} onClick={() => setSort(sort.by === by ? { by, desc: !sort.desc } : { by, desc: false })}
      aria-label={`Sort by ${label}`}>{label}{sort.by === by && (sort.desc ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}</button>
  );
  return (
    <div>
      <div className="no-print flex flex-wrap items-center gap-2 px-4 py-3 md:px-6">
        <Input className="w-full py-1.5 md:w-64" placeholder="Search worker…" value={q} onChange={e => setQ(e.target.value)} />
        <div className="hidden flex-1 md:block" />
        <div className="hidden md:block"><Legend /></div>
        <button className="btn-primary w-full justify-center md:w-auto" onClick={() => setMarkAll(true)}><CheckCheck className="h-4 w-4" /> Mark all present</button>
      </div>
      {workers.length > 0 && <MobileDay days={days} workers={workers} map={map} projectId={projectId} teamName={teamName} siteName={site.name} onOpen={(emp, date) => setCell({ emp, date })} />}
      {workers.length === 0 ? <Empty title="No workers" hint="Add workers in Masters → Workers." /> : (
        <div className="hidden overflow-x-auto px-6 pb-8 md:block">
          <table className="w-full min-w-[1000px] border-separate border-spacing-0 rounded-lg border border-slate-200">
            <thead>
              <tr>
                <th className="th sticky left-0 z-[2] w-56 rounded-tl-lg"><span className="flex gap-3">{sortHead("code", "Code")}{sortHead("name", "Name")}</span></th>
                {days.map(d => (
                  <th key={d} className={cx("th text-center", d === todayISO() && "bg-brand-50 text-brand-700")}>
                    <div>{dayName(d)}</div><div className="text-[15px] font-semibold normal-case tracking-normal text-ink-900">{dayNum(d)}</div>
                  </th>
                ))}
                <th className="th text-right" title={`Days at ${site.name(projectId)} only`}>Days here</th>
                <th className="th text-right" title="Leave days this week">Leave</th>
                <th className="th text-right" title="Absent days this week">Absent</th>
                <th className="th text-right" title="This week at every site, with the split by site">All sites</th>
              </tr>
            </thead>
            <tbody>
              {grouped.map(([team, list]) => (
                <FragmentRows key={team} team={team} count={list.length}>
                  {list.map(w => {
                    const total = days.reduce((s, d) => s + n(here(w.id, d)?.day_value), 0);
                    return (
                      <tr key={w.id} className="hover:bg-slate-50/60">
                        <td className="td sticky left-0 z-[1] bg-white py-2"><div className="font-medium">{w.name}</div><div className="text-xs text-ink-500">{w.code}{w.designation ? ` · ${w.designation}` : ""}{!w.active && " · inactive"}</div></td>
                        {days.map(d => {
                          const list2 = entriesOf(w.id, d);
                          const day = map.get(w.id + d);
                          const atHere = list2.some(e => e.project_id === projectId);
                          const tip = list2.length ? list2.map(e => `${valueText(e)}${!e.is_leave && n(e.day_value) > 0 ? ` — ${site.full(e.project_id)}` : ""}${e.in_time ? ` (${e.in_time}${e.out_time ? "–" + e.out_time : ""})` : ""}${e.notes ? " · " + e.notes : ""}`).join("\n") : "Click to mark";
                          return (
                            <td key={d} className="td p-1 text-center align-top">
                              <button onClick={() => setCell({ emp: w, date: d })} title={tip} aria-label={`${w.name} ${d}`}
                                className={cx("min-h-11 w-full rounded-md border px-0.5 py-1 text-sm font-semibold transition",
                                  !day ? "border-dashed border-slate-200 text-ink-300 hover:border-brand-300 hover:bg-brand-50"
                                    : day.is_leave ? "border-amber-200 bg-amber-50 text-amber-700"
                                    : n(day.day_value) === 0 ? "border-red-200 bg-red-50 text-red-600"
                                    : !atHere ? "border-slate-200 bg-slate-100 text-ink-600"
                                    : list2.length > 1 || n(day.day_value) > 1 ? "border-violet-200 bg-violet-50 text-violet-700" : "border-emerald-200 bg-emerald-50 text-emerald-700")}>
                                {!day ? <span className="print:hidden">+</span> : <>
                                  <div className="text-[15px] leading-tight">{markOf(day)}</div>
                                  {/* absent / leave is not work at a site, so no site name under it */}
                                  {list2.filter(e => !e.is_leave && n(e.day_value) > 0).map(e => (
                                    <div key={e.id} className={cx("cell-note truncate text-[10px] font-normal leading-tight", e.project_id === projectId ? "font-medium" : "opacity-80")}>
                                      {list2.length > 1 && <>{markOf(e)} </>}{site.name(e.project_id)}
                                    </div>
                                  ))}
                                </>}
                              </button>
                            </td>
                          );
                        })}
                        <td className="td text-right font-semibold tabular-nums">{qty(total)}</td>
                        {(() => { const { l, a } = weekLA(w.id); return <><td className={cx("td text-right tabular-nums", l ? "font-medium text-amber-700" : "text-ink-300")}>{l}</td><td className={cx("td text-right tabular-nums", a ? "font-medium text-red-600" : "text-ink-300")}>{a}</td></>; })()}
                        {(() => {
                          const bySite = new Map<string, number>();
                          for (const d of days) for (const e of ((map.get(w.id + d)?.entries as Row[] | undefined) ?? [])) if (n(e.day_value) > 0) bySite.set(e.project_id, (bySite.get(e.project_id) ?? 0) + n(e.day_value));
                          const all = [...bySite.values()].reduce((a, b) => a + b, 0);
                          const parts = [...bySite.entries()].sort((a, b) => b[1] - a[1]);
                          return <td className="td text-right tabular-nums" title={parts.map(([pid, v]) => `${site.full(pid)}: ${qty(v)}`).join("\n")}>
                            <div className="font-semibold">{qty(all)}</div>
                            {parts.map(([pid, v]) => <div key={pid} className={cx("max-w-[150px] truncate whitespace-nowrap text-[10.5px]", pid === projectId ? "text-ink-600" : "text-violet-700")}>{site.name(pid)} {qty(v)}</div>)}
                          </td>;
                        })()}
                      </tr>
                    );
                  })}
                </FragmentRows>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-slate-50 text-sm font-semibold">
                <td className="sticky left-0 bg-slate-50 px-4 py-2" title="Man-days marked at the selected site">Man-days here<div className="truncate text-[10.5px] font-normal text-ink-500">{site.name(projectId)}</div></td>
                {days.map(d => <td key={d} className="px-2 py-2 text-center tabular-nums">{qty(dayHere(d))}</td>)}
                <td className="px-4 py-2 text-right tabular-nums">{qty(days.reduce((s, d) => s + dayHere(d), 0))}</td>
                <td className="px-4 py-2 text-right tabular-nums text-amber-700">{workers.reduce((s, w) => s + weekLA(w.id).l, 0)}</td>
                <td className="px-4 py-2 text-right tabular-nums text-red-600">{workers.reduce((s, w) => s + weekLA(w.id).a, 0)}</td>
                <td className="px-4 py-2" />
              </tr>
              <tr className="bg-slate-50 text-sm text-ink-600">
                <td className="sticky left-0 bg-slate-50 px-4 py-2" title="Man-days of these workers at every site">Man-days, all sites</td>
                {days.map(d => <td key={d} className="px-2 py-2 text-center tabular-nums">{qty(dayAll(d))}</td>)}
                <td className="px-4 py-2" /><td className="px-4 py-2" /><td className="px-4 py-2" />
                <td className="px-4 py-2 text-right font-semibold tabular-nums">{qty(days.reduce((s, d) => s + dayAll(d), 0))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <CellEditor cell={cell ? { ...cell, entries: cellEntries } : null} projectId={projectId} onClose={() => setCell(null)} fin={fin} rules={rules} siteName={site.name} />
      <MarkAllDialog open={markAll} onClose={() => setMarkAll(false)} days={days} workers={workers} projectId={projectId} existing={map} />
    </div>
  );
}

/** Phone view: one day at a time, big tap targets. Same save_attendance RPC as the grid. */
function MobileDay({ days, workers, map, projectId, teamName, siteName, onOpen }: {
  days: string[]; workers: Row[]; map: Map<string, Row>; projectId: string; teamName: (id: string) => string; siteName: (id: string) => string;
  onOpen: (emp: Row, date: string) => void;
}) {
  const [day, setDay] = useState(() => days.includes(todayISO()) ? todayISO() : days[0]);
  useEffect(() => { if (!days.includes(day)) setDay(days.includes(todayISO()) ? todayISO() : days[0]); }, [days, day]);
  const save = useAction((a: { emp: string; dv: number; leave?: boolean }) => rpc("save_attendance", {
    p_rows: [{ employee_id: a.emp, project_id: projectId, work_date: day, day_value: a.dv, is_leave: !!a.leave, in_time: null, out_time: null }], p_overwrite: true }));
  const marked = workers.filter(w => map.has(w.id + day)).length;
  const opts: [string, number, boolean, string][] = [["P", 1, false, "bg-emerald-600"], ["½", 0.5, false, "bg-sky-600"], ["1.5", 1.5, false, "bg-violet-600"], ["A", 0, false, "bg-red-600"], ["L", 0, true, "bg-amber-500"]];
  return (
    <div className="px-4 pb-8 md:hidden">
      <div className="-mx-4 mb-3 flex gap-1.5 overflow-x-auto px-4 pb-1">
        {days.map(d => (
          <button key={d} onClick={() => setDay(d)} className={cx("flex w-12 shrink-0 flex-col items-center rounded-lg border py-1.5 text-xs", d === day ? "border-brand-500 bg-brand-500 text-white" : "border-slate-200 text-ink-600", d === todayISO() && d !== day && "border-brand-300")}>
            <span>{dayName(d)}</span><span className="text-base font-semibold">{dayNum(d)}</span>
          </button>
        ))}
      </div>
      <div className="mb-2 text-xs text-ink-500">{marked} of {workers.length} marked for {fmtDate(day)}</div>
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
        {workers.map(w => {
          const all = (map.get(w.id + day)?.entries as Row[] | undefined) ?? [];
          const r = all.find(e => e.project_id === projectId);
          const oth = all.filter(e => e.project_id !== projectId);
          const cur = !r ? null : r.is_leave ? "L" : n(r.day_value) === 0 ? "A" : n(r.day_value) === 0.5 ? "½" : n(r.day_value) > 1 ? "1.5" : "P";
          return (
            <div key={w.id} className="px-3 py-2.5">
              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <button className="min-w-0 truncate text-left text-sm font-medium" onClick={() => onOpen(w, day)}>{w.name}</button>
                <span className={cx("shrink-0 text-[11px]", oth.length ? "font-medium text-violet-700" : "text-ink-400")}>{oth.length ? `also ${oth.map(o => `${markOf(o)} ${siteName(o.project_id)}`).join(", ")}` : teamName(w.team_id)}</span>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {opts.map(([l, dv, leave, bg]) => (
                  <button key={l} disabled={save.isPending} onClick={() => save.mutate({ emp: w.id, dv, leave })}
                    className={cx("h-10 rounded-md border text-sm font-semibold", cur === l ? `${bg} border-transparent text-white` : "border-slate-300 bg-white text-ink-600 active:bg-slate-100")}>{l}</button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 text-[11px] text-ink-400">P = present · ½ = half day · 1.5 = overtime · A = absent · L = leave. A worker at two sites: mark ½ here and ½ (or 1) at the other site. Tap a name for in/out time or a note.</div>
    </div>
  );
}

function FragmentRows({ team, count, children }: { team: string; count: number; children: React.ReactNode }) {
  return <>
    <tr><td colSpan={12} className="border-b border-slate-200 bg-slate-50 px-4 py-1.5 text-xs font-semibold uppercase tracking-wide text-ink-500"><Users className="mr-1.5 inline h-3.5 w-3.5" />{team} · {count}</td></tr>
    {children}
  </>;
}

function Legend() {
  const x = (c: string, t: string, l: string) => <span className="flex items-center gap-1"><span className={cx("grid h-5 w-6 place-items-center rounded border text-[11px] font-semibold", c)}>{t}</span>{l}</span>;
  return <div className="flex flex-wrap items-center gap-3 text-xs text-ink-500">
    {x("border-emerald-200 bg-emerald-50 text-emerald-700", "1", "Present")}{x("border-violet-200 bg-violet-50 text-violet-700", "1.5", "Overtime")}
    {x("border-red-200 bg-red-50 text-red-600", "A", "Absent")}{x("border-amber-200 bg-amber-50 text-amber-700", "L", "Leave")}{x("border-slate-200 bg-slate-100 text-ink-600", "1", "Other site")}
  </div>;
}

/**
 * One worker, one day: every saved entry (all sites) is listed. Edit or remove exactly that entry (by its id),
 * whatever site is selected above; "Add entry" makes a new one. Nothing is added by mistake when correcting.
 */
function CellEditor({ cell, projectId, onClose, fin, rules, siteName }: {
  cell: { emp: Row; date: string; entries: Row[] } | null; projectId: string; onClose: () => void; fin: boolean; rules?: Row; siteName: (id: string) => string;
}) {
  const [target, setTarget] = useState<string>("new");   // entry id being edited, or "new"
  const [f, setF] = useState<Row>({});
  const [del, setDel] = useState<Row | null>(null);
  const entries = cell?.entries ?? [];
  const cur = entries.find(e => e.id === target);
  const load = (id: string) => {
    const e = entries.find(x => x.id === id);
    setTarget(e ? e.id : "new");
    const freeSite = entries.some(x => x.project_id === projectId) ? "" : projectId;
    setF(e ? { project_id: e.project_id, in_time: e.in_time ?? "", out_time: e.out_time ?? "", day_value: String(n(e.day_value)), is_leave: !!e.is_leave, notes: e.notes ?? "" }
           : { project_id: freeSite, in_time: "", out_time: "", day_value: "1", is_leave: false, notes: "" });
  };
  // open on this site's entry; otherwise the only / first entry of the day; otherwise a new entry
  useEffect(() => {
    if (!cell) return;
    const first = cell.entries.find(e => e.project_id === projectId) ?? cell.entries[0];
    load(first?.id ?? "new");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cell?.emp.id, cell?.date, projectId]);
  const r = { fullDay: n(rules?.full_day_hours ?? 8), otDay: n(rules?.ot_day_hours ?? 12), halfDay: n(rules?.half_day_hours ?? 4) };
  const computed = f.in_time && f.out_time ? dayValue(f.in_time, f.out_time, r) : null;
  const warn = timeWarning(f.in_time, f.out_time);
  const others = entries.filter(e => e.id !== target);
  const othersPresent = others.filter(o => n(o.day_value) > 0);
  const othersTotal = othersPresent.reduce((t, o) => t + n(o.day_value), 0);
  const clash = f.project_id && others.find(o => o.project_id === f.project_id);   // another entry already at that site
  const save = useAction((v: Row) => rpc("save_attendance", { p_rows: [{ employee_id: cell!.emp.id, work_date: cell!.date, id: cur?.id ?? null, ...v }], p_overwrite: true }),
    () => cur ? "Entry updated" : "Entry added");
  const remove = useAction((a: { id: string; reason: string }) => rpc("soft_delete", { p_table: "attendance", p_id: a.id, p_reason: a.reason }), "Entry removed — it is in the audit log");
  if (!cell) return null;
  const quick = (dv: number, leave = false) => save.mutate({ project_id: f.project_id, day_value: dv, is_leave: leave, in_time: null, out_time: null, notes: f.notes || null }, { onSuccess: onClose });
  const value = (e: Row) => e.is_leave ? "Leave" : n(e.day_value) === 0 ? "Absent" : n(e.day_value) === 0.5 ? "½ day" : `${qty(e.day_value)} day`;
  const blockWhole = othersPresent.length > 0;
  const blocked = !f.project_id || !!clash || save.isPending;
  return (
    <>
      <Modal open={!!cell} onClose={onClose} width="max-w-lg" title={<span>{cell.emp.name} <span className="font-normal text-ink-500">· {dayName(cell.date)} {fmtDate(cell.date)}</span></span>}
        footer={<>
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={blocked || !!(f.in_time && f.out_time && warn && /must be after|not understood/.test(warn))}
            onClick={() => save.mutate({ project_id: f.project_id, in_time: f.in_time || null, out_time: f.out_time || null, day_value: f.in_time && f.out_time ? null : n(f.day_value), is_leave: !!f.is_leave, notes: f.notes || null }, { onSuccess: onClose })}>
            {save.isPending && <Spinner className="text-white" />}{cur ? "Save changes" : "Add entry"}
          </button>
        </>}>
        <div className="space-y-4">
          <div>
            <div className="label">Entries on this day {entries.length > 1 && <span className="font-normal text-ink-500">· total {qty(entries.reduce((t, e) => t + n(e.day_value), 0))} day</span>}</div>
            {entries.length === 0 ? <div className="rounded-md border border-dashed border-slate-300 px-3 py-2 text-sm text-ink-500">Nothing marked yet.</div> : (
              <div className="divide-y divide-slate-100 rounded-md border border-slate-200">
                {entries.map(e => (
                  <div key={e.id} className={cx("flex items-center gap-2 px-3 py-2 text-sm", e.id === target && "bg-brand-50")}>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{siteName(e.project_id)}{e.project_id === projectId && <span className="ml-1.5 text-[11px] font-normal text-ink-500">(this site)</span>}</div>
                      <div className="text-xs text-ink-500">{value(e)}{e.in_time ? ` · ${e.in_time}${e.out_time ? "–" + e.out_time : ""}` : ""}{e.notes ? ` · ${e.notes}` : ""}</div>
                    </div>
                    {e.id === target ? <Badge tone="blue">Editing</Badge>
                      : <button className="btn-ghost px-2 py-1 text-xs" onClick={() => load(e.id)} aria-label={`Edit ${siteName(e.project_id)} entry`}><Pencil className="h-3.5 w-3.5" /> Edit</button>}
                    {fin && <button className="btn-ghost px-2 py-1 text-xs text-red-600" onClick={() => setDel(e)} aria-label={`Remove ${siteName(e.project_id)} entry`}><Trash2 className="h-3.5 w-3.5" /> Remove</button>}
                  </div>
                ))}
              </div>
            )}
            {target !== "new" && (() => {
              const free = !entries.some(e => e.project_id === projectId);
              return <button className="btn-secondary mt-2 w-full justify-center py-1.5 text-sm" onClick={() => load("new")}>
                <Plus className="h-4 w-4" />{free ? `Add an entry at ${siteName(projectId)} (split day)` : "Add an entry at another site (split day)"}</button>;
            })()}
            {!fin && entries.length > 0 && <div className="mt-1 text-[11px] text-ink-400">To remove an entry, ask the accountant or MD.</div>}
          </div>

          <div className="rounded-lg border border-slate-200 p-3">
            <div className="mb-3 text-sm font-semibold">{cur ? <>Editing the entry at {siteName(cur.project_id)}</> : "New entry"}</div>
            <Field label="Site" error={clash ? `${cell.emp.name} already has an entry at ${siteName(f.project_id)} this day — edit that one instead.` : null}>
              <ProjectSelect value={f.project_id ?? ""} onChange={v => setF({ ...f, project_id: v })} onlyOpen placeholder="Choose the site" /></Field>
            <div className="mt-3">
              <div className="label">Quick mark</div>
              <div className="grid grid-cols-6 gap-1.5">
                {[["Absent", 0], ["½ day", 0.5], ["Full", 1], ["1.5", 1.5], ["2", 2]].map(([l, v]) => (
                  <button key={l} disabled={blocked || (v === 0 ? blockWhole : othersTotal + (v as number) > 2)} onClick={() => quick(v as number)}
                    className={cx("rounded-md border px-1 py-2 text-xs font-semibold hover:border-brand-500 hover:bg-brand-50 disabled:opacity-40", !f.is_leave && n(f.day_value) === v && !f.in_time && cur ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-300")}>{l}</button>
                ))}
                <button disabled={blocked || blockWhole} onClick={() => quick(0, true)} className={cx("rounded-md border px-1 py-2 text-xs font-semibold hover:border-amber-500 hover:bg-amber-50 disabled:opacity-40", f.is_leave ? "border-amber-500 bg-amber-50 text-amber-700" : "border-slate-300")}>Leave</button>
              </div>
              {blockWhole && <div className="mt-1 text-[11px] text-ink-500">Absent / leave is for the whole day — remove the other site's entry first. Total for a day can't be more than 2.</div>}
            </div>
            <div className="mt-3 rounded-md bg-slate-50 p-2.5">
              <div className="mb-2 text-xs font-medium text-ink-500">Or enter time (6 → 6 = 1.5 · 9 → 6 = 1 · 6 → 2 = 1)</div>
              <div className="grid grid-cols-3 items-end gap-2">
                <Field label="In"><Input value={f.in_time ?? ""} onChange={e => setF({ ...f, in_time: e.target.value, is_leave: false })} placeholder="9" /></Field>
                <Field label="Out"><Input value={f.out_time ?? ""} onChange={e => setF({ ...f, out_time: e.target.value, is_leave: false })} placeholder="6" /></Field>
                <div className="pb-2 text-center text-sm">{computed !== null ? <>= <b className="text-lg">{computed}</b> day</> : <span className="text-ink-400">—</span>}</div>
              </div>
              {warn && <div className="mt-2 text-xs text-amber-700">{warn}</div>}
            </div>
            <Field label="Note" className="mt-3"><Input value={f.notes ?? ""} onChange={e => setF({ ...f, notes: e.target.value })} placeholder="optional" /></Field>
          </div>
        </div>
      </Modal>
      <ReasonDialog open={!!del} onClose={() => setDel(null)} title="Remove attendance entry" confirmLabel="Remove" danger
        message={del ? <>Remove {cell.emp.name}'s <b>{value(del).toLowerCase()}</b> at <b>{siteName(del.project_id)}</b> on {fmtDate(cell.date)}? It stays in the audit log{fin ? "" : ""} and can be restored from Audit Log → Deleted.</> : ""}
        busy={remove.isPending} onConfirm={rs => remove.mutate({ id: del!.id, reason: rs }, { onSuccess: () => { setDel(null); onClose(); } })} />
    </>
  );
}

function MarkAllDialog({ open, onClose, days, workers, projectId, existing }: { open: boolean; onClose: () => void; days: string[]; workers: Row[]; projectId: string; existing: Map<string, Row> }) {
  const [sel, setSel] = useState<string[]>([]);
  const [dv, setDv] = useState("1");
  const [inT, setIn] = useState("");
  const [outT, setOut] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [who, setWho] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!open) return;
    const t = todayISO(); setSel(days.includes(t) ? [t] : [days[1] ?? days[0]]);
    setDv("1"); setIn(""); setOut(""); setOverwrite(false);
    setWho(Object.fromEntries(workers.filter(w => w.active).map(w => [w.id, true])));
  }, [open, days, workers]);
  const picked = workers.filter(w => who[w.id]);
  const newCells = sel.reduce((s, d) => s + picked.filter(w => !existing.has(w.id + d)).length, 0);
  const existCells = sel.reduce((s, d) => s + picked.filter(w => existing.has(w.id + d)).length, 0);
  const save = useAction(() => rpc<Row>("save_attendance", {
    p_rows: sel.flatMap(d => picked.map(w => ({ employee_id: w.id, project_id: projectId, work_date: d, in_time: inT || null, out_time: outT || null, day_value: inT && outT ? null : n(dv), is_leave: false, replace_day: overwrite }))),
    p_overwrite: overwrite,
  }), (r: Row) => `Saved: ${r.inserted} new, ${r.updated} updated, ${r.skipped} kept as they were`);
  return (
    <Modal open={open} onClose={onClose} width="max-w-2xl" title="Mark all present"
      footer={<>
        <button className="btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={!sel.length || !picked.length || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>{save.isPending && <Spinner className="text-white" />}Mark {picked.length} worker(s)</button>
      </>}>
      <div className="space-y-4">
        <div>
          <div className="label">Days</div>
          <div className="flex flex-wrap gap-1.5">{days.map(d => (
            <button key={d} onClick={() => setSel(sel.includes(d) ? sel.filter(x => x !== d) : [...sel, d])}
              className={cx("rounded-md border px-3 py-1.5 text-sm", sel.includes(d) ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-300 text-ink-600")}>{dayName(d)} {dayNum(d)}</button>))}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Day value"><Select value={dv} onChange={e => setDv(e.target.value)} disabled={!!(inT && outT)}><option value="1">Full day (1)</option><option value="1.5">Overtime (1.5)</option><option value="0.5">Half day (½)</option></Select></Field>
          <Field label="or In time"><Input value={inT} onChange={e => setIn(e.target.value)} placeholder="9" /></Field>
          <Field label="Out time"><Input value={outT} onChange={e => setOut(e.target.value)} placeholder="6" /></Field>
        </div>
        <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-200">
          <label className="flex items-center gap-2 border-b border-slate-100 bg-slate-50 px-3 py-2 text-sm font-medium">
            <input type="checkbox" checked={picked.length === workers.length} onChange={e => setWho(Object.fromEntries(workers.map(w => [w.id, e.target.checked])))} /> All workers ({workers.length})
          </label>
          {workers.map(w => <label key={w.id} className="flex items-center gap-2 px-3 py-1.5 text-sm"><input type="checkbox" checked={!!who[w.id]} onChange={e => setWho({ ...who, [w.id]: e.target.checked })} />{w.name} <span className="text-xs text-ink-400">{w.code}</span></label>)}
        </div>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} />
          <span>Overwrite existing entries <span className="block text-xs text-ink-500">Off = leave, absent and other-site entries already marked are kept as they are.</span></span></label>
        <div className="rounded-md bg-slate-50 px-3 py-2 text-sm text-ink-600">{newCells} new entr{newCells === 1 ? "y" : "ies"} · {existCells} already marked {overwrite ? <b className="text-amber-700">will be overwritten</b> : "will be kept"}</div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
function WageSheet({ week, projectId, teamId, sort }: { week: string; projectId: string; teamId: string; sort: WorkerSort }) {
  const { openForm } = useForms();
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(week, i)), [week]);
  const sheet = useRpc<Row[]>("get_wage_sheet", { p_week_start: week, p_project: projectId || null, p_team: teamId || null });
  const [teamPay, setTeamPay] = useState(false);
  const [adj, setAdj] = useState<Row | null>(null);
  const [daysFor, setDaysFor] = useState<Row | null>(null);
  // brought forward: how much of a minus previous balance is money paid over what was earned (not an advance)
  const before = useRpc<Row[]>("labour_position", { p_as_of: addDays(week, -1) });
  const overpaidBy = useMemo(() => new Map<string, number>((before.data ?? []).map(x => [x.employee_id, n(x.overpaid)])), [before.data]);
  const rows = useMemo(() => [...(sheet.data ?? [])].sort((a, b) => (a.team_name ?? "~").localeCompare(b.team_name ?? "~") || compareWorkers(sort, a, b)), [sheet.data, sort]);
  const tot = (k: string) => rows.reduce((s, r) => s + n(r[k]), 0);
  if (sheet.isLoading) return <Loading />;
  return (
    <div className="pb-8">
      <div className="no-print flex flex-wrap items-center justify-between gap-2 px-6 py-3">
        <div className="text-sm text-ink-600">
          <b>Balance at end of this week</b> = previous balance + earned + allowances − deductions − advances − paid. Paying from this page settles the worker <b>up to the end of this week</b> (later weeks are not included).
          {projectId && <> <Badge tone="blue">Site filter: days and earnings are this site's share; advance, paid and balance are for the whole worker (all sites)</Badge></>}
          <div className="text-xs text-ink-500">Office staff on a monthly salary are not here — see the Office salary tab.</div>
        </div>
        <div className="flex gap-2">
          <button className="btn-secondary" onClick={() => openForm("wagepay", { kind: "labour_advance", projectId: projectId || undefined })}>Give advance</button>
          <button className="btn-primary" disabled={!rows.some(r => n(r.balance) > 0)} onClick={() => setTeamPay(true)}>Settle this week ({inr(rows.reduce((s, r) => s + Math.max(0, n(r.balance)), 0))})</button>
        </div>
      </div>
      {rows.length === 0 ? <Empty title="No workers for this week" hint="Mark attendance first, or clear the site/team filter." /> : (
        <div className="overflow-x-auto px-6">
          <table className="w-full min-w-[1000px] border border-slate-200 text-[13px] [&_td]:px-2 [&_th]:px-2">
            <thead><tr>
              <th className="th">Worker</th>
              {days.map(d => <th key={d} className="th text-center">{dayName(d)}<br /><span className="normal-case">{dayNum(d)}</span></th>)}
              <th className="th text-right" title="Days to pay: attendance, plus any correction made here (click to change)">{projectId ? "Days (site)" : "Days"}</th><th className="th text-right">{projectId ? "Earned (site)" : "Earned"}</th><th className="th text-right" title="Transport allowance and other allowances, less deductions">Transport<br />Allowance</th><th className="th text-right">Advance</th>
              <th className="th text-right">Paid</th><th className="th text-right" title="Balance brought forward from before this week">Prev. bal.</th><th className="th text-right" title="Balance at the end of this week">{projectId ? <>Balance at end of week<br />(all sites)</> : <>Balance at<br />end of week</>}</th><th className="th no-print" />
            </tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.employee_id} className="hover:bg-slate-50/60">
                  <td className="td whitespace-nowrap py-2" title={r.team_name ?? "No team"}><div className="font-medium">{r.name}</div><div className="text-xs text-ink-500">{r.code} · {r.rate ? <>{inr(r.rate)}/{r.wage_type === "monthly" ? "month" : "day"}</> : <span className="text-red-600">no rate set</span>}</div></td>
                                    {(r.days as (number | null)[]).map((v, i) => <td key={i} className="td py-2 text-center tabular-nums" title={r.day_projects?.[i] ?? ""}>{v === null ? <span className="text-ink-300">·</span> : qty(v)}</td>)}
                  <td className="td py-2 text-right font-medium tabular-nums">
                    <button className="link no-print font-medium" title="Change the days to pay for this week" onClick={() => setDaysFor(r)}>{qty(r.total_days)}</button><span className="hidden print:inline">{qty(r.total_days)}</span>
                    {n(r.adj_days) !== 0 && <div className="cell-note text-[10px] font-normal text-amber-700" title="Attendance days, and the correction made for pay">att {qty(r.att_days)} {n(r.adj_days) > 0 ? "+" : "−"} {qty(Math.abs(n(r.adj_days)))}</div>}
                  </td>
                  <td className="td py-2 text-right tabular-nums">{inr(r.earned)}</td>
                  <td className="td py-2 text-right tabular-nums"><button className="link no-print" onClick={() => setAdj(r)}>{n(r.allowances) - n(r.deductions) ? inr(n(r.allowances) - n(r.deductions)) : "+ add"}</button><span className="hidden print:inline">{inr(n(r.allowances) - n(r.deductions))}</span></td>
                  <td className="td py-2 text-right tabular-nums">{n(r.advances) ? inr(r.advances) : "—"}</td>
                  <td className="td py-2 text-right tabular-nums">{n(r.paid) ? inr(r.paid) : "—"}</td>
                  <td className="td py-2 text-right tabular-nums text-ink-500">{inr(r.prev_balance)}
                    {(overpaidBy.get(r.employee_id) ?? 0) > 0.009 && <div className="cell-note text-[10px] font-normal text-amber-700" title="Paid more than earned before this week (not an advance)">incl. {inr(overpaidBy.get(r.employee_id))} overpaid</div>}</td>
                  <td className={cx("td py-2 text-right font-semibold tabular-nums", n(r.balance) > 0 ? "text-ink-900" : n(r.balance) < 0 ? "text-amber-700" : "text-emerald-700")}>{inr(r.balance)}{n(r.balance) < 0 && <div className="cell-note text-[10px] font-normal">advance</div>}</td>
                  <td className="td no-print py-2 text-right"><div className="flex justify-end gap-1">
                    <button className="btn-secondary px-2 py-1 text-xs" disabled={n(r.balance) <= 0} title="Pay up to the end of this week" onClick={() => openForm("wagepay", { employeeId: r.employee_id, weekStart: week, suggested: Math.max(0, n(r.balance)) })}>Pay</button>
                  </div></td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr className="bg-slate-50 font-semibold">
              <td className="px-2.5 py-2.5">Total ({rows.length})</td>
              {days.map((d, i) => <td key={d} className="px-2 py-2.5 text-center tabular-nums">{qty(rows.reduce((s, r) => s + n(r.days[i]), 0))}</td>)}
              <td className="px-4 py-2.5 text-right tabular-nums">{qty(tot("total_days"))}</td>
              {["earned"].map(k => <td key={k} className="px-4 py-2.5 text-right tabular-nums">{inr(tot(k))}</td>)}
              <td className="px-4 py-2.5 text-right tabular-nums">{inr(tot("allowances") - tot("deductions"))}</td>
              {["advances", "paid", "prev_balance", "balance"].map(k => <td key={k} className="px-4 py-2.5 text-right tabular-nums">{inr(tot(k))}</td>)}
              <td className="no-print" />
            </tr></tfoot>
          </table>
        </div>
      )}
      <TeamPayDialog open={teamPay} onClose={() => setTeamPay(false)} rows={rows} week={week} teamId={teamId} projectId={projectId} />
      <AdjustmentDialog row={adj} week={week} projectId={projectId} onClose={() => setAdj(null)} />
      <DaysDialog row={daysFor} week={week} projectId={projectId} onClose={() => setDaysFor(null)} />
    </div>
  );
}

/** Days to pay for one worker / site / week. Attendance stays as marked; the difference is saved with a reason
 *  and counted in wages, the balance and that site's labour cost. */
function DaysDialog({ row, week, projectId, onClose }: { row: Row | null; week: string; projectId: string; onClose: () => void }) {
  const projects = useProjects();
  const [site, setSite] = useState("");
  const [days, setDays] = useState("");
  const [reason, setReason] = useState("");
  const att = useList("attendance", { select: "id,project_id,day_value,work_date", eq: { employee_id: row?.employee_id }, gte: { work_date: week }, lte: { work_date: addDays(week, 6) }, order: [{ col: "work_date" }], enabled: !!row });
  const adj = useList("wage_day_adjustments", { select: "id,project_id,days,reason,created_at", eq: { employee_id: row?.employee_id, week_start: week }, order: [{ col: "created_at" }], enabled: !!row });
  const sites = useMemo(() => {
    const m = new Map<string, { att: number; adj: number }>();
    for (const a of att.data ?? []) { const c = m.get(a.project_id) ?? { att: 0, adj: 0 }; c.att += n(a.day_value); m.set(a.project_id, c); }
    for (const a of adj.data ?? []) { const c = m.get(a.project_id) ?? { att: 0, adj: 0 }; c.adj += n(a.days); m.set(a.project_id, c); }
    return m;
  }, [att.data, adj.data]);
  useEffect(() => {
    if (!row) return;
    const top = [...sites.entries()].sort((a, b) => b[1].att - a[1].att)[0]?.[0];
    const s0 = projectId || top || "";
    setSite(s0); setReason("");
    const c = sites.get(s0); setDays(c ? String(c.att + c.adj) : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row, att.data, adj.data]);
  const cur = sites.get(site) ?? { att: 0, adj: 0 };
  const save = useAction(() => rpc("set_wage_days", { p_employee: row!.employee_id, p_week_start: week, p_project: site, p_days: n(days), p_reason: reason }), "Days for pay saved");
  const clear = useAction(() => rpc("clear_wage_days", { p_employee: row!.employee_id, p_week_start: week, p_project: site, p_reason: "Back to attendance days" }), "Back to attendance days");
  if (!row) return null;
  const pname = (id: string) => { const p = (projects.data ?? []).find(x => x.id === id); return p ? projectLabel(p) : "Site"; };
  const valid = site && days !== "" && n(days) >= 0 && n(days) <= 14 && Math.round(n(days) * 2) === n(days) * 2 && reason.trim() && n(days) !== cur.att + cur.adj;
  return (
    <Modal open={!!row} onClose={onClose} width="max-w-md" title={`Days to pay · ${row.name}`}
      footer={<><button className="btn-secondary" onClick={onClose}>Close</button>
        {cur.adj !== 0 && <button className="btn-secondary" disabled={clear.isPending} onClick={() => clear.mutate(undefined, { onSuccess: onClose })}>Back to attendance ({qty(cur.att)})</button>}
        <button className="btn-primary" disabled={!valid || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>Save</button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-ink-600">Attendance stays as it was marked. The days you enter here are what the worker is <b>paid</b> for this week at this site; the difference is kept with your reason and shows in the audit log.</p>
        <Field label="Site" required>
          <ProjectSelect value={site} onChange={v => { setSite(v); const c = sites.get(v); setDays(String((c?.att ?? 0) + (c?.adj ?? 0))); }} placeholder="Choose the site" /></Field>
        <div className="rounded-md bg-slate-50 px-3 py-2 text-xs">Attendance at {site ? pname(site) : "this site"}: <b>{qty(cur.att)}</b> day(s){cur.adj !== 0 && <> · correction so far {cur.adj > 0 ? "+" : "−"}{qty(Math.abs(cur.adj))}</>}</div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Days to pay" required hint="Half days allowed (e.g. 4.5)"><Input type="number" step="0.5" min="0" max="14" value={days} onChange={e => setDays(e.target.value)} /></Field>
          <Field label="Wages" hint={row.rate ? `${inr(row.rate)} a day` : "No rate set"}><div className="py-2 font-semibold tabular-nums">{inr(n(days) * n(row.rate))}</div></Field>
        </div>
        <Field label="Reason" required><Input value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. worked Thursday, not marked" /></Field>
        {(adj.data ?? []).length > 0 && <div className="text-xs text-ink-500">{(adj.data ?? []).map(a => <div key={a.id}>{pname(a.project_id)}: {n(a.days) > 0 ? "+" : "−"}{qty(Math.abs(n(a.days)))} — {a.reason}</div>)}</div>}
      </div>
    </Modal>
  );
}

function TeamPayDialog({ open, onClose, rows, week, teamId }: { open: boolean; onClose: () => void; rows: Row[]; week: string; teamId: string; projectId?: string }) {
  const [amt, setAmt] = useState<Record<string, string>>({});
  const [rec, setRec] = useState<Record<string, string>>({});
  const [f, setF] = useState<Row>({});
  // what each worker is owed at the END OF THIS WEEK (same figure as his row and his own Pay button)
  const pos = useRpc<Row[]>("labour_position", { p_as_of: addDays(week, 6) }, open);
  const outOf = useMemo(() => new Map<string, number>((pos.data ?? []).map(b => [b.employee_id, Math.max(0, n(b.advance_outstanding))])), [pos.data]);
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const gross = (r: Row) => n(r.balance) + (outOf.get(r.employee_id) ?? 0);   // wages owed before taking the advance back
  const payRows = rows.filter(r => gross(r) > 0.009);
  useEffect(() => {
    if (!open || !pos.data) return;
    // default: recover the whole advance (as far as wages allow) and pay the rest = the week-end balance
    const rc = Object.fromEntries(payRows.map(r => [r.employee_id, r2(Math.min(outOf.get(r.employee_id) ?? 0, gross(r)))]));
    setRec(Object.fromEntries(Object.entries(rc).map(([k, v]) => [k, v ? String(v) : ""])));
    setAmt(Object.fromEntries(payRows.map(r => [r.employee_id, String(r2(Math.max(0, gross(r) - rc[r.employee_id])))])));
    setF({ account_id: "", date: todayISO(), mode: "cash", reference: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rows, pos.data]);
  const paying = payRows.map(r => r.employee_id).filter(id => n(amt[id]) > 0 || n(rec[id]) > 0);
  const overRec = payRows.some(r => n(rec[r.employee_id]) > (outOf.get(r.employee_id) ?? 0) + 0.001);
  const total = paying.reduce((s, id) => s + n(amt[id]), 0);
  const totalRec = paying.reduce((s, id) => s + n(rec[id]), 0);
  const setRecFor = (r: Row, v: string) => { setRec({ ...rec, [r.employee_id]: v }); setAmt({ ...amt, [r.employee_id]: String(r2(Math.max(0, gross(r) - n(v)))) }); };
  // a wage payment carries no site: labour cost by site comes from attendance
  const save = useAction(() => rpc("pay_wages", { p_account: f.account_id || null, p_date: f.date, p_week_start: week, p_mode: f.mode, p_reference: f.reference || null, p_team: teamId || null,
    p_lines: paying.map(employee_id => ({ employee_id, amount: n(amt[employee_id]), recover: n(rec[employee_id]) })) }), `Wages paid: ${inr(total)}`);
  return (
    <Modal open={open} onClose={onClose} width="max-w-3xl" title={`Settle the week of ${fmtDate(week)} – ${fmtDate(addDays(week, 6))}`}
      footer={<><button className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={(total > 0 && !f.account_id) || (total <= 0 && totalRec <= 0) || overRec || save.isPending || pos.isLoading} title={overRec ? "Recovery is more than the advance outstanding" : undefined} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>{save.isPending && <Spinner className="text-white" />}Pay {inr(total)}</button></>}>
      <div className="space-y-4">
        <div className="rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-900">Amounts are each worker's <b>balance at the end of this week</b> — the same as his row and his own Pay button. Later weeks are paid when you settle those weeks.</div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Paid from" required className="col-span-3"><AccountSelect value={f.account_id ?? ""} onChange={v => setF({ ...f, account_id: v })} /></Field>
          <Field label="Date"><Input type="date" value={f.date ?? ""} onChange={e => setF({ ...f, date: e.target.value })} /></Field>
          <Field label="Mode"><ModeSelect value={f.mode ?? "cash"} onChange={v => setF({ ...f, mode: v })} /></Field>
          <Field label="Reference"><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
        </div>
        <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200">
          <table className="w-full text-sm"><thead><tr className="bg-slate-50"><th className="th">Worker</th><th className="th text-right" title="Wages owed at the end of this week, before taking the advance back">Wages owed</th><th className="th text-right">Advance</th><th className="th w-32" title="Set against the advance in this payment">Recover</th><th className="th w-32">Pay now</th></tr></thead>
            <tbody>{payRows.map(r => (
              <tr key={r.employee_id} className="border-t border-slate-100"><td className="px-4 py-1.5">{r.name}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{inr(gross(r))}</td>
                <td className={cx("px-3 py-1.5 text-right tabular-nums", (outOf.get(r.employee_id) ?? 0) > 0 ? "text-amber-700" : "text-ink-300")}>{inr(outOf.get(r.employee_id) ?? 0)}</td>
                <td className="px-2 py-1">{(outOf.get(r.employee_id) ?? 0) > 0 ? <MoneyInput value={rec[r.employee_id] ?? ""} onChange={v => setRecFor(r, v)} /> : null}</td>
                <td className="px-2 py-1"><MoneyInput value={amt[r.employee_id] ?? ""} onChange={v => setAmt({ ...amt, [r.employee_id]: v })} /></td></tr>))}
            </tbody></table>
        </div>
        {totalRec > 0 && <div className="text-xs text-ink-500">Advance recovered in this payment: <b>{inr(totalRec)}</b>. Lower a worker's "Recover" to take it back over several weeks — his pay goes up by the same amount.</div>}
      </div>
    </Modal>
  );
}

function AdjustmentDialog({ row, week, projectId, onClose }: { row: Row | null; week: string; projectId: string; onClose: () => void }) {
  const [f, setF] = useState<Row>({});
  const projects = useProjects();
  const cats = useCategories();
  const transportCat = (cats.data ?? []).find(c => String(c.name).toLowerCase() === "transport allowance")?.id ?? "";
  // default site = the filter, else the site the worker worked at most this week
  const mainSite = (r: Row) => {
    if (projectId) return projectId;
    const codes = ((r.day_projects ?? []) as (string | null)[]).flatMap(c => (c ?? "").split(",")).filter(Boolean);
    const top = codes.sort((a, b) => codes.filter(x => x === b).length - codes.filter(x => x === a).length)[0];
    return (projects.data ?? []).find(p => p.code === top)?.id ?? "";
  };
  useEffect(() => { if (row) setF({ kind: "allowance", label: "Transport Allowance", amount: "", project_id: mainSite(row), expense_category_id: transportCat, adj_date: addDays(week, 6) > todayISO() ? todayISO() : addDays(week, 6), notes: "" }); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [row, week, projects.data, transportCat]);
  const list = useList("wage_adjustments", { eq: { employee_id: row?.employee_id }, gte: { adj_date: week }, lte: { adj_date: addDays(week, 6) }, enabled: !!row });
  const isAllow = f.kind === "allowance";
  const save = useAction(() => insertRow("wage_adjustments", { employee_id: row!.employee_id, project_id: f.project_id || null, adj_date: f.adj_date, kind: f.kind, label: f.label, amount: n(f.amount), notes: f.notes || null,
    expense_category_id: isAllow ? (f.expense_category_id || null) : null }), "Saved");
  const del = useAction((id: string) => rpc("soft_delete", { p_table: "wage_adjustments", p_id: id, p_reason: "Removed from wage sheet" }), "Removed");
  if (!row) return null;
  const proj = (projects.data ?? []).find(p => p.id === f.project_id);
  const pname = (id: string) => { const p = (projects.data ?? []).find(x => x.id === id); return p ? projectLabel(p) : ""; };
  const cname = (id: string) => (cats.data ?? []).find(c => c.id === id)?.name ?? "";
  return (
    <Modal open={!!row} onClose={onClose} width="max-w-md" title={`Transport allowance / deduction · ${row.name}`}
      footer={<><button className="btn-secondary" onClick={onClose}>Close</button><button className="btn-primary" disabled={n(f.amount) <= 0 || !f.project_id || (isAllow && !f.expense_category_id) || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: () => setF({ ...f, amount: "" }) })}><Plus className="h-4 w-4" /> Add</button></>}>
      <div className="space-y-3">
        {(list.data ?? []).map(a => (
          <div key={a.id} className="flex items-center justify-between rounded-md bg-slate-50 px-3 py-2 text-sm">
            <span>{fmtDate(a.adj_date)} · {a.label} <Badge tone={a.kind === "allowance" ? "green" : "red"}>{a.kind}</Badge>
              {a.project_id && <span className="ml-1 text-xs text-ink-500">{pname(a.project_id)}</span>}
              {a.expense_category_id && <span className="ml-1 text-xs text-ink-400">· {cname(a.expense_category_id)}</span>}</span>
            <span className="flex items-center gap-3 tabular-nums">{inr(a.amount)}<button className="text-xs text-red-600 hover:underline" onClick={() => del.mutate(a.id)}>remove</button></span>
          </div>
        ))}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Type"><Select value={f.kind} onChange={e => setF({ ...f, kind: e.target.value })}><option value="allowance">Allowance (adds to pay)</option><option value="deduction">Deduction (reduces pay)</option></Select></Field>
          <Field label="For"><Input value={f.label ?? ""} onChange={e => setF({ ...f, label: e.target.value })} list="adj-labels" /><datalist id="adj-labels"><option value="Transport Allowance" /><option value="Food" /><option value="Room rent" /><option value="Fine" /><option value="Tools damage" /></datalist></Field>
          <Field label="Amount"><MoneyInput value={f.amount ?? ""} onChange={v => setF({ ...f, amount: v })} /></Field>
          <Field label="Date"><Input type="date" value={f.adj_date ?? ""} min={week} max={addDays(week, 6)} onChange={e => setF({ ...f, adj_date: e.target.value })} /></Field>
          <Field label="Project / site" required className="col-span-2"
            hint={proj?.kind === "office" ? "Head office: this goes to Head office & overhead in the P&L, not to a site. Choose the site if the travel was for a site." : "The cost goes to this site's Transport & allowances column in the P&L."}>
            <ProjectSelect value={f.project_id ?? ""} onChange={v => setF({ ...f, project_id: v })} placeholder="Choose the site" /></Field>
          {isAllow && <Field label="Expense category" required className="col-span-2" hint="Shown under this category in Expenses by category.">
            <CategorySelect value={f.expense_category_id ?? ""} onChange={v => setF({ ...f, expense_category_id: v })} /></Field>}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
function MonthRegister({ month, projectId, teamId, fin, sort }: { month: string; projectId: string; teamId: string; fin: boolean; sort: WorkerSort }) {
  const start = monthStart(month + "-01"), end = monthEnd(month + "-01");
  const days = useMemo(() => { const out: string[] = []; for (let d = parseISO(start); toISO(d) <= end; d.setDate(d.getDate() + 1)) out.push(toISO(d)); return out; }, [start, end]);
  const att = useList("attendance", { select: "employee_id,project_id,work_date,day_value,is_leave", gte: { work_date: start }, lte: { work_date: end }, eq: projectId ? { project_id: projectId } : {} });
  const wages = useList("v_wage_lines", { select: "employee_id,wage,work_date,project_id", gte: { work_date: start }, lte: { work_date: end }, eq: projectId ? { project_id: projectId } : {}, enabled: fin });
  const emps = useEmployees();
  const site = useSiteLabels();
  const code = site.name;
  const { openForm } = useForms();
  const bal = useList("v_labour_balances", { select: "employee_id,balance", order: [{ col: "employee_id" }], enabled: fin });
  const balBy = useMemo(() => new Map<string, number>((bal.data ?? []).map(b => [b.employee_id, n(b.balance)])), [bal.data]);
  const map = useMemo(() => buildDayMap(att.data), [att.data]);
  const leaveAbs = (empId: string) => { let l = 0, a = 0; for (const d of days) { const r = map.get(empId + d); if (!r) continue; if (r.is_leave) l++; else if (n(r.day_value) === 0) a++; } return { l, a }; };
  const wageBy = useMemo(() => { const m = new Map<string, number>(); for (const w of wages.data ?? []) m.set(w.employee_id, (m.get(w.employee_id) ?? 0) + n(w.wage)); return m; }, [wages.data]);
  // office staff on a monthly salary are paid from the Office salary tab, not this wage register
  const list = (emps.data ?? []).filter(e => e.wage_type !== "monthly" && (!teamId || e.team_id === teamId) && (att.data ?? []).some(a => a.employee_id === e.id)).sort((a, b) => compareWorkers(sort, a, b));
  if (att.isLoading) return <Loading />;
  if (!list.length) return <Empty title="No attendance this month" hint={projectId ? "Nothing marked for this site in the month." : undefined} />;
  return (
    <div className="overflow-x-auto px-6 py-4">
      <table className="w-full border border-slate-200 text-xs">
        <thead><tr><th className="th sticky left-0 bg-white">Worker</th>{days.map(d => <th key={d} className={cx("border-l border-slate-100 px-1 py-2 text-center font-semibold text-ink-500", parseISO(d).getDay() === 0 && "bg-slate-50")}>{dayNum(d)}</th>)}<th className="th text-right">Days</th><th className="th text-right" title="Leave days">Leave</th><th className="th text-right" title="Absent days">Absent</th><th className="th">By site</th>{fin && <th className="th text-right">Wages</th>}{fin && <th className="th text-right" title="Everything owed to the worker up to today (net of advances)">Owed to date</th>}{fin && <th className="th no-print" />}</tr></thead>
        <tbody>{list.map(e => {
          const total = days.reduce((s, d) => s + n(map.get(e.id + d)?.day_value), 0);
          return (
            <tr key={e.id} className="border-t border-slate-100">
              <td className="sticky left-0 bg-white px-3 py-1.5 text-sm"><div className="font-medium">{e.name}</div><div className="text-[11px] text-ink-500">{e.code}</div></td>
              {days.map(d => {
                const r = map.get(e.id + d);
                const parts = ((r?.entries as Row[] | undefined) ?? []).filter(x => n(x.day_value) > 0).sort((a, b) => n(b.day_value) - n(a.day_value));
                const multi = parts.length > 1;   // two sites that day: show 1+½ and the sites
                const tip = parts.map(x => `${code(x.project_id)}: ${qty(x.day_value)}`).join(", ");
                return <td key={d} title={tip || undefined} className={cx("border-l border-slate-100 px-1 py-1.5 text-center tabular-nums", r?.is_leave && "bg-amber-50 text-amber-700", r && !r.is_leave && n(r.day_value) === 0 && "bg-red-50 text-red-600", multi && "bg-violet-50 text-violet-800")}>
                  {!r ? "" : r.is_leave ? "L" : n(r.day_value) === 0 ? "A" : multi ? parts.map(x => n(x.day_value) === 0.5 ? "½" : qty(x.day_value)).join("+") : qty(r.day_value)}
                </td>;
              })}
              <td className="px-3 py-1.5 text-right text-sm font-semibold tabular-nums">{qty(total)}</td>
              {(() => { const { l, a } = leaveAbs(e.id); return <><td className={cx("px-3 py-1.5 text-right text-sm tabular-nums", l ? "text-amber-700" : "text-ink-300")}>{l}</td><td className={cx("px-3 py-1.5 text-right text-sm tabular-nums", a ? "text-red-600" : "text-ink-300")}>{a}</td></>; })()}
              <td className="whitespace-nowrap px-3 py-1.5 text-[11px] text-ink-600">{(() => {
                const m = new Map<string, number>();
                for (const d of days) for (const x of ((map.get(e.id + d)?.entries as Row[] | undefined) ?? [])) if (n(x.day_value) > 0) m.set(x.project_id, (m.get(x.project_id) ?? 0) + n(x.day_value));
                return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([pid, v]) => `${code(pid)} ${qty(v)}`).join(" · ");
              })()}</td>
              {fin && <td className="px-3 py-1.5 text-right text-sm tabular-nums">{inr(wageBy.get(e.id) ?? 0)}</td>}
              {fin && <td className={cx("px-3 py-1.5 text-right text-sm tabular-nums", (balBy.get(e.id) ?? 0) > 0 ? "font-semibold text-ink-900" : (balBy.get(e.id) ?? 0) < 0 ? "text-amber-700" : "text-ink-400")} title={(balBy.get(e.id) ?? 0) < 0 ? "Advance still to recover" : undefined}>{inr(balBy.get(e.id) ?? 0)}</td>}
              {fin && <td className="no-print px-2 py-1"><button className="btn-secondary whitespace-nowrap px-2 py-1 text-xs" disabled={(balBy.get(e.id) ?? 0) <= 0}
                onClick={() => openForm("wagepay", { employeeId: e.id, suggested: Math.round(Math.max(0, balBy.get(e.id) ?? 0) * 100) / 100 })} title="Pay everything owed up to today">Pay wages</button></td>}
            </tr>
          );
        })}</tbody>
        <tfoot><tr className="bg-slate-50 text-sm font-semibold"><td className="sticky left-0 bg-slate-50 px-3 py-2">Total</td>{days.map(d => <td key={d} className="px-1 py-2 text-center text-xs tabular-nums">{(() => { const t = list.reduce((s, e) => s + n(map.get(e.id + d)?.day_value), 0); return t ? qty(t) : ""; })()}</td>)}
          <td className="px-3 py-2 text-right tabular-nums">{qty(list.reduce((s, e) => s + days.reduce((x, d) => x + n(map.get(e.id + d)?.day_value), 0), 0))}</td>
          <td className="px-3 py-2 text-right tabular-nums">{list.reduce((s, e) => s + leaveAbs(e.id).l, 0)}</td>
          <td className="px-3 py-2 text-right tabular-nums">{list.reduce((s, e) => s + leaveAbs(e.id).a, 0)}</td>
          <td />
          {fin && <td className="px-3 py-2 text-right tabular-nums">{inr([...wageBy.values()].reduce((s, v) => s + v, 0))}</td>}
          {fin && <td className="px-3 py-2 text-right tabular-nums">{inr(list.reduce((s, e) => s + Math.max(0, balBy.get(e.id) ?? 0), 0))}</td>}
          {fin && <td className="no-print" />}</tr></tfoot>
      </table>
    </div>
  );
}

export { toast };

// ---------------------------------------------------------------------------
// Office staff on a monthly salary: one slip a month (full salary − deductions), paid with "Pay salary".
function SalarySheet({ month, teamId, sort }: { month: string; teamId: string; sort: WorkerSort }) {
  const m0 = `${month}-01`;
  const dim = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const mEnd = `${month}-${String(dim).padStart(2, "0")}`;
  const emps = useEmployees();
  const slips = useList("salary_slips", { eq: { month: m0 }, order: [{ col: "employee_id" }] });
  const rates = useList("employee_rates", { select: "employee_id,rate,effective_from", lte: { effective_from: mEnd }, order: [{ col: "effective_from", asc: false }] });
  // what each person is owed up to the END OF THIS MONTH (later months are not included), same rule as weekly wages
  const pos = useRpc<Row[]>("labour_position", { p_as_of: mEnd });
  const att = useList("attendance", { select: "employee_id,day_value", gte: { work_date: m0 }, lte: { work_date: mEnd }, order: [{ col: "work_date" }] });
  // salary paid FOR this month (a payment keeps the month it pays, even if made on 3rd of the next month)
  // includes wage payments made to staff before they moved to a monthly salary
  const paidQ = useList("v_transactions", { select: "id,employee_id,amount,is_void,txn_date,week_start,category", inList: { category: ["salary_payment", "wage_payment"] }, order: [{ col: "txn_date" }] });
  const staff = useMemo(() => (emps.data ?? []).filter(e => e.wage_type === "monthly" && (!teamId || e.team_id === teamId)
    && (e.active || (slips.data ?? []).some(x => x.employee_id === e.id))).sort((a, b) => compareWorkers(sort, a, b)), [emps.data, slips.data, teamId, sort]);
  const slipOf = (id: string) => (slips.data ?? []).find(x => x.employee_id === id);
  const rateOf = (id: string) => n((rates.data ?? []).find(r => r.employee_id === id)?.rate);
  const attDays = (id: string) => (att.data ?? []).filter(a => a.employee_id === id).reduce((t, a) => t + n(a.day_value), 0);
  const balOf = (id: string) => { const x = (pos.data ?? []).find(b => b.employee_id === id); return x ? { balance: x.net, advance_outstanding: x.advance_outstanding } as Row : undefined; };
  // loss of pay = salary ÷ days in this month × days not paid (a full month paid = exactly the monthly salary)
  const lopCalc = (id: string) => { const d = n(ed[id]?.days); return d >= dim ? 0 : Math.round(rateOf(id) * (dim - d) / dim * 100) / 100; };
  const carried = (id: string) => slipOf(id)?.source === "attendance";
  // a carried slip nobody has touched shows exactly what was carried
  const asCarried = (id: string) => carried(id) && !changed(id);
  const lopOf = (id: string) => asCarried(id) ? Math.max(0, Math.round((rateOf(id) - n(slipOf(id)?.net)) * 100) / 100) : lopCalc(id);
  const otherOf = (sl?: Row) => sl ? Math.round((n(sl.deductions) - n(sl.lop_amount)) * 100) / 100 : 0;
  const paidIn = (id: string) => (paidQ.data ?? []).filter(t => t.employee_id === id && !t.is_void && String(t.week_start ?? t.txn_date).slice(0, 7) === month).reduce((t, x) => t + n(x.amount), 0);
  const [ed, setEd] = useState<Record<string, Row>>({});
  useEffect(() => {
    setEd(Object.fromEntries(staff.map(e => { const sl = slipOf(e.id);
      return [e.id, { days: String(sl ? n(sl.days_paid) : dim), ded: sl && sl.source === "slip" && otherOf(sl) ? String(otherOf(sl)) : "", note: (sl?.source === "slip" ? sl?.deduction_note : "") ?? "" }]; })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slips.data, staff.length, month]);
  const save = useAction(async (ids: string[]) => {
    for (const id of ids) await rpc("save_salary_slip", { p_employee: id, p_month: m0, p_days_paid: n(ed[id]?.days), p_deductions: n(ed[id]?.ded), p_deduction_note: ed[id]?.note || null, p_note: null });
  }, "Salary slip saved");
  const [del, setDel] = useState<Row | null>(null);
  const delSlip = useAction((reason: string) => rpc("delete_salary_slip", { p_id: del!.id, p_reason: reason }), "Salary slip removed");
  const [pay, setPay] = useState<string[] | null>(null);
  function changed(id: string) { const sl = slipOf(id); const v = ed[id]; if (!v) return false;
    if (!sl) return true;
    if (sl.source === "attendance") return n(sl.days_paid) !== n(v.days) || n(v.ded) !== 0 || !!String(v.note ?? "").trim();
    return n(sl.days_paid) !== n(v.days) || otherOf(sl) !== n(v.ded) || (sl.deduction_note ?? "") !== (v.note ?? ""); }
  const bad = (id: string) => { const v = ed[id]; return !v || v.days === "" || n(v.days) < 0 || n(v.days) > dim || Math.round(n(v.days) * 2) !== n(v.days) * 2 || n(v.ded) < 0
    || lopCalc(id) + n(v.ded) > rateOf(id) || (n(v.ded) > 0 && !String(v.note ?? "").trim()) || !rateOf(id); };
  const newNet = (id: string) => Math.round((rateOf(id) - lopCalc(id) - n(ed[id]?.ded)) * 100) / 100;
  const netOf = (id: string) => asCarried(id) ? n(slipOf(id)?.net) : newNet(id);
  const [confirm, setConfirm] = useState<string | null>(null);
  const monthName = fmtDate(m0).replace(/^\d+ /, "");
  if (emps.isLoading || slips.isLoading || pos.isLoading) return <Loading />;
  // "Save all" saves only rows you changed; a carried row is replaced one at a time, after a confirm
  const toSave = staff.filter(e => changed(e.id) && !bad(e.id) && !carried(e.id)).map(e => e.id);
  const owed = staff.filter(e => n(balOf(e.id)?.balance) > 0.009);
  const tot = (f: (id: string) => number) => staff.reduce((t, e) => t + f(e.id), 0);
  return (
    <div className="pb-8">
      <div className="no-print flex flex-wrap items-center justify-between gap-2 px-6 py-3">
        <div className="text-sm text-ink-600">
          Full month paid = the <b>full monthly salary</b>. Fewer <b>days paid</b> → <b>loss of pay</b> = salary ÷ {dim} days × days not paid (worked out for you). Other cuts go in <b>Deductions</b> with a reason.
          <div className="text-xs text-ink-500">Net = monthly salary − loss of pay − deductions. Days paid is never changed by attendance — the Attendance column is only to help you. "Owed up to end of {monthName}" = slips up to this month − salary paid − advances (later months not included). Salaries are costed to the head office in the P&L.</div>
        </div>
        <div className="flex gap-2">
          <button className="btn-secondary" disabled={!toSave.length || save.isPending} onClick={() => save.mutate(toSave)}>Save {toSave.length > 1 ? `all ${toSave.length} slips` : "slip"}</button>
          <button className="btn-primary" disabled={!owed.length} onClick={() => setPay(owed.map(e => e.id))}>Pay salary ({inr(owed.reduce((t, e) => t + n(balOf(e.id)?.balance), 0))})</button>
        </div>
      </div>
      {staff.length === 0 ? <Empty title="No office staff on a monthly salary" hint="In Masters → Workers, set Paid = Monthly salary for office staff." /> : (
        <div className="overflow-x-auto px-6">
          <table className="w-full min-w-[1000px] border border-slate-200 text-[13px] [&_td]:px-2 [&_th]:px-2" data-testid="salary-sheet">
            <thead><tr>
              <th className="th">Staff</th><th className="th text-right">Monthly salary</th><th className="th text-right" title="Days marked in attendance this month (information only)">Attendance</th>
              <th className="th w-24 text-right">Days paid<div className="text-[10px] font-normal normal-case">of {dim}</div></th><th className="th text-right" title={`Salary ÷ ${dim} × days not paid`}>Loss of pay</th><th className="th w-32 text-right">Other deductions</th><th className="th">Deduction for</th>
              <th className="th text-right">Net salary</th><th className="th">Slip</th><th className="th text-right" title="Salary (and any wage payment) paid for this month">Salary paid</th><th className="th text-right" title={`Salary slips up to ${monthName} − salary paid − advances`}>Owed up to end of {monthName}</th><th className="th no-print" />
            </tr></thead>
            <tbody>{staff.map(e => { const sl = slipOf(e.id); const v = ed[e.id] ?? {}; const net = netOf(e.id); const b = balOf(e.id);
              return (
                <tr key={e.id} className="hover:bg-slate-50/60">
                  <td className="td py-2"><div className="font-medium">{e.name}</div><div className="text-xs text-ink-500">{e.code}{e.designation ? ` · ${e.designation}` : ""}</div></td>
                  <td className="td py-2 text-right tabular-nums">{rateOf(e.id) ? inr(rateOf(e.id)) : <span className="text-red-600">not set</span>}</td>
                  <td className="td py-2 text-right tabular-nums text-ink-500">{qty(attDays(e.id))}</td>
                  <td className="td py-1"><Input aria-label={`Days paid ${e.code}`} type="number" step="0.5" min="0" max={dim} className="py-1 text-right" value={v.days ?? ""} onChange={x => setEd({ ...ed, [e.id]: { ...v, days: x.target.value } })} />
                    {attDays(e.id) > 0 && attDays(e.id) !== n(v.days) && <button className="cell-note link mt-0.5 block w-full text-right text-[10px]" onClick={() => setEd({ ...ed, [e.id]: { ...v, days: String(Math.min(dim, attDays(e.id))) } })}>use attendance ({qty(attDays(e.id))})</button>}</td>
                  <td className={cx("td py-2 text-right tabular-nums", lopOf(e.id) > 0 ? "text-red-600" : "text-ink-300")} data-testid={`lop-${e.code}`}>{lopOf(e.id) > 0 ? `− ${inr(lopOf(e.id))}` : inr(0)}</td>
                  <td className="td py-1"><MoneyInput aria-label={`Deductions ${e.code}`} value={v.ded ?? ""} onChange={x => setEd({ ...ed, [e.id]: { ...v, ded: x } })} /></td>
                  <td className="td py-1"><Input aria-label={`Deduction for ${e.code}`} className={cx("py-1", n(v.ded) > 0 && !String(v.note ?? "").trim() && "border-red-400")} value={v.note ?? ""} placeholder={n(v.ded) > 0 ? "Required" : ""} onChange={x => setEd({ ...ed, [e.id]: { ...v, note: x.target.value } })} /></td>
                  <td className="td py-2 text-right font-semibold tabular-nums" data-testid={`net-${e.code}`}>{inr(net)}</td>
                  <td className="td py-2 text-xs">{!sl ? <Badge tone="amber">Not made</Badge> : sl.source === "attendance" ? <span title={`Carried from attendance: ${inr(sl.net)}`}><Badge tone="blue">Carried {inr(sl.net)}</Badge></span> : changed(e.id) ? <Badge tone="amber">Changed</Badge> : <Badge tone="green">Saved {inr(sl.net)}</Badge>}</td>
                  <td className="td py-2 text-right tabular-nums">{paidIn(e.id) ? inr(paidIn(e.id)) : "—"}</td>
                  <td className={cx("td py-2 text-right font-semibold tabular-nums", n(b?.balance) < 0 && "text-amber-700")}>{inr(b?.balance)}{n(b?.advance_outstanding) > 0 && <div className="cell-note text-[10px] font-normal text-amber-700">less advance {inr(b?.advance_outstanding)} (already deducted)</div>}</td>
                  <td className="td no-print py-2 text-right"><div className="flex justify-end gap-1">
                    {sl?.source === "attendance"
                      ? <button className="btn-secondary px-2 py-1 text-xs" disabled={bad(e.id) || save.isPending} onClick={() => setConfirm(e.id)}>Save as slip</button>
                      : <button className="btn-secondary px-2 py-1 text-xs" disabled={!changed(e.id) || bad(e.id) || save.isPending} onClick={() => save.mutate([e.id])}>Save slip</button>}
                    <button className="btn-secondary px-2 py-1 text-xs" disabled={n(b?.balance) <= 0 && n(b?.advance_outstanding) <= 0} onClick={() => setPay([e.id])}>Pay salary</button>
                    {sl && <button className="btn-ghost px-1.5 py-1 text-xs text-red-600" title="Remove this slip" onClick={() => setDel(sl)}><Trash2 className="h-3.5 w-3.5" /></button>}
                  </div></td>
                </tr>); })}
            </tbody>
            <tfoot><tr className="bg-slate-50 font-semibold">
              <td className="px-2.5 py-2.5">Total ({staff.length})</td>
              <td className="px-2 py-2.5 text-right tabular-nums">{inr(tot(rateOf))}</td>
              <td className="px-2 py-2.5 text-right tabular-nums text-ink-500">{qty(tot(attDays))}</td>
              <td className="px-2 py-2.5 text-right tabular-nums" data-testid="days-total">{qty(tot(id => n(ed[id]?.days)))}</td>
              <td className="px-2 py-2.5 text-right tabular-nums">{inr(tot(lopOf))}</td>
              <td className="px-2 py-2.5 text-right tabular-nums">{inr(tot(id => n(ed[id]?.ded)))}</td><td />
              <td className="px-2 py-2.5 text-right tabular-nums">{inr(tot(netOf))}</td><td />
              <td className="px-2 py-2.5 text-right tabular-nums">{inr(tot(paidIn))}</td>
              <td className="px-2 py-2.5 text-right tabular-nums">{inr(tot(id => n(balOf(id)?.balance)))}</td><td className="no-print" />
            </tr></tfoot>
          </table>
          <div className="no-print mt-2 text-xs text-ink-500">"Carried" = pay worked out from attendance before salary slips started (a full month carried = the monthly salary). "Save all" never changes a carried row; use its own "Save as slip" to replace it with salary − loss of pay − deductions for {monthName}.</div>
        </div>
      )}
      <SalaryPayDialog ids={pay} month={m0} asOf={mEnd} onClose={() => setPay(null)} />
      <Modal open={!!confirm} onClose={() => setConfirm(null)} width="max-w-md" title="Replace the carried salary?"
        footer={<><button className="btn-secondary" onClick={() => setConfirm(null)}>Cancel</button>
          <button className="btn-primary" disabled={save.isPending} onClick={() => confirm && save.mutate([confirm], { onSuccess: () => setConfirm(null) })}>{save.isPending && <Spinner className="text-white" />}Save slip</button></>}>
        {confirm && <div className="space-y-2 text-sm" data-testid="carried-confirm">
          <div><b>{staff.find(e => e.id === confirm)?.name}</b> · {monthName}</div>
          <div className="text-base tabular-nums">Carried <b>{inr(slipOf(confirm)?.net)}</b> → new slip <b>{inr(newNet(confirm))}</b>
            <span className={cx("ml-1 text-xs", newNet(confirm) - n(slipOf(confirm)?.net) >= 0 ? "text-emerald-700" : "text-red-600")}>({newNet(confirm) - n(slipOf(confirm)?.net) >= 0 ? "+" : ""}{inr(newNet(confirm) - n(slipOf(confirm)?.net))})</span></div>
          <div className="text-xs text-ink-500">New slip = {inr(rateOf(confirm))} − loss of pay {inr(lopCalc(confirm))}{n(ed[confirm]?.ded) ? ` − deductions ${inr(ed[confirm]?.ded)}` : ""} ({qty(n(ed[confirm]?.days))} of {dim} days paid). The amount owed changes by the difference.</div>
        </div>}
      </Modal>
      <ReasonDialog open={!!del} onClose={() => setDel(null)} title="Remove salary slip" message="The salary for this month will no longer be owed." busy={delSlip.isPending}
        onConfirm={r => delSlip.mutate(r, { onSuccess: () => setDel(null) })} />
    </div>
  );
}

function SalaryPayDialog({ ids, month, asOf, onClose }: { ids: string[] | null; month: string; asOf: string; onClose: () => void }) {
  const open = !!ids;
  const emps = useEmployees();
  // owed up to the end of the month being paid: slips up to that month − salary paid − advances
  const bal = useRpc<Row[]>("labour_position", { p_as_of: asOf }, open);
  const [amt, setAmt] = useState<Record<string, string>>({});
  const [rec, setRec] = useState<Record<string, string>>({});
  const [f, setF] = useState<Row>({});
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const rows = (bal.data ?? []).filter(b => ids?.includes(b.employee_id));
  useEffect(() => {
    if (!open || !bal.data) return;
    const rc = Object.fromEntries(rows.map(b => [b.employee_id, r2(Math.min(Math.max(0, n(b.advance_outstanding)), Math.max(0, n(b.wages_due))))]));
    setRec(Object.fromEntries(Object.entries(rc).map(([k, v]) => [k, v ? String(v) : ""])));
    setAmt(Object.fromEntries(rows.map(b => [b.employee_id, String(r2(Math.max(0, n(b.wages_due) - rc[b.employee_id])))])));
    setF({ account_id: "", date: todayISO(), mode: "neft", reference: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, bal.data]);
  const paying = rows.map(b => b.employee_id).filter(id => n(amt[id]) > 0 || n(rec[id]) > 0);
  const total = paying.reduce((t, id) => t + n(amt[id]), 0);
  const over = rows.some(b => n(rec[b.employee_id]) > Math.max(0, n(b.advance_outstanding)) + 0.001);
  const save = useAction(() => rpc("pay_salary", { p_account: f.account_id || null, p_date: f.date, p_month: month, p_mode: f.mode, p_reference: f.reference || null,
    p_lines: paying.map(id => ({ employee_id: id, amount: n(amt[id]), recover: n(rec[id]) })) }), `Salary paid: ${inr(total)}`);
  const nm = (id: string) => (emps.data ?? []).find(e => e.id === id)?.name ?? "";
  return (
    <Modal open={open} onClose={onClose} width="max-w-2xl" title={`Pay salary · ${fmtDate(month).replace(/^\d+ /, "")}`}
      footer={<><button className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={(total > 0 && !f.account_id) || !paying.length || over || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: onClose })}>{save.isPending && <Spinner className="text-white" />}Pay {inr(total)}</button></>}>
      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-3">
          <Field label="Paid from" required className="col-span-3"><AccountSelect value={f.account_id ?? ""} onChange={v => setF({ ...f, account_id: v })} /></Field>
          <Field label="Date"><Input type="date" value={f.date ?? ""} onChange={e => setF({ ...f, date: e.target.value })} /></Field>
          <Field label="Mode"><ModeSelect value={f.mode ?? "neft"} onChange={v => setF({ ...f, mode: v })} /></Field>
          <Field label="Reference"><Input value={f.reference ?? ""} onChange={e => setF({ ...f, reference: e.target.value })} /></Field>
        </div>
        <table className="w-full rounded-lg border border-slate-200 text-sm"><thead><tr className="bg-slate-50"><th className="th">Staff</th><th className="th text-right" title="All slips − salary paid, before taking any advance back">Salary owed</th><th className="th text-right">Advance</th><th className="th w-32">Recover</th><th className="th w-32">Pay now</th></tr></thead>
          <tbody>{rows.map(b => (
            <tr key={b.employee_id} className="border-t border-slate-100"><td className="px-4 py-1.5">{nm(b.employee_id)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{inr(b.wages_due)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums">{inr(b.advance_outstanding)}</td>
              <td className="px-2 py-1">{n(b.advance_outstanding) > 0 ? <MoneyInput value={rec[b.employee_id] ?? ""} onChange={v => { setRec({ ...rec, [b.employee_id]: v }); setAmt({ ...amt, [b.employee_id]: String(r2(Math.max(0, n(b.wages_due) - n(v)))) }); }} /> : null}</td>
              <td className="px-2 py-1"><MoneyInput aria-label={`Pay ${nm(b.employee_id)}`} value={amt[b.employee_id] ?? ""} onChange={v => setAmt({ ...amt, [b.employee_id]: v })} /></td></tr>))}
          </tbody></table>
        <div className="text-xs text-ink-500">Saved in the cash book as <b>Salary payment</b> (no site). The cost is the salary slip, already in the P&L under head office.</div>
      </div>
    </Modal>
  );
}
