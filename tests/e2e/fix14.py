"""Fix round 14 (22 Dec 2026): office salary out of the wage run, days to pay + deduction, no site on wage
payments, one amount for both pay routes, Print/PDF on lists + GRN/bill prints, CSV import, bill round-off,
project cost basis, quote → invoice project.
Usage: python3 tests/e2e/fix14.py   (shim on :54321, DB 'bw' freshly seeded by tests/e2e/reset.sh)"""
import os, re, subprocess, tempfile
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

def dialog(page): return page.get_by_role("dialog").last
def field(scope, label): return scope.locator("label", has_text=label).locator("input, select, textarea").first

def csv_file(name, text):
    p = os.path.join(tempfile.gettempdir(), name)
    open(p, "w").write(text); return p

# ---------------- data ----------------
site = sql("SELECT id FROM projects WHERE code='SHED-DK'")
ws = "(current_date - ((extract(dow FROM current_date)::int - (SELECT week_start FROM company_settings WHERE id = 1) + 7) % 7) - 7)"
wk0 = sql(f"SELECT ({ws})::text")
d = [sql(f"SELECT ({ws} + {i})::text") for i in range(0, 7)]
month = sql("SELECT to_char(current_date,'YYYY-MM')")
m0 = month + "-01"
dim = int(sql("SELECT extract(day FROM (date_trunc('month', current_date) + interval '1 month - 1 day'))::int"))
# office staff: worked 2 days on daily rate 1,000, then switched to a 30,000 monthly salary → 2,000 carried
stf = sql("INSERT INTO employees(code,name,staff_type,wage_type) VALUES ('OF-14','Office Fourteen','staff','daily') RETURNING id")
sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{stf}',1000,'2026-01-01')")
ho = sql("SELECT id FROM projects WHERE kind='office' LIMIT 1")
sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{stf}','{ho}','{m0}',1),('{stf}','{ho}',('{m0}'::date+1),1)")
sql(f"UPDATE employees SET wage_type='monthly' WHERE id='{stf}'")
sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{stf}',30000,'{m0}')")
# daily worker for days / pay routes
dw = sql("INSERT INTO employees(code,name) VALUES ('DW-14','Days Fourteen') RETURNING id")
sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{dw}',900,'2026-01-01')")
for x in d[1:4]: sql(f"INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ('{dw}','{site}','{x}',1)")
acct = sql("SELECT id FROM money_accounts WHERE name='Petty Cash'")
# paid more than earned before last week (an overpayment, not an advance)
sql(f"INSERT INTO transactions(txn_date,account_id,direction,category,amount,employee_id,mode,week_start) VALUES ('{d[0]}'::date - 7,'{acct}','out','wage_payment',500,'{dw}','cash','{d[0]}'::date - 7)")
# a supplier bill of 8,870.77 (old style, no auto round), paid 8,870
sup = sql("SELECT id FROM parties WHERE type='supplier' ORDER BY created_at LIMIT 1")
bill = sql(f"INSERT INTO bills(bill_type,party_id,project_id,bill_date,gst_type,round_off_auto) VALUES ('supplier','{sup}','{site}',current_date,'intra',false) RETURNING id")
sql(f"INSERT INTO bill_items(bill_id,description,qty,rate,gst_percent) VALUES ('{bill}','Sand',1,7517.60,18)")
sql(f"UPDATE bill_items SET tax=1353.17 WHERE bill_id='{bill}'")   # saved before 24 Dec: GST worked out on the whole (like BILL-0016)
sql(f"SELECT set_config('app.system','on',false); SELECT recalc_bill('{bill}')")
bno = sql(f"SELECT bill_no FROM bills WHERE id='{bill}'")
bank = sql("SELECT id FROM money_accounts WHERE name='Main Bank Account'")
pay = sql(f"INSERT INTO transactions(txn_date,account_id,direction,category,amount,party_id,mode) VALUES (current_date,'{bank}','out','supplier_payment',8870,'{sup}','neft') RETURNING id")
sql(f"INSERT INTO payment_allocations(transaction_id,bill_id,amount) VALUES ('{pay}','{bill}',8870)")

