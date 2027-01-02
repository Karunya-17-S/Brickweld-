"""Fix round 21 (2 Jan 2027): Materials → GST bills tab (input / output views, tie-out with the GST summary, chips,
no-GST footer, filters, export / print), GST columns in bill lists, HSN on PO / bill lines, supplier bill no.
warnings (blank / used twice), GSTIN missing flag in Masters, purchase register labels.
Usage: python3 tests/e2e/fix21.py   (DB 'bw' seeded by tests/e2e/reset.sh + tests/db/sales.test.mjs)"""
import os, re, subprocess
from playwright.sync_api import sync_playwright
BASE = os.environ.get("BASE", "http://localhost:54321")
passed, failed = 0, []
def sql(q):
    r = subprocess.run(["psql", "-h", "/tmp", "-p", "54329", "-U", "postgres", "-d", "bw", "-qtAc", q], capture_output=True, text=True)
    if r.returncode: raise RuntimeError(r.stderr)
    return r.stdout.strip()
def check(name, cond, detail=""):
    global passed
    if cond: passed += 1; print("  ✓", name)
    else: failed.append(name + (f" — {detail}" if detail else "")); print("  ✗", name, detail)
def money(t): return float(t.strip().replace("₹", "").replace(",", "").replace("−", "-") or 0)
def login(b, email):
    page = b.new_context(viewport={"width": 1600, "height": 950}).new_page(); page._errs = []
    page.on("pageerror", lambda e: page._errs.append(str(e)))
    page.goto(BASE + "/login"); page.fill("input[type=email]", email); page.fill("input[type=password]", "Test@12345")
    page.get_by_role("button", name=re.compile("sign in", re.I)).click(); page.wait_for_url(re.compile(r"/(dashboard|attendance)"), timeout=15000)
    page.wait_for_load_state("networkidle"); return page
def field(scope, label): return scope.locator("label", has_text=label).locator("input, select, textarea").first

