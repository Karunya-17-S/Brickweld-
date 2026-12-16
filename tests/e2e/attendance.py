"""Attendance fixes (14 Dec 2026), through the real UI, with the client's own cases.
Usage: python3 tests/e2e/attendance.py   (shim on :54321, DB 'bw' freshly seeded by tests/e2e/reset.sh)"""
import os, re, subprocess
from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get("BASE", "http://localhost:54321")
PW = "Test@12345"
passed, failed = 0, []

def sql(q):
    r = subprocess.run(["psql", "-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", "bw", "-qtAc", q], capture_output=True, text=True)
    if r.returncode: raise RuntimeError(r.stderr)
    return r.stdout.strip()

def check(name, cond, detail=""):
    global passed
    if cond: passed += 1; print("  ✓", name)
    else: failed.append(name + (f" — {detail}" if detail else "")); print("  ✗", name, detail)

def login(b, email):
    page = b.new_context(viewport={"width": 1500, "height": 950}).new_page()
    page._errs = []
    page.on("pageerror", lambda e: page._errs.append(str(e)))
    page.goto(BASE + "/login")
    page.fill("input[type=email]", email); page.fill("input[type=password]", PW)
    page.get_by_role("button", name=re.compile("sign in", re.I)).click()
    page.wait_for_url(re.compile(r"/(dashboard|attendance)"), timeout=15000)
    page.wait_for_load_state("networkidle")
    return page

