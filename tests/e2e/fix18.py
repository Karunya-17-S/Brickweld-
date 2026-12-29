"""Fix round 18 (28 Dec 2026): cash book reads like a statement (oldest first, opening / closing), the same balance rule
everywhere, supplier / contractor statements (drawer + report, A4 template), payments table export / print, invoice and
quote grid lines and centring.
Usage: python3 tests/e2e/fix18.py   (shim on :54321, DB 'bw' seeded by tests/e2e/reset.sh + tests/db/sales.test.mjs)
PDFs of every print are written to /tmp/prints18 for a visual check."""
import os, re, subprocess
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:54321")
OUT = "/tmp/prints18"; os.makedirs(OUT, exist_ok=True)
passed, failed = 0, []

def sql(q):
    r = subprocess.run(["psql", "-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", "bw", "-qtAc", q], capture_output=True, text=True)
    if r.returncode: raise RuntimeError(r.stderr)
    return r.stdout.strip()

def check(name, cond, detail=""):
    global passed
    if cond: passed += 1; print("  ✓", name)
    else: failed.append(name + (f" — {detail}" if detail else "")); print("  ✗", name, detail)

def money(t):
    t = t.strip().replace("₹", "").replace(",", "").replace("−", "-")
    return float(t) if t not in ("", "—") else None

def login(b, email):
    page = b.new_context(viewport={"width": 1500, "height": 950}).new_page()
    page._errs = []
    page.on("pageerror", lambda e: page._errs.append(str(e)))
    page.goto(BASE + "/login")
    page.fill("input[type=email]", email); page.fill("input[type=password]", "Test@12345")
    page.get_by_role("button", name=re.compile("sign in", re.I)).click()
    page.wait_for_url(re.compile(r"/(dashboard|attendance)"), timeout=15000)
    page.wait_for_load_state("networkidle")
    return page

def popup(page, click, name):
    with page.context.expect_page() as pi:
        click()
    w = pi.value; w.wait_for_load_state("load"); w.wait_for_timeout(400)
    html = w.content()
    w.emulate_media(media="print")
    w.pdf(path=f"{OUT}/{name}.pdf", prefer_css_page_size=True, print_background=True)
    w.close()
    pages = int(re.search(r"Pages:\s+(\d+)", subprocess.run(["pdfinfo", f"{OUT}/{name}.pdf"], capture_output=True, text=True).stdout).group(1))
    subprocess.run(["pdftoppm", "-r", "80", "-png", f"{OUT}/{name}.pdf", f"{OUT}/{name}"])
    return html, pages

petty = sql("SELECT id FROM money_accounts WHERE name='Petty Cash'")
# opening balance and an entry before the opening date (must not move the balance)
sql(f"UPDATE money_accounts SET opening_balance=10000, opening_date='2026-11-01' WHERE id='{petty}'")
sql(f"SELECT set_config('app.system','on',false); INSERT INTO transactions(txn_date,account_id,direction,category,amount,mode,description,project_id) VALUES ('2026-10-15','{petty}','in','other_income',777,'cash','before opening',NULL)")
official = float(sql(f"SELECT balance FROM v_account_balances WHERE id='{petty}'"))

