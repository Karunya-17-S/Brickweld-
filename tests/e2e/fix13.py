"""Fix round 13 (21 Dec 2026): print weight & sizes, absent cell, allowance site/category/HO breakdown,
advance recovery, worker opening balance.
Usage: python3 tests/e2e/fix13.py   (shim on :54321, DB 'bw' freshly seeded by tests/e2e/reset.sh)"""
import os, re, json, subprocess
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:54321")
OUT = os.environ.get("OUT", "/tmp/shots")
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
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

# ---- print template, rendered straight from src/lib/salesPrint.ts ----
subprocess.run(["npx", "esbuild", "src/lib/salesPrint.ts", "--bundle", "--platform=node", "--format=esm", "--outfile=/tmp/sp13.mjs", "--alias:@=./src", "--log-level=error"], cwd=ROOT, check=True)
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAAAk0lEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8GXsAAUsJ2v4AAAAASUVORK5CYII="
ctx = {"doc": {"doc_type": "invoice", "doc_no": "INV-9", "doc_date": "2026-12-01", "due_date": "2026-12-16", "gst_type": "intra", "total": 1180, "subtotal": 1000, "status": "sent",
               "customer_name": "Acme Builders", "place_of_supply": "33", "project_name": "Shed"},
       "items": [{"name": "Cement OPC", "qty": 1, "rate": 1000, "gst_percent": 18, "unit": "bag"}],
       "company": {"company_name": "Brickweld", "address": "Line 1\nLine 2", "signatory_name": "R Kumar", "logo_data": PNG, "signature_data": PNG}, "preview": True}
html = subprocess.run(["node", "-e", f"import('/tmp/sp13.mjs').then(m => process.stdout.write(m.salesDocHtml({json.dumps(ctx)})))"], capture_output=True, text=True, check=True).stdout
rctx = {"txn": {"txn_no": "TXN-1", "txn_date": "2026-12-01", "amount": 500, "mode": "cash", "party_name": "Acme Builders"}, "allocs": [], "company": ctx["company"], "customer": {"name": "Acme Builders"}, "preview": True}
rhtml = subprocess.run(["node", "-e", f"import('/tmp/sp13.mjs').then(m => process.stdout.write(m.paymentReceiptHtml({json.dumps(rctx)})))"], capture_output=True, text=True, check=True).stdout

# ---- data ----
site = sql("SELECT id FROM projects WHERE code='SHED-DK'")
ho = sql("SELECT id FROM projects WHERE kind='office' LIMIT 1")
acct = sql("SELECT id FROM money_accounts ORDER BY name LIMIT 1")
ws = "(current_date - ((extract(dow FROM current_date)::int - (SELECT week_start FROM company_settings WHERE id = 1) + 7) % 7) - 7)"
wk0 = sql(f"SELECT ({ws})::text")
d = [sql(f"SELECT ({ws} + {i})::text") for i in range(1, 5)]
emp = sql("INSERT INTO employees(code,name) VALUES ('FX-13','Fix Thirteen') RETURNING id")
sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{emp}',1000,'2026-01-01')")
for x in d[:3]: sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{emp}','{site}','{x}',1)")
sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{emp}','{site}','{d[3]}',0)")   # absent, marked while Shed was selected
sql(f"INSERT INTO transactions(txn_date,account_id,direction,category,amount,employee_id,project_id,mode) VALUES ('{d[0]}','{acct}','out','labour_advance',1000,'{emp}','{site}','cash')")
same_month = d[0][:7] == sql("SELECT to_char(current_date,'YYYY-MM')")

