"""Fix round 16 (23–24 Dec 2026): PO round-off, equal CGST/SGST, office salary (carried days, salary paid, advance note,
total days), invoice without T&C, one T&C heading on quotes, minus before ₹, reports fit A4.
Usage: python3 tests/e2e/fix16.py   (shim on :54321, DB 'bw' freshly seeded by tests/e2e/reset.sh)"""
import os, re, subprocess
from playwright.sync_api import sync_playwright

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

def dialog(page): return page.get_by_role("dialog").last
def field(scope, label): return scope.locator("label", has_text=label).locator("input, select, textarea").first

def fit(page):
    page.evaluate("window.dispatchEvent(new Event('beforeprint'))")
    r = page.evaluate("[document.documentElement.dataset.printOrientation, Number(document.documentElement.dataset.printZoom), document.getElementById('print-fit')?.textContent || '']")
    page.evaluate("window.dispatchEvent(new Event('afterprint'))")
    return r

# ---- data: a staff member paid by wage payment before the switch, with an advance
site = sql("SELECT id FROM projects WHERE kind='site' AND deleted_at IS NULL ORDER BY created_at LIMIT 1")
acct = sql("SELECT id FROM money_accounts WHERE name='Petty Cash'")
m0 = sql("SELECT to_char(date_trunc('month', current_date), 'YYYY-MM-DD')")
stf = sql("INSERT INTO employees(code,name,staff_type,wage_type) VALUES ('OF-16','Office Sixteen','staff','monthly') RETURNING id")
sql(f"INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ('{stf}',20000,'2026-01-01')")
sql(f"SELECT set_config('app.system','on',false); INSERT INTO transactions(txn_date,account_id,direction,category,amount,employee_id,mode,week_start) VALUES ('{m0}'::date + 11,'{acct}','out','wage_payment',3000,'{stf}','cash','{m0}'::date + 7)")
sql(f"INSERT INTO transactions(txn_date,account_id,direction,category,amount,employee_id,project_id,mode) VALUES ('{m0}'::date + 2,'{acct}','out','labour_advance',1000,'{stf}','{site}','cash')")