# --- data: two sites known only by codes 3033 / 637, three workers with codes that sort badly as text
monday = sql("SELECT (date_trunc('week', current_date)::date + 0)::text")      # this week's Monday
ws = int(sql("SELECT week_start FROM company_settings"))
week_start = sql(f"SELECT (current_date - ((extract(dow FROM current_date)::int - {ws} + 7) % 7))::text")
d1 = sql(f"SELECT ('{week_start}'::date + 1)::text")   # 2nd day of the shown week
shed = sql("INSERT INTO projects(code,name,kind,status) VALUES ('3033','SHED Building','site','active') RETURNING id")
supr = sql("INSERT INTO projects(code,name,kind,status) VALUES ('637','SUPRABHAT Farm','site','active') RETURNING id")
team = sql("INSERT INTO teams(name) VALUES ('ZZ Sort Team') RETURNING id")
karin = sql(f"INSERT INTO employees(code,name,team_id) VALUES ('L-18','Karin Dev','{team}') RETURNING id")
arun = sql(f"INSERT INTO employees(code,name,team_id) VALUES ('L-007','Zubair','{team}') RETURNING id")
babu = sql(f"INSERT INTO employees(code,name,team_id) VALUES ('L-100','Abdul','{team}') RETURNING id")
for e in (karin, arun, babu): sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{e}',700,'2026-01-01')")
sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{karin}','{shed}','{d1}',1),('{karin}','{supr}','{d1}',0.5),('{arun}','{supr}','{d1}',1)")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    acc = login(b, "acc@bw.test")
    acc.goto(BASE + "/attendance?view=sheet"); acc.wait_for_load_state("networkidle")
    site = acc.locator("label", has_text="Marking for site").locator("select")
    site.select_option(shed); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(400)

    print("\n1. Split-site day")
    cell = acc.get_by_role("button", name=f"Karin Dev {d1}")
    txt = cell.inner_text()
    check("Cell shows the day total 1.5", txt.splitlines()[0].strip() == "1.5", repr(txt))
    check("Cell lists both sites by name", "SHED Building" in txt and "SUPRABHAT Farm" in txt, repr(txt))
    row = acc.locator("tr", has_text="Karin Dev").first
    tds = row.locator("td")
    days_here = tds.nth(8).inner_text().strip()
    check("'Days here' stays SHED only (1)", days_here == "1", days_here)
    allsites = tds.nth(11).inner_text()
    check("'All sites' shows 1.5 with the split", allsites.startswith("1.5") and "SHED Building 1" in allsites and "SUPRABHAT Farm 0.5" in allsites, repr(allsites))

    print("\n2. Edit / remove the other site's entry while SHED (3033) is selected")
    zrow = acc.locator("tr", has_text="Zubair").first
    zall = zrow.locator("td").nth(11).inner_text()
    check("Single-site worker also gets the site breakdown under All sites", "SUPRABHAT Farm 1" in zall, repr(zall))
    acc.get_by_role("button", name=f"Zubair {d1}").click()
    d = acc.get_by_role("dialog"); expect(d).to_be_visible()
    check("Editor opens the saved SUPRABHAT entry (not a new SHED one)", d.get_by_text("Editing the entry at SUPRABHAT Farm").count() == 1)
    check("Remove is shown for that entry", d.get_by_role("button", name="Remove SUPRABHAT Farm entry").count() == 1)
    before = sql(f"SELECT count(*) FROM attendance WHERE employee_id='{arun}' AND work_date='{d1}' AND deleted_at IS NULL")
    d.get_by_role("button", name="½ day").click(); acc.wait_for_timeout(900)
    after = sql(f"SELECT count(*)||'|'||string_agg(p.code||'='||a.day_value, ',') FROM attendance a JOIN projects p ON p.id=a.project_id WHERE employee_id='{arun}' AND work_date='{d1}' AND a.deleted_at IS NULL")
    check("Correcting 637 while 3033 is selected updates that row — no new row", before == "1" and after == "1|637=0.5", f"{before} → {after}")

    acc.get_by_role("button", name=f"Karin Dev {d1}").click(); d = acc.get_by_role("dialog")
    check("Both of Karin's entries are listed", d.get_by_text("SHED Building", exact=False).count() >= 1 and d.get_by_text("SUPRABHAT Farm").count() >= 1)
    d.get_by_role("button", name="Edit SUPRABHAT Farm entry").click()
    check("Choosing Edit on the other entry switches to it", d.get_by_text("Editing the entry at SUPRABHAT Farm").count() == 1)
    d.get_by_role("button", name="Remove SUPRABHAT Farm entry").click()
    rd = acc.get_by_role("dialog").last
    check("Removal asks to confirm, naming the site", rd.get_by_text(re.compile("at SUPRABHAT Farm")).count() >= 1)
    rd.locator("textarea, input[type=text]").first.fill("Worked only at SHED")
    rd.get_by_role("button", name="Remove").click(); acc.wait_for_timeout(900)
    left = sql(f"SELECT string_agg(p.code, ',') FROM attendance a JOIN projects p ON p.id=a.project_id WHERE employee_id='{karin}' AND work_date='{d1}' AND a.deleted_at IS NULL")
    check("Exactly the SUPRABHAT entry was removed", left == "3033", left)
    check("Removal is in the audit log with the reason", sql(f"SELECT count(*) FROM audit_log WHERE table_name='attendance' AND action='delete' AND reason='Worked only at SHED'") == "1")

    print("\n3. Moving an entry onto a site that already has one is blocked with a clear message")
    sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{karin}','{supr}','{d1}',0.5)")
    acc.reload(); acc.wait_for_load_state("networkidle"); site.select_option(shed); acc.wait_for_timeout(400)
    acc.get_by_role("button", name=f"Karin Dev {d1}").click(); d = acc.get_by_role("dialog")
    d.locator("label", has_text="Site").locator("select").select_option(supr)
    check("Clash shown on the Site field and saving disabled", d.get_by_text(re.compile("already has an entry at SUPRABHAT Farm")).count() == 1 and d.get_by_role("button", name="Save changes").is_disabled())
    d.get_by_role("button", name="Cancel").click()
    shed_id = sql(f"SELECT id FROM attendance WHERE employee_id='{karin}' AND project_id='{shed}' AND work_date='{d1}' AND deleted_at IS NULL")
    uid = sql("SELECT id FROM auth.users WHERE email='acc@bw.test'")
    r = subprocess.run(["psql", "-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", "bw", "-c",
        f"""SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '{uid}', false);
            SELECT save_attendance('[{{"employee_id":"{karin}","work_date":"{d1}","id":"{shed_id}","project_id":"{supr}","day_value":1}}]'::jsonb, true);"""], capture_output=True, text=True)
    check("Server also refuses the move with a plain message", "already has an entry at SUPRABHAT Farm" in r.stderr, r.stderr[:200])
    r = subprocess.run(["psql", "-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", "bw", "-c",
        f"""SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '{uid}', false);
            SELECT save_attendance('[{{"employee_id":"{karin}","work_date":"{d1}","id":"00000000-0000-0000-0000-000000000000","project_id":"{shed}","day_value":1}}]'::jsonb, true);"""], capture_output=True, text=True)
    n_rows = sql(f"SELECT count(*) FROM attendance WHERE employee_id='{karin}' AND work_date='{d1}' AND deleted_at IS NULL")
    check("Editing an entry that no longer exists never adds a row", "changed or removed by someone else" in r.stderr and n_rows == "2", f"{n_rows} {r.stderr[:120]}")

    print("\n4. Man-days rows")
    acc.reload(); acc.wait_for_load_state("networkidle"); site.select_option(shed); acc.wait_for_timeout(400)
    here_row = acc.locator("tfoot tr").nth(0).inner_text(); all_row = acc.locator("tfoot tr").nth(1).inner_text()
    check("Footer has 'Man-days here' (SHED) and 'Man-days, all sites'", "Man-days here" in here_row and "SHED Building" in here_row and "Man-days, all sites" in all_row)
    exp_all = sql(f"SELECT coalesce(sum(day_value),0) FROM attendance WHERE work_date='{d1}' AND deleted_at IS NULL AND employee_id IN (SELECT id FROM employees)")
    check("All-sites man-days count other sites too", re.sub(r"\.0$", "", exp_all.rstrip("0").rstrip(".") if "." in exp_all else exp_all) in all_row.split(), f"{exp_all} in {all_row}")

    print("\n5. Sorting by worker code (natural order)")
    def order():
        names = [x.strip() for x in acc.locator("tbody tr").filter(has_text=re.compile("Karin Dev|Zubair|Abdul")).locator("td:first-child div.font-medium").all_inner_texts()]
        return [n for n in names if n in ("Karin Dev", "Zubair", "Abdul")]
    acc.locator("label", has_text="Sort workers by").locator("select").select_option("code"); acc.wait_for_timeout(300)
    check("Code ascending: L-007, L-18, L-100", order() == ["Zubair", "Karin Dev", "Abdul"], str(order()))
    acc.get_by_role("button", name="Sort by Code").click(); acc.wait_for_timeout(300)
    check("Click Code header again: descending", order() == ["Abdul", "Karin Dev", "Zubair"], str(order()))
    acc.get_by_role("button", name="Sort by Name").click(); acc.wait_for_timeout(300)
    check("Sort by name A→Z", order() == ["Abdul", "Karin Dev", "Zubair"], str(order()))
    acc.reload(); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(300)
    check("Sort choice is remembered", acc.locator("label", has_text="Sort workers by").locator("select").input_value() == "name")
    acc.locator("label", has_text="Sort workers by").locator("select").select_option("code")
    acc.goto(BASE + "/attendance?view=wages"); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(500)
    wn = [x for x in acc.locator("tbody tr td:first-child div.font-medium").all_inner_texts() if x in ("Karin Dev", "Zubair", "Abdul")]
    check("Wages sheet follows the same code order", wn == ["Zubair", "Karin Dev", "Abdul"], str(wn))
    acc.goto(BASE + "/masters?tab=workers"); acc.wait_for_load_state("networkidle")
    acc.get_by_role("columnheader", name=re.compile("^Code")).click(); acc.wait_for_timeout(300)
    codes = [c for c in acc.locator("tbody tr td:first-child").all_inner_texts() if c.strip() in ("L-007", "L-18", "L-100")] or \
            [c for c in acc.locator("tbody tr").all_inner_texts() for k in ("L-007", "L-18", "L-100") if k in c]
    check("Masters list also sorts codes naturally", [c for c in (re.findall(r"L-\d+", " ".join(codes))) if c in ("L-007", "L-18", "L-100")][:3] == ["L-007", "L-18", "L-100"], str(codes)[:120])

    print("\n6. Monthly register uses site names")
    acc.goto(BASE + "/attendance?view=month"); acc.wait_for_load_state("networkidle")
    acc.locator("input[type=month]").fill(d1[:7]); acc.wait_for_timeout(600)
    check("By-site column shows names", acc.locator("tr", has_text="Karin Dev").filter(has_text="SHED Building").count() >= 1)
    check("No JS errors", not acc._errs, "; ".join(acc._errs[:3]))
    b.close()

print(f"\n{passed} passed, {len(failed)} failed")
if failed: print("Failures:\n - " + "\n - ".join(failed))
raise SystemExit(1 if failed else 0)