with sync_playwright() as p:
    b = p.chromium.launch(); acc = login(b, "acc@bw.test")
    def period_all(page):
        page.locator("label", has_text="Period").locator("select").first.select_option("All time"); page.wait_for_timeout(1200)

    print("\nMaterials → GST bills: input view")
    acc.goto(BASE + "/materials?tab=gst"); acc.wait_for_load_state("networkidle")
    check("Tab 'GST bills' is after 'Received by site'", re.search(r"Received by site\s*GST bills", acc.locator("[role=tablist], nav").first.inner_text() or "") is not None or acc.get_by_role("button", name="GST bills").count() + acc.get_by_text("GST bills", exact=True).count() > 0)
    period_all(acc)
    tie = acc.get_by_test_id("gst-tieout").inner_text()
    check("Tie-out: input here = GST summary (green)", "=" in tie and "≠" not in tie and "bg-emerald-50" in (acc.get_by_test_id("gst-tieout").get_attribute("class") or ""), tie)
    inp = money(re.search(r"here (−?₹[\d,.]+)", tie).group(1))
    db_in = float(sql("SELECT coalesce(sum(i.tax),0) FROM bills b JOIN bill_items i ON i.bill_id=b.id WHERE NOT b.is_void AND b.deleted_at IS NULL AND i.gst_percent<>0") or 0) + \
            float(sql("SELECT coalesce(sum(i.tax),0) FROM transactions t JOIN expense_items i ON i.transaction_id=t.id WHERE t.category='expense' AND NOT t.is_void AND t.deleted_at IS NULL AND i.gst_percent<>0") or 0)
    check(f"Input GST equals the database total ({db_in:,.2f})", abs(inp - db_in) < 0.005, f"{inp} vs {db_in}")
    tbl = acc.locator("main table").last
    heads = tbl.locator("thead").inner_text().upper()
    for h in ["BILL NO.", "SUPPLIER BILL NO.", "GSTIN", "SOURCE", "TAXABLE", "NON-GST", "CGST", "SGST", "TOTAL GST", "ROUND OFF", "BILL VALUE"]:
        check(f"Column {h}", h in heads)
    body = tbl.locator("tbody").inner_text()
    check("GST chips show rates (e.g. 18%) and no-GST rows stay listed", "%" in body and "No GST" in body)
    check("Footer counts no-GST bills", "carry no GST" in acc.get_by_test_id("gst-footer").inner_text(), acc.get_by_test_id("gst-footer").inner_text())
    acc.locator("label", has_text="GST rate").locator("select").select_option("none"); acc.wait_for_timeout(300)
    rows_no = tbl.locator("tbody tr").all_inner_texts()
    check("Filter 'No GST' shows only no-GST bills", len(rows_no) > 0 and all("No GST" in r for r in rows_no))
    acc.locator("label", has_text="GST rate").locator("select").select_option("all")
    acc.get_by_label("GSTIN missing only").check() if acc.get_by_label("GSTIN missing only").count() else acc.get_by_text("GSTIN missing only").click()
    acc.wait_for_timeout(300)
    check("'GSTIN missing only' keeps rows with no GSTIN", all("missing" in r for r in tbl.locator("tbody tr").all_inner_texts()))
    acc.get_by_text("GSTIN missing only").click(); acc.wait_for_timeout(300)
    with acc.context.expect_page() as pi: acc.get_by_role("button", name="Print / PDF").last.click()
    w = pi.value; w.wait_for_load_state(); html = w.content(); w.close()
    check("Print has the GST columns", "CGST" in html and "Total GST" in html and "GST bills" in html)
    check("Export button present", acc.get_by_role("button", name="Export").count() >= 1)
    tbl.locator("tbody tr").first.click(); acc.wait_for_timeout(1200)
    check("Row click opens the bill", acc.locator("div.fixed.inset-0.z-40").count() > 0)
    acc.keyboard.press("Escape"); acc.wait_for_timeout(400)

    print("\nGST bills: sales view and the GST summary")
    acc.get_by_role("tab", name=re.compile("Sales invoices")).click(); acc.wait_for_timeout(800)
    tie = acc.get_by_test_id("gst-tieout").inner_text()
    check("Tie-out: output here = GST summary", "Output GST here" in tie and "=" in tie and "≠" not in tie, tie)
    heads = acc.locator("main table").last.locator("thead").inner_text().upper()
    check("Sales columns: B2B / B2C, Place of supply, Invoice total", "B2B" in heads and "PLACE OF SUPPLY" in heads and "INVOICE TOTAL" in heads, heads)
    strip = acc.get_by_test_id("gst-strip").inner_text()
    acc.goto(BASE + "/reports?r=gst"); acc.wait_for_load_state("networkidle")
    acc.locator("label", has_text="Period").locator("select").first.select_option("All time"); acc.wait_for_timeout(1500)
    rep = acc.locator("main").inner_text()
    out_strip = re.search(r"Output GST \(sales\)\s*(₹[\d,.]+)", strip).group(1); in_strip = re.search(r"Input GST \(bills & expenses\)\s*(₹[\d,.]+)", strip).group(1)
    m = re.search(r"Output GST on sales\s+(₹[\d,.]+)\s+(₹[\d,.]+)\s+(₹[\d,.]+)", rep)
    check("GST summary output = strip output", m is not None and abs(sum(money(x) for x in m.groups()) - money(out_strip)) < 0.005, f"{m.groups() if m else rep[-300:]} vs {out_strip}")

    print("\nSupplier bills list: GST columns")
    acc.goto(BASE + "/materials?tab=bills"); acc.wait_for_load_state("networkidle")
    acc.locator("select").filter(has_text="Unpaid").first.select_option("all"); acc.wait_for_timeout(1000)
    heads = acc.locator("main table").first.locator("thead").inner_text().upper()
    check("Bill list shows GSTIN, GST, CGST, SGST, Total GST, Bill value (incl. GST)", all(h in heads for h in ["GSTIN", "GST", "CGST", "SGST", "TOTAL GST", "BILL VALUE (INCL. GST)"]), heads)
    check("Bill list footer counts no-GST bills", acc.get_by_test_id("no-gst-summary").count() == 1)

    print("\nBill form: HSN, supplier bill no. warnings")
    sup = sql("SELECT id FROM parties WHERE name='CHECK Supplier'")
    ref = sql(f"SELECT vendor_ref FROM bills WHERE party_id='{sup}' AND coalesce(vendor_ref,'')<>'' AND NOT is_void LIMIT 1")
    acc.goto(BASE + "/accounts?tab=bills"); acc.wait_for_load_state("networkidle")
    acc.get_by_role("button", name=re.compile("Supplier bill")).first.click(); acc.wait_for_timeout(700)
    d = acc.get_by_role("dialog").last
    check("HSN column on bill lines", d.get_by_label("HSN").count() >= 1)
    check("Blank supplier invoice no. warns", d.get_by_test_id("vendor-ref-blank").count() == 1)
    field(d, "Supplier").select_option(sup); field(d, "Project / site").select_option(index=1)
    field(d, "Supplier invoice no.").fill(ref); acc.wait_for_timeout(1200)
    check(f"Repeated supplier invoice no. ({ref}) warns", d.get_by_test_id("vendor-ref-dup").count() == 1)
    field(d, "Supplier invoice no.").fill("NEW-778"); acc.wait_for_timeout(600)
    d.locator("tbody input").first.fill("Cement OPC"); d.get_by_label("HSN").first.fill("2523")
    d.locator("tbody input[type=number]").first.fill("10"); d.locator("tbody input[inputmode=decimal]").first.fill("350")
    d.locator("tbody select").nth(1).select_option("18")
    d.get_by_role("button", name="Save").click(); acc.wait_for_timeout(1500)
    r = sql("SELECT i.hsn||'|'||b.tax_amount FROM bills b JOIN bill_items i ON i.bill_id=b.id WHERE b.vendor_ref='NEW-778'")
    check("Saved with HSN 2523 and GST 630.00", r == "2523|630.00", r)

    print("\nPO form: HSN")
    acc.goto(BASE + "/materials?tab=po"); acc.wait_for_load_state("networkidle")
    acc.locator("main").get_by_role("button", name="Purchase order").first.click(); acc.wait_for_timeout(600)
    d = acc.get_by_role("dialog").last
    field(d, "Supplier").select_option(index=1); field(d, "Project / site").select_option(index=1); acc.wait_for_timeout(300)
    d.locator("tbody input").first.fill("Steel 12mm"); d.get_by_label("HSN").first.fill("7214")
    d.locator("tbody input[type=number]").first.fill("2"); d.locator("tbody input[inputmode=decimal]").first.fill("1000")
    d.get_by_role("button", name="Save").click(); acc.wait_for_timeout(1500)
    check("PO line keeps HSN 7214", sql("SELECT hsn FROM po_items WHERE material_name='Steel 12mm'") == "7214")

    print("\nMasters → Suppliers: GSTIN missing flag")
    acc.goto(BASE + "/masters?tab=suppliers"); acc.wait_for_load_state("networkidle"); acc.wait_for_timeout(800)
    if acc.get_by_text("GSTIN missing").count() == 0:
        acc.get_by_role("button", name="Suppliers").first.click() if acc.get_by_role("button", name="Suppliers").count() else acc.get_by_text("Suppliers", exact=True).first.click()
        acc.wait_for_timeout(800)
    n_missing = int(sql("SELECT count(*) FROM parties WHERE type='supplier' AND deleted_at IS NULL AND coalesce(trim(gstin),'')=''"))
    check(f"Suppliers without GSTIN flagged ({n_missing})", acc.get_by_text("GSTIN missing").count() == n_missing, str(acc.get_by_text("GSTIN missing").count()))

    print("\nPurchase register")
    acc.goto(BASE + "/reports?r=purchases"); acc.wait_for_load_state("networkidle")
    acc.locator("label", has_text="Period").locator("select").first.select_option("All time"); acc.wait_for_timeout(1500)
    heads = acc.locator("main table").first.locator("thead").inner_text().upper()
    check("Purchase register: Total GST and 'Bill value (incl. GST)'", "TOTAL GST" in heads and "BILL VALUE (INCL. GST)" in heads, heads)
    check("No page errors", not acc._errs, "; ".join(acc._errs[:3]))

    print("\nSupervisor")
    sup_u = login(b, "sup@bw.test"); sup_u.goto(BASE + "/materials"); sup_u.wait_for_load_state("networkidle")
    check("Supervisor has no GST bills tab", sup_u.get_by_text("GST bills", exact=True).count() == 0)
    b.close()
print(f"\n{passed} passed, {len(failed)} failed")
for f in failed: print("  -", f)