with sync_playwright() as p:
    b = p.chromium.launch()
    acc = login(b, "acc@bw.test")

    print("\nCash book — one account reads like a bank statement")
    acc.goto(f"{BASE}/accounts?tab=transactions&account={petty}"); acc.wait_for_load_state("networkidle")
    acc.locator("input[type=date]").first.fill("2026-01-01"); acc.wait_for_timeout(300)
    acc.locator("input[type=date]").nth(1).fill("2026-12-31"); acc.wait_for_timeout(1500)
    lead = acc.get_by_test_id("lead-row").inner_text(); tail = acc.get_by_test_id("tail-row").inner_text()
    check("Opening balance line at the top", "Opening balance" in lead, lead)
    check("Closing balance line at the bottom", "Closing balance" in tail, tail)
    close = money(tail.split("\t")[-1])
    check(f"Closing balance = Bank & cash balance ({official:,.2f})", close is not None and abs(close - official) < 0.005, f"{close} vs {official}")
    body = acc.locator("tbody tr")
    dates, ok_math, prev = [], True, None
    opening = money(lead.split("\t")[-1])
    prev = opening
    for i in range(1, body.count()):
        cells = body.nth(i).locator("td").all_inner_texts()
        d = cells[0]; inn, out, bal = money(cells[-3] or "0") or 0, money(cells[-2] or "0") or 0, cells[-1]
        dates.append(d)
        if "opacity-50" in (body.nth(i).get_attribute("class") or ""): continue
        v = money(bal)
        if abs(prev + inn - out - v) > 0.005: ok_math = False; print("     row", i, cells)
        prev = v
    check("Every line: previous balance + in − out = balance (reading top to bottom)", ok_math)
    from datetime import datetime
    ds = [datetime.strptime(x, "%d %b %Y") for x in dates]
    check("Oldest first", ds == sorted(ds), str(dates[:4]))
    check("Entry before the opening date is not listed and a note says why", "before opening" not in acc.locator("tbody").inner_text() and acc.get_by_test_id("pre-opening-note").count() == 1)
    tin, tout = [money(x) for x in acc.locator("tfoot tr").first.locator("td").all_inner_texts()[-3:-1]]
    check("Opening + total in − total out = closing", abs(opening + tin - tout - close) < 0.005, f"{opening}+{tin}-{tout} vs {close}")
    html, pages = popup(acc, lambda: acc.get_by_role("button", name="Print / PDF").click(), "cashbook")
    check("Print: period, account, opening and closing lines", "1 Jan 2026 to 31 Dec 2026" in html.replace("01 Jan", "1 Jan") or "Jan 2026 to" in html, "")
    check("Print: Opening balance and boxed Closing balance rows", 'class="lead"' in html and 'class="tail"' in html and "Closing balance" in html)
    # whole-account view keeps newest first without a balance column
    acc.goto(f"{BASE}/accounts?tab=transactions"); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(800)
    check("All accounts: no balance column, no opening line", acc.get_by_test_id("lead-row").count() == 0 and "BALANCE" not in acc.locator("thead").inner_text().upper())

    print("\nAccount statement report = cash book")
    acc.goto(f"{BASE}/reports?r=account"); acc.wait_for_load_state("networkidle")
    acc.locator("label", has_text="Account").locator("select").first.select_option(petty) if acc.locator("label", has_text="Account").locator("select").count() else None
    acc.wait_for_timeout(300)
    for sel in acc.locator("select").all():
        if sel.locator(f"option[value='{petty}']").count(): sel.select_option(petty); break
    acc.wait_for_timeout(1200)
    txt = acc.locator("main").inner_text()
    m = re.search(r"Closing balance\s*\n?\s*(−?₹[\d,]+\.\d\d)", txt)
    check("Report closing balance (this month) is a figure", m is not None, txt[-200:])

    print("\nSupplier statement — drawer")
    sup = sql("SELECT id FROM parties WHERE name='CHECK Supplier'")
    payable = float(sql(f"SELECT payables - unused_credits FROM v_party_balances WHERE id='{sup}'"))
    acc.goto(f"{BASE}/materials?tab=balances"); acc.wait_for_load_state("networkidle")
    acc.get_by_text("CHECK Supplier").first.click(); acc.wait_for_timeout(1500)
    dr = acc.locator("div.fixed.inset-0.z-40").last
    st = dr.get_by_test_id("party-statement")
    st.scroll_into_view_if_needed()
    dr.locator("input[type=date]").first.fill("2026-01-01"); acc.wait_for_timeout(500)
    closeS = money(dr.get_by_test_id("party-statement-close").inner_text())
    label = dr.get_by_test_id("party-statement-label").inner_text()
    signed = closeS if "payable" in label.lower() else -closeS
    check(f"Statement closing = Payables − Unused credits ({payable:,.2f})", abs(signed - payable) < 0.005, f"{label} {closeS}")
    rows = st.locator("tbody tr"); okm = True; prev = money(rows.nth(0).locator("td").last.inner_text())
    for i in range(1, rows.count()):
        c = rows.nth(i).locator("td").all_inner_texts()
        bill, pay, bal = money(c[4] or "0") or 0, money(c[5] or "0") or 0, money(c[6])
        if abs(prev + bill - pay - bal) > 0.005: okm = False; print("     row", c)
        prev = bal
    check("Statement rows: balance + bill − payment = next balance", okm)
    html, pages = popup(acc, lambda: dr.get_by_role("button", name="Print / PDF").last.click(), "supplier_statement")
    check("Statement prints on one A4 page", pages == 1, str(pages))
    check("Statement print: letterhead, To (Supplier), Account Summary, Balance Payable/Advance Paid", "STATEMENT OF ACCOUNTS" in html and "To (Supplier)" in html and "Account Summary" in html and ("Balance Payable" in html or "Advance Paid" in html))
    # payments table: export + print
    pay_sec = dr.locator("section, div").filter(has=acc.get_by_text("Payments", exact=True)).last
    html, pages = popup(acc, lambda: dr.get_by_role("button", name="Print / PDF").nth(1).click(), "supplier_payments")
    check("Payments table has Print / PDF (title names the supplier)", "Payments — CHECK Supplier" in html, html[:200])
    check("Payments table has Export", dr.get_by_role("button", name="Export").count() >= 2)
    acc.keyboard.press("Escape")

    print("\nContractor statement — drawer and report")
    con = sql("SELECT id FROM parties WHERE name='CHECK Contractor'")
    cpay = float(sql(f"SELECT payables - unused_credits FROM v_party_balances WHERE id='{con}'"))
    acc.goto(f"{BASE}/contractors?tab=balances"); acc.wait_for_load_state("networkidle")
    acc.get_by_text("CHECK Contractor").first.click(); acc.wait_for_timeout(1500)
    dr = acc.locator("div.fixed.inset-0.z-40").last
    dr.locator("input[type=date]").first.fill("2026-01-01"); acc.wait_for_timeout(500)
    closeC = money(dr.get_by_test_id("party-statement-close").inner_text()); labc = dr.get_by_test_id("party-statement-label").inner_text()
    check(f"Contractor statement closing ties to balances ({cpay:,.2f})", abs((closeC if "payable" in labc.lower() else -closeC) - cpay) < 0.005, f"{labc} {closeC}")
    html, pages = popup(acc, lambda: dr.get_by_role("button", name="Print / PDF").last.click(), "contractor_statement")
    check("Contractor statement: one page, 'To (Contractor)'", pages == 1 and "To (Contractor)" in html, str(pages))
    acc.keyboard.press("Escape")
    acc.goto(f"{BASE}/reports?r=party"); acc.wait_for_load_state("networkidle")
    for sel in acc.locator("select").all():
        if sel.locator("option[value='contractor']").count() and sel.locator("option[value='supplier']").count(): sel.select_option("contractor"); break
    acc.wait_for_timeout(600)
    for sel in acc.locator("select").all():
        if sel.locator(f"option[value='{con}']").count(): sel.select_option(con); break
    acc.wait_for_timeout(1200)
    html, pages = popup(acc, lambda: acc.get_by_role("button", name="Print statement (A4)").click(), "report_party_statement")
    check("Report → Supplier / contractor statement prints the A4 statement", "STATEMENT OF ACCOUNTS" in html and "To (Contractor)" in html)

    print("\nInvoice and quote grid")
    acc.goto(f"{BASE}/sales?tab=invoices"); acc.wait_for_load_state("networkidle")
    acc.locator("tbody tr").first.click(); acc.wait_for_timeout(900)
    with acc.expect_popup() as pop: acc.get_by_role("button", name="PDF / Print").first.click()
    w = pop.value; w.wait_for_load_state(); w.wait_for_timeout(300)
    css = w.evaluate("""() => { const q = s => getComputedStyle(document.querySelector(s));
      const subs = [...document.querySelectorAll('.items thead tr:nth-child(2) th')]; const lastSub = subs[subs.length-1];
      const td = document.querySelector('.items tbody td'); const th = document.querySelector('.items thead th');
      return { subRight: lastSub ? getComputedStyle(lastSub).borderRightStyle + ' ' + getComputedStyle(lastSub).borderRightColor : 'none',
        rowLine: getComputedStyle(td).borderBottomColor, tdAlign: getComputedStyle(td).verticalAlign, thAlign: getComputedStyle(th).verticalAlign, thText: getComputedStyle(th).textAlign }; }""")
    w.emulate_media(media="print"); w.pdf(path=f"{OUT}/invoice.pdf", prefer_css_page_size=True, print_background=True); w.close()
    subprocess.run(["pdftoppm", "-r", "110", "-png", "-f", "1", "-l", "1", f"{OUT}/invoice.pdf", f"{OUT}/invoice"])
    check("Line between the last GST column and Amount is drawn", css["subRight"].startswith("solid rgb(0, 0, 0)"), css["subRight"])
    check("Item row lines are black (dark)", css["rowLine"] == "rgb(0, 0, 0)", css["rowLine"])
    check("Item cells and headings centred up-down; headings centred across", css["tdAlign"] == "middle" and css["thAlign"] == "middle" and css["thText"] == "center", str(css))
    acc.keyboard.press("Escape")
    acc.goto(f"{BASE}/sales?tab=quotes"); acc.wait_for_load_state("networkidle")
    acc.locator("tbody tr").first.click(); acc.wait_for_timeout(900)
    html, pages = popup(acc, lambda: acc.get_by_role("button", name="PDF / Print").first.click(), "quote")
    check("Quote prints", "QUOTE" in html.upper())

    print("\nPO round-off: any amount (client's PO 10,096 → −96 → 10,000)")
    acc.goto(BASE + "/materials?tab=po"); acc.wait_for_load_state("networkidle")
    acc.locator("main").get_by_role("button", name="Purchase order").first.click(); acc.wait_for_timeout(600)
    d = acc.get_by_role("dialog").last
    fld = lambda lbl: d.locator("label", has_text=lbl).locator("input, select, textarea").first
    fld("Supplier").select_option(index=1); fld("Project / site").select_option(index=1); acc.wait_for_timeout(300)
    d.locator("tbody input").first.fill("tilesb/w (12:18)"); d.locator("tbody input[type=number]").first.fill("232")
    d.locator("tbody input[inputmode=decimal]").first.fill("38")
    gst = d.locator("tbody select").nth(1)
    gst.select_option("0")
    d.get_by_label("Round off").uncheck() if d.get_by_role("checkbox").count() == 0 else d.get_by_role("checkbox").first.uncheck()
    d.get_by_label("Round off").last.fill("-16")
    acc.wait_for_timeout(300)
    check("Round off −16 accepted (no ₹10 message) → total ₹8,800.00", d.get_by_test_id("po-total").inner_text() == "₹8,800.00" and "At most ₹10" not in d.inner_text(), d.get_by_test_id("po-total").inner_text())
    d.get_by_role("button", name="Save").click(); acc.wait_for_timeout(1500)
    check("Saved with round off −16", sql("SELECT round_off||'|'||total FROM purchase_orders ORDER BY created_at DESC LIMIT 1") == "-16.00|8800.00")

    check("No page errors", not acc._errs, "; ".join(acc._errs[:3]))
    b.close()

print(f"\n{passed} passed, {len(failed)} failed")
for f in failed: print("  -", f)
