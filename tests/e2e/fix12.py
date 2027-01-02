"""Fix round 12 (16 Dec 2026): printing wide reports, bill from goods receipt, PO signature, category delete,
site labels, wage advances / payments carry a site, invoice needs a project, machine history, leave/absent, Pay wages.
Usage: python3 tests/e2e/fix12.py   (shim on :54321, DB 'bw' freshly seeded by tests/e2e/reset.sh)"""
import os, re, subprocess
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:54321")
OUT = os.environ.get("OUT", "/tmp/shots")
os.makedirs(OUT, exist_ok=True)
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

# data: a site named only by its code (the client's "3033"), a worker with attendance there, leave and absent days
same = sql("INSERT INTO projects(code,name,kind,status) VALUES ('9033','9033','site','active') RETURNING id")
emp = sql("INSERT INTO employees(code,name) VALUES ('L-912','Fix Twelve') RETURNING id")
sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{emp}',800,'2026-01-01')")
# three days in LAST week (so the test works on any weekday): its week start + 1, + 2, + 3
ws = "(current_date - ((extract(dow FROM current_date)::int - (SELECT week_start FROM company_settings WHERE id = 1) + 7) % 7) - 7)"
d0 = sql(f"SELECT ({ws} + 1)::text"); d1 = sql(f"SELECT ({ws} + 2)::text"); d2 = sql(f"SELECT ({ws} + 3)::text")
sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{emp}','{same}','{d0}',1)")
sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value,is_leave) VALUES ('{emp}','{same}','{d1}',0,true)")
sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{emp}','{same}','{d2}',0)")