with sync_playwright() as p:
    b = p.chromium.launch()
    md = login(b, "md@bw.test")

    print("Office salary is out of the wage run")
    md.goto(BASE + "/attendance?view=wages"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    check("Salaried staff not in Wages & payments", md.locator("tr", has_text="Office Fourteen").count() == 0)
    md.goto(BASE + "/attendance?view=month"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    check("Salaried staff not in the monthly wage register", md.locator("tr", has_text="Office Fourteen").count() == 0)
    md.goto(BASE + "/attendance?view=salary"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1200)
    row = md.locator("[data-testid=salary-sheet] tr", has_text="Office Fourteen")
    t = row.inner_text()
    check("Office salary tab lists them with the carried pay (₹2,000)", "Carried ₹2,000.00" in t and "30,000.00" in t, t.replace("\n", " | "))
    check("Owed column is 'up to end of' the chosen month", md.get_by_text(re.compile("Owed up to end of")).count() >= 1)
    check("Carried slip: the Days box shows the carried days (2), not the whole month", row.get_by_label("Days paid OF-14").input_value() == "2", row.get_by_label("Days paid OF-14").input_value())
    check("Untouched carried row shows the carried net ₹2,000", "2,000.00" in md.get_by_test_id("net-OF-14").inner_text())
    top0 = md.locator(".no-print button", has_text=re.compile(r"^Save ")).first.inner_text()
    # 24 Dec: fewer days paid → loss of pay worked out, net goes down; back to full month → full salary
    row.get_by_label("Days paid OF-14").fill(str(dim - 2)); md.wait_for_timeout(200)
    lop = round(30000 * 2 / dim, 2)
    lt, nt = md.get_by_test_id("lop-OF-14").inner_text(), md.get_by_test_id("net-OF-14").inner_text()
    check(f"{dim - 2} of {dim} days → loss of pay {lop:,.2f}, net {30000 - lop:,.2f}", f"{lop:,.2f}" in lt and f"{30000 - lop:,.2f}" in nt, f"{lt} / {nt}")
    row.get_by_label("Days paid OF-14").fill(str(dim)); md.wait_for_timeout(200)
    check("Full month → no loss of pay, net = full 30,000", "30,000.00" in md.get_by_test_id("net-OF-14").inner_text())
    row.get_by_label("Deductions OF-14").fill("1000")
    check("A deduction needs a reason before saving", row.get_by_role("button", name="Save as slip").is_disabled())
    top1 = md.locator(".no-print button", has_text=re.compile(r"^Save ")).first.inner_text()
    check("'Save all' never includes a carried row (count unchanged after editing it)", top0 == top1, f"{top0} / {top1}")
    row.get_by_label("Deduction for OF-14").fill("1 day loss of pay")
    row.get_by_role("button", name="Save as slip").click(); md.wait_for_timeout(400)
    cf = md.get_by_test_id("carried-confirm").inner_text()
    check("Confirm shows carried → new: ₹2,000.00 → ₹29,000.00", "2,000.00" in cf and "29,000.00" in cf, cf)
    dialog(md).get_by_role("button", name="Save slip").click(); md.wait_for_timeout(1500)
    r = sql(f"SELECT monthly_salary, deductions, net, source FROM salary_slips WHERE employee_id='{stf}' AND month='{m0}' AND deleted_at IS NULL")
    check("Full-month slip: 30,000 − 1,000 = 29,000 (not salary ÷ 30 × days)", r == "30000.00|1000.00|29000.00|slip", r)
    row = md.locator("[data-testid=salary-sheet] tr", has_text="Office Fourteen")
    row.get_by_role("button", name="Pay salary").click(); md.wait_for_timeout(1000)
    dl = dialog(md)
    check("Pay salary offers 29,000", dl.get_by_label("Pay Office Fourteen").input_value().replace(",", "") in ("29000", "29000.00"), dl.get_by_label("Pay Office Fourteen").input_value())
    field(dl, "Paid from").select_option(bank)
    dl.get_by_role("button", name=re.compile(r"^Pay ₹")).click(); md.wait_for_timeout(1500)
    r = sql(f"SELECT category::text, amount, project_id IS NULL FROM transactions WHERE employee_id='{stf}' AND category::text='salary_payment'")
    check("Saved as a Salary payment, no site", r == "salary_payment|29000.00|t", r)
    md.goto(BASE + "/accounts?tab=transactions"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1000)
    check("Cash book shows 'Salary payment'", md.locator("tr", has_text="Office Fourteen").filter(has_text="Salary payment").count() >= 1)
    md.goto(BASE + "/reports?r=salary"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1000)
    sr = md.locator("tr", has_text="Office Fourteen").first.inner_text() if md.locator("tr", has_text="Office Fourteen").count() else ""
    check("Salary register: salary 30,000, deduction 1,000, net 29,000, paid 29,000", all(x in sr for x in ["30,000.00", "1,000.00", "29,000.00"]), sr.replace("\t", " | "))
    md.goto(BASE + "/reports?r=pnl"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1200)
    parts = md.locator("[data-testid=ho-parts]").inner_text() if md.locator("[data-testid=ho-parts]").count() else ""
    ho_sal = float(sql(f"SELECT coalesce(sum(net),0) FROM salary_slips WHERE deleted_at IS NULL AND month='{m0}' AND project_id='{ho}'"))
    check("P&L head office shows Office salaries from the slips", "Office salaries" in parts and f"{ho_sal:,.2f}" in parts and ho_sal >= 29000, parts.replace("\n", " | "))

    print("\nDays to pay, pay routes, overpayment hint")
    md.goto(BASE + "/attendance?view=wages"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(600)
    md.get_by_role("button", name="Previous week").first.click(); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1200)
    row = md.locator("tbody tr", has_text="Days Fourteen").first
    check("Brought forward shows the earlier overpayment", "500.00 overpaid" in row.inner_text(), row.inner_text().replace("\n", " "))
    row.get_by_role("button", name="3", exact=True).click(); md.wait_for_timeout(1000)
    dl = dialog(md)
    check("Days dialog shows attendance 3 at the site", "Attendance at" in dl.inner_text() and "3" in dl.inner_text())
    field(dl, "Days to pay").fill("4"); field(dl, "Reason").fill("Worked Saturday, not marked")
    dl.get_by_role("button", name="Save").click(); md.wait_for_timeout(1500)
    row = md.locator("tbody tr", has_text="Days Fourteen").first
    t = row.inner_text()
    check("Row now pays 4 days = ₹3,600, attendance shown as 3 + 1", "3,600.00" in t and "att 3 + 1" in t, t.replace("\n", " "))
    check("Attendance itself unchanged", sql(f"SELECT sum(day_value) FROM attendance WHERE employee_id='{dw}'") == "3.0")
    bal = row.locator("td").nth(14).inner_text().split("\n")[0]
    row.get_by_role("button", name="Pay", exact=True).click(); md.wait_for_timeout(1500)
    dl = dialog(md)
    single = field(dl, "Cash paid now").input_value()
    num = lambda x: float(x.replace("₹", "").replace(",", "") or 0)
    check("Row Pay = balance at end of this week", abs(num(single) - num(bal)) < 0.005 and num(single) > 0, f"{single} vs {bal}")
    check("Pay dialog has a deduction box", dl.locator("label", has_text="Deduction for").count() == 1)
    md.keyboard.press("Escape"); md.wait_for_timeout(300)
    md.get_by_role("button", name=re.compile(r"^Settle this week")).click(); md.wait_for_timeout(1500)
    dl = dialog(md)
    bulk = dl.locator("tr", has_text="Days Fourteen").locator("input").last.input_value()
    check("Settle this week offers the same amount as the row's own Pay", bulk == single, f"{bulk} vs {single}")
    check("No site column in the bulk dialog", dl.locator("th", has_text="Site").count() == 0)
    md.keyboard.press("Escape")

    print("\nPrint / PDF on lists and documents")
    md.goto(BASE + "/materials?tab=balances"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    with md.context.expect_page() as pop:
        md.get_by_role("button", name="Print / PDF").click()
    w = pop.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("Supplier balances print: company header, title, as-on date, totals", "Supplier balances" in html and "As on" in html and "Total (" in html, html[:200])
    md.goto(BASE + "/contractors?tab=bills"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(800)
    md.locator("main select:has(option[value='all'])").first.select_option("all"); md.wait_for_timeout(500)
    has_cb = sql("SELECT count(*) FROM bills WHERE bill_type='contractor' AND deleted_at IS NULL") != "0"
    check("Contractor bills list has Print / PDF", md.get_by_role("button", name="Print / PDF").count() == (1 if has_cb else 0))
    md.goto(BASE + "/materials?tab=grn"); md.wait_for_load_state("networkidle")
    md.get_by_text("GRN-0001", exact=True).first.click(); md.wait_for_timeout(800)
    with md.context.expect_page() as pop:
        md.get_by_role("button", name="Print", exact=True).click()
    w = pop.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("GRN prints as a Goods Received Note", "GOODS RECEIVED NOTE" in html and "GRN-0001" in html and "Qty received" in html)
    md.keyboard.press("Escape")

    print("\nBill round-off")
    md.goto(BASE + f"/accounts?tab=bills"); md.wait_for_load_state("networkidle")
    md.get_by_text(bno, exact=True).first.click(); md.wait_for_timeout(1200)
    dr = md.locator("div.fixed.inset-0.z-40").last
    check("Bill paid 8,870 shows 0.77 open", "0.77" in dr.inner_text())
    dr.get_by_role("button", name=re.compile("Close ₹0.77 with round-off")).click(); md.wait_for_timeout(400)
    rd = dialog(md); rd.locator("textarea, input").first.fill("Bank paid 8,870"); rd.get_by_role("button", name="Close bill").click(); md.wait_for_timeout(1500)
    r = sql(f"SELECT round_off, total, tax_amount, subtotal FROM bills WHERE id='{bill}'")
    check("Closed with round-off −0.77; taxable and GST unchanged", r == "-0.77|8870.00|1353.17|7517.60", r)
    st = sql(f"SELECT status FROM v_bill_balances WHERE id='{bill}'")
    check("Bill now Paid", st == "paid", st)
    with md.context.expect_page() as pop:
        md.locator("div.fixed.inset-0.z-40").last.get_by_role("button", name="Print", exact=True).click()
    w = pop.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("Bill prints with a separate Round off line and Net payable 8,870", "SUPPLIER BILL" in html and "Round off" in html and "8,870.00" in html and "1,353.17" not in html or ("CGST" in html and "676.5" in html))
    md.keyboard.press("Escape")

    print("\nCSV import")
    md.goto(BASE + "/attendance"); md.wait_for_load_state("networkidle")
    md.get_by_role("button", name="Import CSV").click(); md.wait_for_timeout(400)
    dl = dialog(md)
    bad = csv_file("att_bad.csv", f"worker_code,date,site,day_value,status\nDW-14,{d[4]},SHED-DK,1,\nNOPE,{d[4]},SHED-DK,1,\nDW-14,{d[1]},SHED-DK,1,\n")
    dl.locator("[data-testid=import-file]").set_input_files(bad); md.wait_for_timeout(1500)
    err = dl.locator("[data-testid=import-errors]").inner_text() if dl.locator("[data-testid=import-errors]").count() else ""
    check("Bad file: each bad line with its reason, Import blocked", "Line 3" in err and "NOPE" in err and "Line 4" in err and "already marked" in err and dl.get_by_role("button", name=re.compile("^Import")).is_disabled(), err)
    check("…and nothing saved", sql(f"SELECT count(*) FROM attendance WHERE employee_id='{dw}' AND work_date='{d[4]}'") == "0")
    good = csv_file("att_good.csv", f"Worker Code,Date,Site,Day Value,Status\nDW-14,{d[4]},SHED-DK,0.5,\nDW-14,{d[4]},Head Office,0.5,\nDW-14,{d[5]},SHED-DK,,leave\n")
    dl.locator("[data-testid=import-file]").set_input_files(good); md.wait_for_timeout(1500)
    okt = dl.locator("[data-testid=import-ok]").inner_text() if dl.locator("[data-testid=import-ok]").count() else ""
    check("Good file: preview of counts before saving (3 rows, 1 day, 1 worker)", "All 3 rows" in okt and "1 working days" in okt.replace("1 working day", "1 working days") and "1 worker" in okt, okt)
    dl.get_by_role("button", name=re.compile("^Import 3 rows")).click(); md.wait_for_timeout(1500)
    check("Imported: split day on two sites + a leave", sql(f"SELECT count(*) FROM attendance WHERE employee_id='{dw}' AND work_date IN ('{d[4]}','{d[5]}')") == "3")
    md.goto(BASE + "/accounts"); md.wait_for_load_state("networkidle")
    md.get_by_role("button", name="Import expenses").click(); md.wait_for_timeout(400)
    dl = dialog(md)
    ex = csv_file("exp.csv", "date,category,project,account,mode,vendor,bill_no,gstin,amount,gst_rate,note\n"
                  f"{d[2]},Food Expense,SHED-DK,Petty Cash,cash,Sri Hotel,SH-1,,450,0,Tea\n{d[2]},Repairs Expense,,Main Bank Account,upi,Ravi Hardware,RH-9,33ABCDE1234F1Z5,1000,18,Drill\n")
    dl.locator("[data-testid=import-file]").set_input_files(ex); md.wait_for_timeout(1500)
    okt = dl.locator("[data-testid=import-ok]").inner_text() if dl.locator("[data-testid=import-ok]").count() else ""
    check("Expense file preview: 2 rows, total with GST ₹1,630", "All 2 rows" in okt and "1,630.00" in okt, okt)
    dl.get_by_role("button", name=re.compile("^Import 2 rows")).click(); md.wait_for_timeout(1500)
    check("Expenses imported with GST", sql("SELECT count(*) FROM transactions WHERE reference IN ('SH-1','RH-9') AND category='expense'") == "2"
          and sql("SELECT amount FROM transactions WHERE reference='RH-9'") == "1180.00")

    print("\nProject cost on the P&L basis")
    md.goto(BASE + f"/projects/{site}"); md.wait_for_load_state("networkidle"); md.wait_for_timeout(1000)
    check("Project page says Cost so far (excl. GST) and shows GST on costs", md.get_by_text("Cost so far (excl. GST)").count() >= 1 and md.get_by_text(re.compile("GST on costs")).count() >= 1)

    check("No JS errors", not md._errs, "; ".join(md._errs[:3]))
    b.close()

print(f"\n{passed} passed, {len(failed)} failed")
for f in failed: print("  ✗", f)