with sync_playwright() as p:
    b = p.chromium.launch()

    print("Print template: weight and sizes")
    pg = b.new_page(); pg.set_content(html); pg.wait_for_timeout(200)
    fw = lambda sel: pg.eval_on_selector(sel, "e => getComputedStyle(e).fontWeight")
    check("Item name prints normal weight", int(pg.evaluate("() => getComputedStyle([...document.querySelectorAll('.items tbody td')].find(td => td.textContent.trim() === 'Cement OPC')).fontWeight")) < 600)
    check("Invoice no / dates / place of supply print normal weight", int(pg.evaluate("() => Math.max(...[...document.querySelectorAll('.grid td:not(.lbl)')].filter(td => !td.querySelector('table')).map(td => +getComputedStyle(td).fontWeight))")) < 600)
    check("No <b> around values", "<b>INV-9" not in html and ": <b>" not in html and "<b>Cement" not in html and "<b><i>" not in html)
    check("Customer name prints normal weight", int(fw(".addr .nm")) < 600)
    check("Company name stays bold", int(fw(".co b")) >= 600)
    check("Total row stays bold", int(pg.evaluate("() => getComputedStyle(document.querySelector('.tot .big td')).fontWeight")) >= 600)
    check("Column headers stay bold", int(fw(".items th")) >= 600)
    lw = pg.evaluate("() => { const td = document.querySelector('td.logo'); const pgw = document.querySelector('.page').getBoundingClientRect().width; return td.getBoundingClientRect().width / pgw }")
    check("Logo box is about 30% of the page width", 0.27 <= lw <= 0.33, f"{lw:.2f}")
    lh = pg.evaluate("() => document.querySelector('td.logo .box').getBoundingClientRect().height")
    check("Logo box is 115px tall", abs(lh - 115) < 1, str(lh))
    va = pg.evaluate("() => [getComputedStyle(document.querySelector('td.logo')).verticalAlign, getComputedStyle(document.querySelector('td.co')).verticalAlign]")
    check("Logo centred against the company block", va == ["middle", "middle"], str(va))
    sh = pg.evaluate("() => document.querySelector('.sig').getBoundingClientRect().height")
    check("Signature box is 65px tall", abs(sh - 65) < 1, str(sh))
    check("Signatory name prints normal weight", "<b>R Kumar" not in html)
    pg.set_content(rhtml); pg.wait_for_timeout(100)
    check("Receipt values print normal weight too", "<td><b>" not in rhtml and int(pg.eval_on_selector(".nm", "e => getComputedStyle(e).fontWeight")) < 600)
    pg.close()

    md = login(b, "md@bw.test")

    print("\nAbsent cell")
    md.goto(BASE + "/attendance"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(500)
    md.get_by_role("button", name="Previous week").first.click(); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    cell = md.get_by_role("button", name=f"Fix Thirteen {d[3]}").inner_text().strip()
    check("Absent cell shows only 'A' (no site name)", cell == "A", repr(cell))
    pres = md.get_by_role("button", name=f"Fix Thirteen {d[0]}").inner_text()
    check("Present cell still shows the site", "Shed" in pres, repr(pres))

    print("\nTransport allowance: site + category")
    md.get_by_text("Wages & payments", exact=True).click(); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1000)
    row = md.locator("tr", has_text="Fix Thirteen").first
    row.get_by_role("button", name="+ add").first.click(); md.wait_for_timeout(600)
    dlg = md.locator("[role=dialog]").last
    dlg.locator("label", has_text="Project / site").locator("select").select_option(ho)
    md.wait_for_timeout(200)
    check("Choosing Head office warns it goes to overhead, not a site", dlg.get_by_text("Head office: this goes to Head office", exact=False).count() == 1)
    cat_txt = dlg.get_by_role("combobox", name="Category").input_value() if dlg.get_by_role("combobox", name="Category").count() else ""
    check("Expense category defaults to Transport Allowance", "Transport Allowance" in cat_txt or dlg.get_by_text("Transport Allowance").count() >= 1, cat_txt)
    dlg.locator("label", has_text="Amount").locator("input").fill("300")
    dlg.locator("label", has_text="Date").locator("input").fill(d[1])
    dlg.get_by_role("button", name="Add").click(); md.wait_for_timeout(1000)
    r = sql(f"SELECT a.project_id='{ho}', c.name FROM wage_adjustments a LEFT JOIN expense_categories c ON c.id=a.expense_category_id WHERE a.employee_id='{emp}'")
    check("Allowance saved with the site and Transport Allowance category", r == "t|Transport Allowance", r)
    dlg.locator("label", has_text="Project / site").locator("select").select_option("")
    check("Allowance cannot be added without a site", dlg.get_by_role("button", name="Add").is_disabled())
    md.keyboard.press("Escape")

    print("\nPay wages with an advance recovery")
    md.goto(BASE + "/attendance"); md.wait_for_load_state("networkidle")
    md.get_by_text("Monthly register", exact=True).click(); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    if not same_month:
        md.locator("input[type=month]").fill(d[0][:7]); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    md.locator("tr", has_text="Fix Thirteen").get_by_role("button", name="Pay wages").click(); md.wait_for_timeout(1200)
    dlg = md.locator("[role=dialog]").last
    summ = dlg.locator("[data-testid=pay-summary]").inner_text()
    check("From the monthly register the form pays the total owed to date", "Total owed to date" in summ)
    check("Pay form shows wages owed, advance and net", "3,300.00" in summ and "1,000.00" in summ and "2,300.00" in summ, summ.replace("\n", " "))
    recv = dlg.locator("label", has_text="Recover from advance").locator("input")
    cash = dlg.locator("label", has_text="Cash paid now").locator("input")
    check("Recovery defaults to the whole advance, cash to the rest", recv.input_value().replace(",", "") in ("1000", "1000.00") and cash.input_value().replace(",", "") in ("2300", "2300.00"), f"{recv.input_value()} / {cash.input_value()}")
    dlg.locator("label", has_text="For week starting").locator("input").fill(wk0); md.wait_for_timeout(1200)
    check("Paying for a week says it pays up to the end of that week", "end of the week" in dlg.locator("[data-testid=pay-basis]").inner_text())
    recv = dlg.locator("label", has_text="Recover from advance").locator("input")
    recv.fill("400"); md.wait_for_timeout(200)
    check("Lowering the recovery raises the cash", cash.input_value().replace(",", "") in ("2900", "2900.00"), cash.input_value())
    dlg.locator("label", has_text="Paid from").locator("select").select_option(acct)
    dlg.get_by_role("button", name=re.compile("^Save")).click(); md.wait_for_timeout(1500)
    r = sql(f"SELECT (SELECT amount FROM transactions WHERE employee_id='{emp}' AND category='wage_payment'), (SELECT sum(amount) FROM advance_setoffs WHERE employee_id='{emp}' AND deleted_at IS NULL)")
    check("Saved: cash 2,900 and recovery 400", r == "2900.00|400.00", r)

    print("\nWage advances report")
    md.goto(BASE + "/reports?r=advances"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1000)
    tr = md.locator("tr", has_text="Fix Thirteen").first.inner_text()
    check("Per worker: given 1,000 · recovered 400 · to recover 600 at Shed", all(x in tr for x in ["1,000.00", "400.00", "600.00", "Shed"]), tr.replace("\t", " | "))

    print("\nP&L: head office broken down, advances tracked")
    md.goto(BASE + "/reports?r=pnl"); md.wait_for_load_state("networkidle")
    md.locator("label", has_text="Period").locator("select").select_option(label="All time"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1500)
    parts = md.locator("[data-testid=ho-parts]").inner_text() if md.locator("[data-testid=ho-parts]").count() else ""
    check("Head office line is broken into parts, incl. Transport & allowances ₹300", "Transport & allowances" in parts and "300.00" in parts, parts.replace("\n", " | "))
    box = md.locator("div.rounded-lg", has_text="Wage advances").first.inner_text()
    check("Advances box shows recoveries actually made (not worked out from balances)", "Recovered against wages" in box and "400.00" in box, box[:200].replace("\n", " | "))

    print("\nExpenses by category and cash book")
    md.goto(BASE + "/reports?r=expenses"); md.wait_for_load_state("networkidle")
    md.locator("label", has_text="Period").locator("select").select_option(label="All time"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1200)
    check("Expenses by category lists Transport Allowance — paid with wages", md.locator("tr", has_text="Transport Allowance — paid with wages").count() == 1)
    md.goto(BASE + "/reports?r=daybook"); md.wait_for_load_state("networkidle")
    md.locator("label", has_text="Period").locator("select").select_option(label="All time"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1200)
    wl = md.locator("tr", has_text="Fix Thirteen").filter(has_text="Wage payment")
    wrow = wl.first.inner_text() if wl.count() else ""
    check("Day book wage payment notes the allowance paid in it", "incl. allowances ₹300.00" in wrow, wrow.replace("\t", " | "))

    print("\nWorker opening balance")
    md.goto(BASE + "/masters?tab=workers"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(600)
    md.get_by_text("Fix Thirteen", exact=True).first.click(); md.wait_for_timeout(800)
    dlg = md.locator("[role=dialog]").last
    dlg.locator("label", has_text="Wages we owe him").locator("input").fill("500")
    dlg.locator("label", has_text="Advance he holds").locator("input").fill("200")
    check("Opening amount without a date blocks Save", dlg.get_by_role("button", name=re.compile("^Save")).is_disabled())
    dlg.locator("label", has_text="As on date").locator("input").fill(sql(f"SELECT ('{d[0]}'::date - 1)::text"))
    dlg.get_by_role("button", name=re.compile("^Save")).click(); md.wait_for_timeout(1500)
    r = sql(f"SELECT opening_balance, opening_advance FROM employee_openings WHERE employee_id='{emp}'")
    check("Opening balance saved", r == "500.00|200.00", r)
    md.goto(BASE + "/masters?tab=workers"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1000)
    wr = md.locator("tr", has_text="Fix Thirteen").first.inner_text()
    # net before: 3,300 − 1,000 − 2,900 = −600 → +500 − 200 = −300; advance to recover 600 + 200 = 800
    check("Balance and advance include the opening figures", "-300.00" in wr.replace("−", "-").replace("₹", "").replace(" ", "") or "300.00 adv" in wr, wr.replace("\t", " | "))
    check("Advance to recover = 600 + opening 200", "800.00" in wr, wr.replace("\t", " | "))

    check("No JS errors", not md._errs, "; ".join(md._errs[:3]))
    b.close()

print(f"\n{passed} passed, {len(failed)} failed")
for f in failed: print("  ✗", f)