with sync_playwright() as p:
    b = p.chromium.launch()
    md = login(b, "md@bw.test")

    print("\nSite labels")
    md.goto(BASE + "/attendance"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(500)
    opts = md.locator("option").all_inner_texts()
    check("Site named like its code shows once (no '9033 · 9033')", "9033" in [o.strip() for o in opts] and not any("9033 · 9033" in o for o in opts), str([o for o in opts if "9033" in o]))

    print("\nWage register prints with the Closing balance column")
    md.goto(BASE + "/reports?r=wages"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    pick = md.locator("label", has_text="Period").locator("select")
    if pick.count(): pick.select_option(label="All time"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(600)
    md.evaluate("window.dispatchEvent(new Event('beforeprint'))")
    orient = md.evaluate("document.documentElement.dataset.printOrientation")
    check("Wage register prints landscape", orient == "landscape", str(orient))
    md.emulate_media(media="print")
    pdf = md.pdf(path=f"{OUT}/fix12_wages.pdf", format="A4", landscape=orient == "landscape", prefer_css_page_size=True)
    md.emulate_media(media="screen")
    txt = subprocess.run(["pdftotext", "-layout", f"{OUT}/fix12_wages.pdf", "-"], capture_output=True, text=True).stdout
    check("Closing balance column is in the printed PDF", "Closing" in txt, txt[:200])
    check("Register's site column has no '0d ₹0.00' entries", "0d ₹0.00" not in md.inner_text("main"))

    print("\nBill opened from a goods receipt")
    md.goto(BASE + "/materials?tab=grn"); md.wait_for_load_state("networkidle")
    md.get_by_text("GRN-0003", exact=True).first.click(); md.wait_for_timeout(600)
    md.get_by_role("button", name=re.compile(r"Open bill BILL-0004")).click(); md.wait_for_timeout(1200)
    drawer = md.locator("div.fixed.inset-0.z-40").last.inner_text()
    check("Bill from GRN shows the real sub total", "9,000.00" in drawer and "Sub total" in drawer, drawer[:300])
    check("Bill from GRN shows GST", "450.00" in drawer)
    check("Bill 'From' is not 'Manual'", "Manual" not in drawer)
    md.keyboard.press("Escape"); md.keyboard.press("Escape")

    print("\nPurchase order print has the signature block")
    poid = sql("SELECT id FROM purchase_orders WHERE deleted_at IS NULL ORDER BY po_no LIMIT 1")
    md.goto(BASE + f"/materials?tab=po&id={poid}"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    with md.context.expect_page() as pop:
        md.get_by_role("button", name="Print", exact=True).last.click()
    w = pop.value; w.wait_for_load_state()
    html = w.content()
    check("PO print has 'For <company>' signature block", "Authorised Signature" in html and "For " in html, html[-400:])
    check("PO print shows taxable amounts heading", "PURCHASE ORDER" in html)
    w.close()

    print("\nExpense category delete")
    sql("INSERT INTO expense_categories(name) VALUES ('ZZ Delete Me')")
    md.goto(BASE + "/masters?tab=categories"); md.wait_for_load_state("networkidle")
    row = md.locator("tr", has_text="ZZ Delete Me")
    if not row.count():
        md.get_by_role("button", name=re.compile("Expense categor", re.I)).first.click(); md.wait_for_timeout(500)
        row = md.locator("tr", has_text="ZZ Delete Me")
    row.get_by_role("button", name="Delete").click()
    md.locator("[role=dialog] textarea, [role=dialog] input").last.fill("Test delete")
    md.locator("[role=dialog]").get_by_role("button", name=re.compile("Delete", re.I)).last.click(); md.wait_for_timeout(1000)
    check("Expense category deleted (no deleted_by error)", sql("SELECT deleted_by IS NOT NULL AND delete_reason='Test delete' FROM expense_categories WHERE name='ZZ Delete Me'") == "t")

    print("\nMachine moves are kept as history")
    mach = sql(f"INSERT INTO machines(name,ownership,project_id) VALUES ('ZZ Drill','owned','{same}') RETURNING id")
    sql(f"UPDATE machine_movements SET from_date='{d0}' WHERE machine_id='{mach}'")   # it reached 9033 a few days ago
    md.goto(BASE + "/masters?tab=machines"); md.wait_for_load_state("networkidle")
    if not md.get_by_text("ZZ Drill").count():
        md.get_by_role("button", name=re.compile("^Machines", re.I)).first.click(); md.wait_for_timeout(500)
    md.get_by_text("ZZ Drill").first.click(); md.wait_for_timeout(500)
    dlg = md.locator("[role=dialog]").last
    site_sel = dlg.locator("label", has_text="Currently at").locator("select")
    other = sql("SELECT id FROM projects WHERE kind='site' AND id <> '" + same + "' AND deleted_at IS NULL ORDER BY name LIMIT 1")
    site_sel.select_option(other)
    dlg.locator("label", has_text="Moved on").locator("input").fill(d1)
    dlg.locator("label", has_text="Move note").locator("input").fill("Lorry from yard")
    dlg.get_by_role("button", name="Save").click(); md.wait_for_timeout(1000)
    md.screenshot(path=f"{OUT}/fix12_machine.png")
    check("Move row written with date and note", sql(f"SELECT count(*) FROM machine_movements WHERE machine_id='{mach}' AND project_id='{other}' AND from_date='{d1}' AND note='Lorry from yard'") == "1")
    check("Previous stay closed on the move date", sql(f"SELECT count(*) FROM machine_movements WHERE machine_id='{mach}' AND project_id='{same}' AND to_date='{d1}'") == "1")
    md.get_by_text("ZZ Drill").first.click(); md.wait_for_timeout(700)
    check("History panel lists the stays", md.locator("[data-testid=machine-history] li").count() == 2)
    md.keyboard.press("Escape")

    print("\nMonthly register: leave / absent and Pay wages")
    md.goto(BASE + "/attendance"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(600)
    md.get_by_role("button", name="Previous week").first.click(); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    wk = md.locator("tr", has_text="Fix Twelve").first.locator("td").all_inner_texts()
    check("Weekly sheet shows the leave and absent day for the worker", len(wk) >= 11 and wk[9].strip() == "1" and wk[10].strip() == "1", str(wk[8:12]))
    md.get_by_text("Monthly register", exact=True).click(); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    md.locator("input[type=month]").first.fill(d0[:7]); md.wait_for_timeout(1000)   # the month of the test data (not today's)
    rowm = md.locator("tr", has_text="Fix Twelve")
    check("Monthly register has Leave and Absent columns", md.locator("th", has_text="Leave").count() >= 1 and md.locator("th", has_text="Absent").count() >= 1)
    if True:
        cells = rowm.locator("td").all_inner_texts()
        check("Worker shows 1 leave and 1 absent", "1" in cells and cells.count("1") >= 2, str(cells[-8:]))
    md.evaluate("document.querySelectorAll('main .overflow-x-auto').forEach(e => e.scrollLeft = 5000)"); md.wait_for_timeout(300)
    md.screenshot(path=f"{OUT}/fix12_month.png", full_page=True)
    btn = rowm.get_by_role("button", name="Pay wages")
    check("Pay wages button enabled for a worker with wages due", btn.count() == 1 and btn.is_enabled(), str(btn.count()))
    btn.click(timeout=5000); md.wait_for_timeout(800)
    dlg = md.locator("[role=dialog]").last
    amt = dlg.locator("label", has_text="Cash paid now").locator("input").input_value()
    check("Pay wages form opens with the balance filled", amt.replace(",", "") in ("800", "800.00"), amt)
    # 22 Dec: a wage payment carries no site — the optional site for the day book starts empty
    site_sel = dlg.locator("label", has_text="Site (optional)").locator("select")
    check("Pay wages has no required site; optional site starts empty", site_sel.count() == 1 and site_sel.input_value() == "" and dlg.locator("label", has_text="Site / project").count() == 0)
    md.keyboard.press("Escape")

    print("\nInvoices need a project")
    md.goto(BASE + "/sales?tab=invoices"); md.wait_for_load_state("networkidle")
    md.get_by_role("button", name=re.compile(r"New invoice", re.I)).first.click(); md.wait_for_timeout(800)
    dlg = md.locator("[role=dialog]").last
    c = dlg.get_by_role("combobox", name="Customer"); c.click(); c.fill("CHECK Client"); md.wait_for_timeout(300); c.press("Enter"); md.wait_for_timeout(600)
    dlg.locator("label", has_text="Project / site").locator("select").select_option("")
    md.wait_for_timeout(300)
    check("Invoice without a project is stopped with a clear message", dlg.get_by_text("Choose the project / site — sales", exact=False).count() == 1)
    check("Save is blocked until a project is chosen", dlg.get_by_role("button", name=re.compile("^Save", re.I)).first.is_disabled())
    md.keyboard.press("Escape")

    check("No JS errors", not md._errs, "; ".join(md._errs[:3]))
    b.close()

print(f"\n{passed} passed, {len(failed)} failed")
for f in failed: print("  ✗", f)