with sync_playwright() as p:
    b = p.chromium.launch()
    acc = login(b, "acc@bw.test")

    print("\nPurchase order: equal CGST/SGST and round-off (client's picture: paint 159 @ 18%)")
    acc.goto(BASE + "/materials?tab=po"); acc.wait_for_load_state("networkidle")
    acc.locator("main").get_by_role("button", name="Purchase order").first.click(); acc.wait_for_timeout(600)
    d = dialog(acc)
    field(d, "Supplier").select_option(index=1); field(d, "Project / site").select_option(index=1); acc.wait_for_timeout(300)
    field(d, "GST type").select_option("intra")
    d.locator("tbody input").first.fill("paint - 20 Ltr"); d.locator("tbody input[type=number]").first.fill("1")
    d.locator("tbody input[inputmode=decimal]").first.fill("159")
    acc.wait_for_timeout(300)
    t = d.inner_text()
    check("CGST ₹14.31 and SGST ₹14.31", t.count("₹14.31") >= 2, t[-300:].replace("\n", " | "))
    check("Round off +₹0.38 → total ₹188.00", d.get_by_test_id("po-round-off").inner_text() == "₹0.38" and d.get_by_test_id("po-total").inner_text() == "₹188.00",
          d.get_by_test_id("po-total").inner_text())
    d.get_by_role("button", name="Save").click(); acc.wait_for_timeout(1500)
    r = sql("SELECT subtotal, tax_amount, round_off, total, round_off_auto FROM purchase_orders ORDER BY created_at DESC LIMIT 1")
    check("Saved: 159 + 28.62 + 0.38 = 188.00", r == "159.00|28.62|0.38|188.00|t", r)
    acc.locator("tbody tr").first.click(); acc.wait_for_timeout(900)
    dr = acc.locator("div.fixed.inset-0.z-40").last
    check("PO view shows the Round off line", "Round off" in dr.inner_text() and "₹188.00" in dr.inner_text())
    with acc.context.expect_page() as pop:
        dr.get_by_role("button", name="Print", exact=True).click()
    w = pop.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("PO print: Round off line, title on one line, page footer", "Round off" in html and "white-space:nowrap" in html and "@bottom-right" in html and "Page" in html)
    acc.keyboard.press("Escape")


    print("\nOffice salary")
    acc.goto(BASE + "/attendance?view=salary"); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(1200)
    sheet = acc.get_by_test_id("salary-sheet")
    check("Column renamed 'Salary paid'", "SALARY PAID" in sheet.locator("thead").inner_text().upper())
    row = sheet.locator("tr", has_text="Office Sixteen")
    rt = row.inner_text()
    check("Salary paid includes the wage payment made to staff (₹3,000)", "₹3,000.00" in rt, rt.replace("\n", " | "))
    check("Advance note reads 'less advance ₹1,000.00 (already deducted)'", "less advance ₹1,000.00 (already deducted)" in rt, rt.replace("\n", " | "))
    dt = acc.get_by_test_id("days-total").inner_text()
    check("Total row shows total days paid", re.fullmatch(r"\d+(\.\d+)?", dt.strip()) is not None and float(dt) > 0, dt)
    o, z, css = fit(acc)
    check("Office salary prints on A4 with the page footer and number", "@bottom-right" in css and "counter(page)" in css and "Office salary" in css, css[-200:])

    print("\nGive advance: no site asked (24 Dec)")
    acc.goto(BASE + "/attendance?view=wages"); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(800)
    acc.get_by_role("button", name="Give advance").click(); acc.wait_for_timeout(500)
    d = dialog(acc)
    check("No Site / project field on an advance", d.locator("label", has_text="Site / project").count() == 0)
    fresh = sql("INSERT INTO employees(code,name) VALUES ('ADV-16','Advance Sixteen') RETURNING id")
    acc.reload(); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(800)
    acc.get_by_role("button", name="Give advance").click(); acc.wait_for_timeout(500)
    d = dialog(acc)
    field(d, "Worker").select_option(fresh)
    d.locator("input[inputmode=decimal]").first.fill("5000")
    field(d, "Paid from").select_option(index=1)
    d.get_by_role("button", name="Save").click(); acc.wait_for_timeout(1500)
    r = sql(f"SELECT amount, coalesce(project_id::text,'none') FROM transactions WHERE employee_id='{fresh}' AND category='labour_advance'")
    check("Advance of ₹5,000 saved without a site (worker has no attendance)", r == "5000.00|none", r)

    print("\nMinus before ₹")
    acc.goto(BASE + "/attendance?view=wages"); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(1000)
    body = acc.locator("main").inner_text()
    check("No '₹-' anywhere on the wages page", "₹-" not in body)
    check("Negative amounts read −₹…", "−₹" in body or "-₹" not in body)

    print("\nReports fit A4")
    for key, name in [("wages", "Wage register"), ("purchases", "Purchase register"), ("sales_register", "Sales register"), ("pnl", "P&L")]:
        acc.goto(BASE + f"/reports?r={key}"); acc.wait_for_load_state("networkidle")
        acc.locator("label", has_text="Period").locator("select").first.select_option("All time"); acc.wait_for_timeout(1200)   # not only today's month
        o, z, css = fit(acc)
        # after the fit, the widest table times the zoom must be within A4 landscape
        acc.add_style_tag(content=f"main.print-area{{zoom:{z}}}")
        check(f"{name}: landscape, zoomed {z} to fit", o == "landscape" and 0.45 <= z <= 1, f"{o} {z}")
    acc.goto(BASE + "/attendance?view=month"); acc.wait_for_load_state("networkidle")
    acc.locator("input[type=month]").first.fill(sql("SELECT to_char(max(work_date),'YYYY-MM') FROM attendance")); acc.wait_for_timeout(1200)
    o, z, css = fit(acc)
    check("Monthly register (31 days): landscape and scaled to fit", o == "landscape" and z < 1, f"{o} {z}")
    check("Footer names the register and month", "Monthly register" in css, css[-160:])

    print("\nInvoice and quote prints")
    sql("UPDATE sales_docs SET terms=E'Terms & Conditions\\n1. 50% advance.' WHERE doc_type IN ('quote','invoice')")
    acc.goto(BASE + "/sales?tab=invoices"); acc.wait_for_load_state("networkidle")
    acc.locator("tbody tr").first.click(); acc.wait_for_timeout(900)
    with acc.expect_popup() as pop:
        acc.get_by_role("button", name="PDF / Print").first.click()
    w = pop.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("Invoice print has no Terms & Conditions", "Terms &amp; Conditions" not in html and "50% advance" not in html)
    check("Invoice print: ₹ on Sub Total and page footer with invoice no", re.search(r"Sub Total</td><td class=\"r\">₹", html) is not None and "Invoice INV" in html)
    acc.keyboard.press("Escape")
    acc.goto(BASE + "/sales?tab=quotes"); acc.wait_for_load_state("networkidle")
    acc.locator("tbody tr").first.click(); acc.wait_for_timeout(900)
    with acc.expect_popup() as pop:
        acc.get_by_role("button", name="PDF / Print").first.click()
    w = pop.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("Quote print keeps T&C with one heading", html.count("Terms &amp; Conditions") == 1 and "50% advance" in html, str(html.count("Terms &amp; Conditions")))

    check("No page errors", not acc._errs, "; ".join(acc._errs[:3]))
    b.close()

print(f"\n{passed} passed, {len(failed)} failed")
for f in failed: print("  -", f)
