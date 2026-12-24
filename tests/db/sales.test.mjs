// Sales module tests (0011): customers, quotes → sales orders → invoices → payments received.
// Run on a freshly built database:  PGHOST=/tmp PGPORT=54329 PGDATABASE=bw node tests/db/sales.test.mjs
import pg from "pg";

const pool = new pg.Pool({
  host: process.env.PGHOST || "/tmp", port: +(process.env.PGPORT || 54329),
  user: process.env.PGUSER || "postgres", database: process.env.PGDATABASE || "bw",
});
const U = {};
let pass = 0, fail = 0;
const failures = [];
async function admin(sql, params = []) { return (await pool.query(sql, params)).rows; }
async function as(who, sql, params = []) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL ROLE authenticated");
    await c.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [U[who] ?? ""]);
    const r = await c.query(sql, params.map(p => (Array.isArray(p) || (p && typeof p === "object")) ? JSON.stringify(p) : p));
    await c.query("COMMIT");
    return { rows: r.rows };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    return { error: e.message.split("\n")[0] };
  } finally { c.release(); }
}
async function must(who, sql, params = []) {
  const r = await as(who, sql, params);
  if (r.error) throw new Error(`[${who}] ${sql.slice(0, 90)} → ${r.error}`);
  return r.rows;
}
const one = async (who, sql, params) => (await must(who, sql, params))[0];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log("  ✓", name); }
  else { fail++; failures.push(name + (detail ? " — " + detail : "")); console.log("  ✗", name, detail ? "— " + detail : ""); }
}
const num = (x) => Number(x ?? 0);
const J = (x) => JSON.stringify(x);
const err = async (who, sql, params, re) => { const r = await as(who, sql, params); return !!r.error && (!re || re.test(r.error)) ? true : (console.log("     got:", r.error ?? "no error"), false); };

for (const [k, email, name] of [["md", "smd@bw.test", "Sales MD"], ["acc", "sacc@bw.test", "Sales Accountant"], ["sup", "ssup@bw.test", "Sales Supervisor"]]) {
  const ex = await admin("SELECT id FROM auth.users WHERE email=$1", [email]);
  U[k] = ex[0]?.id ?? (await admin("INSERT INTO auth.users(email, raw_user_meta_data) VALUES ($1,$2) RETURNING id", [email, { full_name: name }]))[0].id;
}
await admin("INSERT INTO user_roles(user_id, role) VALUES ($1,'md'),($2,'accountant'),($3,'supervisor') ON CONFLICT (user_id) DO NOTHING", [U.md, U.acc, U.sup]);
await admin("UPDATE company_settings SET gstin='33AAOCB3181E1ZU', inv_prefix='INV-', inv_next=1, qt_next=1, so_next=1, doc_digits=3 WHERE id=1");
await admin("UPDATE money_accounts SET opening_date='2026-01-01'");

console.log("\n1. Customers & items");
const A = await one("acc", "INSERT INTO parties(type,name,gstin,place_of_supply,gst_treatment,payment_terms,address) VALUES ('client','M/S. EMBASSY PRISTINE','33ABCDE1234F1Z5','33','registered','net30','Hosur') RETURNING id");
const B = await one("acc", "INSERT INTO parties(type,name,gstin,place_of_supply,gst_treatment,address) VALUES ('client','M/S. Roots Foundations','06ABCDE1234F1Z5','06','registered','Gurugram, Haryana') RETURNING id");
const supplier = await one("acc", "INSERT INTO parties(type,name) VALUES ('supplier','Some Supplier') RETURNING id");
const P = await one("acc", "INSERT INTO projects(code,name,client_id) VALUES ('EP-01','Embassy Pristine Painting',$1) RETURNING id", [A.id]);
const P2 = await one("acc", "INSERT INTO projects(code,name,client_id) VALUES ('RF-DK','GGHSS Denkanikottai',$1) RETURNING id", [B.id]);
const bank = await one("acc", "SELECT id FROM money_accounts WHERE type='bank' LIMIT 1");
const item = await one("acc", "INSERT INTO sales_items(name,item_type,unit,rate,hsn,gst_percent) VALUES ('Inner Painting','service','sqft',27000,'995472',18) RETURNING id");
check("Accountant adds a customer with GST details and a sales item", !!A.id && !!item.id);
check("Bad place of supply rejected", await err("acc", "INSERT INTO parties(type,name,place_of_supply) VALUES ('client','x','Tamil Nadu')"));
check("Supervisor cannot see sales items", (await must("sup", "SELECT count(*)::int n FROM sales_items"))[0].n === 0);

console.log("\n2. Quote");
const lines = [
  { item_id: item.id, name: "Inner Painting", description: "Interior emulsion, two coats", hsn: "995472", unit: "sqft", qty: 10, rate: 27000, gst_percent: 18 },
  { name: "Outer Painting", hsn: "995472", qty: 1, rate: 135000, discount_percent: 10, gst_percent: 18 },
];
const q1 = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "quote", customer_id: A.id, project_id: P.id, doc_date: "2026-12-01", expiry_date: "2026-12-05" }, lines]);
let q = await one("acc", "SELECT * FROM v_sales_docs WHERE id=$1", [q1.id]);
check("Quote numbered QT-001, draft", q.doc_no === "QT-001" && q.status === "draft", q.doc_no + " " + q.status);
check("Line discount + GST: sub ₹3,91,500, GST ₹70,470, total ₹4,61,970", num(q.subtotal) === 391500 && num(q.tax_amount) === 70470 && num(q.total) === 461970, J([q.subtotal, q.tax_amount, q.total]));
check("Same state (33) → CGST+SGST", q.gst_type === "intra" && q.place_of_supply === "33");
check("Line text kept for the audit trail", /Inner Painting/.test(q.line_items) && /−10/.test(q.line_items));
await must("acc", "SELECT set_sales_status($1,'sent')", [q1.id]);
q = await one("acc", "SELECT display_status FROM v_sales_docs WHERE id=$1", [q1.id]);
check("Sent quote past its expiry shows Expired", q.display_status === "expired", q.display_status);
const qB = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "quote", customer_id: B.id, doc_date: "2026-12-02" }, [{ name: "Painting", qty: 1, rate: 100000, gst_percent: 18 }]]);
check("Haryana customer (06) → IGST", (await one("acc", "SELECT gst_type FROM sales_docs WHERE id=$1", [qB.id])).gst_type === "inter");
// fix16: CGST and SGST each rounded per line (equal halves); IGST on the whole line
const odd = [{ name: "Sand", qty: 1, rate: 7517.60, gst_percent: 18 }];
const qa = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "quote", customer_id: A.id, project_id: P.id, doc_date: "2026-12-02" }, odd]);
check("Within state: 676.58 + 676.58 = 1,353.16, total 8,870.76", J(await one("acc", "SELECT tax_amount::float t, total::float tot FROM sales_docs WHERE id=$1", [qa.id])) === J({ t: 1353.16, tot: 8870.76 }));
const qi = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "quote", customer_id: B.id, project_id: P.id, doc_date: "2026-12-02" }, odd]);
check("Other state: IGST 1,353.17, total 8,870.77", J(await one("acc", "SELECT tax_amount::float t, total::float tot FROM sales_docs WHERE id=$1", [qi.id])) === J({ t: 1353.17, tot: 8870.77 }));
await must("acc", "SELECT save_sales_doc($1,$2,$3)", [qi.id, { customer_id: B.id, project_id: P.id, place_of_supply: "33" }, odd]);
check("Place of supply changed to 33 → halves again (1,353.16)", J(await one("acc", "SELECT gst_type, tax_amount::float t, total::float tot FROM sales_docs WHERE id=$1", [qi.id])) === J({ gst_type: "intra", t: 1353.16, tot: 8870.76 }));
check("Duplicate quote number blocked", await err("acc", "SELECT save_sales_doc(NULL,$1,$2)", [{ doc_type: "quote", doc_no: "qt-001", customer_id: A.id }, lines], /already used/));
check("Supplier cannot be a customer", await err("acc", "SELECT save_sales_doc(NULL,$1,$2)", [{ doc_type: "quote", customer_id: supplier.id }, lines], /customer/));
check("Zero quantity rejected", await err("acc", "SELECT save_sales_doc(NULL,$1,$2)", [{ doc_type: "quote", customer_id: A.id }, [{ name: "x", qty: 0, rate: 1 }]]));
check("Supervisor cannot create a quote", await err("sup", "SELECT save_sales_doc(NULL,$1,$2)", [{ doc_type: "quote", customer_id: A.id }, lines]));
check("Supervisor sees no sales documents", (await must("sup", "SELECT count(*)::int n FROM v_sales_docs"))[0].n === 0);

console.log("\n3. Quote → Sales order → Invoices (partial)");
const qItems = await must("acc", "SELECT * FROM sales_doc_items WHERE doc_id=$1 ORDER BY sort_order", [q1.id]);
const so = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "sales_order", customer_id: A.id, project_id: P.id, quote_id: q1.id, doc_date: "2026-12-03", status: "confirmed" },
  qItems.map(i => ({ item_id: i.item_id, name: i.name, hsn: i.hsn, unit: i.unit, qty: num(i.qty), rate: num(i.rate), discount_percent: num(i.discount_percent), gst_percent: num(i.gst_percent) }))]);
check("SO-001 confirmed; quote → Accepted", (await one("acc", "SELECT doc_no, status FROM sales_docs WHERE id=$1", [so.id])).doc_no === "SO-001"
  && (await one("acc", "SELECT status FROM sales_docs WHERE id=$1", [q1.id])).status === "accepted");
const soItems = await must("acc", "SELECT * FROM sales_doc_items WHERE doc_id=$1 ORDER BY sort_order", [so.id]);
const inv1 = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "invoice", customer_id: A.id, project_id: P.id, sales_order_id: so.id, doc_date: "2026-12-04", due_date: "2026-12-06", status: "sent" },
  [{ name: soItems[0].name, qty: 4, rate: 27000, gst_percent: 18, source_item_id: soItems[0].id }]]);
let s = await one("acc", "SELECT status, invoiced_status FROM v_sales_docs WHERE id=$1", [so.id]);
check("SO partly invoiced, still open", s.status === "confirmed" && s.invoiced_status === "partially_invoiced", J(s));
check("Quote → Invoiced once an invoice exists", (await one("acc", "SELECT status FROM sales_docs WHERE id=$1", [q1.id])).status === "invoiced");
let i1 = await one("acc", "SELECT * FROM v_sales_docs WHERE id=$1", [inv1.id]);
check("INV-001 total ₹1,27,440 (4 × 27,000 + 18%)", i1.doc_no === "INV-001" && num(i1.total) === 127440, J([i1.doc_no, i1.total]));
check("Invoicing more than pending on the SO blocked (7 of 6)", await err("acc", "SELECT save_sales_doc(NULL,$1,$2)", [{ doc_type: "invoice", customer_id: A.id, sales_order_id: so.id },
  [{ name: soItems[0].name, qty: 7, rate: 27000, gst_percent: 18, source_item_id: soItems[0].id }]], /still to be invoiced/));
const inv2 = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "invoice", doc_no: "INV-100", customer_id: A.id, project_id: P.id, sales_order_id: so.id, doc_date: "2026-12-05", due_date: "2026-12-31" },
  [{ name: soItems[0].name, qty: 6, rate: 27000, gst_percent: 18, source_item_id: soItems[0].id }, { name: soItems[1].name, qty: 1, rate: 135000, discount_percent: 10, gst_percent: 18, source_item_id: soItems[1].id }]]);
s = await one("acc", "SELECT status, invoiced_status FROM v_sales_docs WHERE id=$1", [so.id]);
check("Fully invoiced SO → Closed", s.status === "closed" && s.invoiced_status === "invoiced", J(s));
check("Typed number INV-100 kept", (await one("acc", "SELECT doc_no FROM sales_docs WHERE id=$1", [inv2.id])).doc_no === "INV-100");
check("Reducing an invoiced SO line below invoiced qty blocked", await err("acc", "SELECT save_sales_doc($1,$2,$3)", [so.id, { customer_id: A.id },
  [{ id: soItems[0].id, name: soItems[0].name, qty: 5, rate: 27000, gst_percent: 18 }, { id: soItems[1].id, name: soItems[1].name, qty: 1, rate: 135000, gst_percent: 18 }]], /already invoiced/));
check("Draft invoice INV-100 not in receivables yet", num((await one("acc", "SELECT receivables FROM v_customer_balances WHERE id=$1", [A.id])).receivables) === 127440);
await must("acc", "SELECT set_sales_status($1,'sent')", [inv2.id]);
const inv2Total = num((await one("acc", "SELECT total FROM sales_docs WHERE id=$1", [inv2.id])).total);
check("Sent → receivable includes INV-100", num((await one("acc", "SELECT receivables FROM v_customer_balances WHERE id=$1", [A.id])).receivables) === 127440 + inv2Total);
const n1 = await one("acc", "SELECT peek_sales_no('invoice') n");
check("Next invoice number continues INV-002", n1.n === "INV-002", n1.n);

console.log("\n4. Payments received (with TDS) and credits");
const before = num((await one("acc", "SELECT balance FROM v_account_balances WHERE id=$1", [bank.id])).balance);
const pay = await one("acc", "SELECT save_customer_payment(NULL,$1) id", [{ customer_id: A.id, txn_date: "2026-12-06", amount: 100000, tds_amount: 2000, account_id: bank.id, mode: "neft", reference: "UTR1",
  allocations: [{ invoice_id: inv1.id, amount: 102000 }] }]);
i1 = await one("acc", "SELECT paid, balance_due, display_status FROM v_sales_docs WHERE id=$1", [inv1.id]);
check("₹1,00,000 + TDS ₹2,000 settles ₹1,02,000 of INV-001", num(i1.paid) === 102000 && num(i1.balance_due) === 25440 && i1.display_status === "overdue", J(i1));   // due 06 Dec, today later → Overdue wins over Partially paid (as Zoho)
check("Bank goes up by cash only (₹1,00,000)", num((await one("acc", "SELECT balance FROM v_account_balances WHERE id=$1", [bank.id])).balance) - before === 100000);
const t1 = await one("acc", "SELECT category, project_id, invoice_nos, unapplied FROM v_transactions WHERE id=$1", [pay.id]);
check("Cash book entry: client receipt, project tagged from invoice, shows INV-001", t1.category === "client_receipt" && t1.project_id === P.id && t1.invoice_nos === "INV-001" && num(t1.unapplied) === 0, J(t1));
check("Applying more than payment + TDS blocked", await err("acc", "SELECT save_customer_payment(NULL,$1)", [{ customer_id: A.id, amount: 1000, account_id: bank.id, allocations: [{ invoice_id: inv1.id, amount: 5000 }] }], /more than the payment/));
check("Paying more than an invoice's balance blocked", await err("acc", "SELECT save_customer_payment(NULL,$1)", [{ customer_id: A.id, amount: 30000, account_id: bank.id, allocations: [{ invoice_id: inv1.id, amount: 30000 }] }], /only/));
const invB = await one("acc", "SELECT save_sales_doc(NULL,$1,$2) id", [{ doc_type: "invoice", customer_id: B.id, project_id: P2.id, status: "sent", doc_date: "2026-12-02" }, [{ name: "Painting", qty: 1, rate: 100000, gst_percent: 18 }]]);
check("Paying another customer's invoice blocked", await err("acc", "SELECT save_customer_payment(NULL,$1)", [{ customer_id: A.id, amount: 100, account_id: bank.id, allocations: [{ invoice_id: invB.id, amount: 100 }] }], /different customer/));
const adv = await one("acc", "SELECT save_customer_payment(NULL,$1) id", [{ customer_id: A.id, txn_date: "2026-12-07", amount: 50000, account_id: bank.id, project_id: P.id, mode: "neft" }]);
let cb = await one("acc", "SELECT unused_credits FROM v_customer_balances WHERE id=$1", [A.id]);
check("Advance without invoice → unused credit ₹50,000", num(cb.unused_credits) === 50000, J(cb));
await must("acc", "SELECT apply_invoice_credit($1,$2)", [adv.id, [{ invoice_id: inv1.id, amount: 25440 }]]);
i1 = await one("acc", "SELECT display_status, balance_due FROM v_sales_docs WHERE id=$1", [inv1.id]);
cb = await one("acc", "SELECT unused_credits FROM v_customer_balances WHERE id=$1", [A.id]);
check("Credit applied → INV-001 Paid, credit left ₹24,560", i1.display_status === "paid" && num(cb.unused_credits) === 24560, J([i1, cb]));
const notesBefore = (await admin("SELECT count(*)::int n FROM notifications WHERE recipient_role='md'"))[0].n;
check("Applying a credit later is logged for the MD (accountant)", notesBefore > 0 && (await admin("SELECT count(*)::int n FROM notifications WHERE title LIKE '%changed payment%'"))[0].n >= 1);

console.log("\n5. Project, dashboard, rules");
const ps = await one("acc", "SELECT received, invoiced, invoice_balance FROM v_project_summary WHERE id=$1", [P.id]);
check("Project received = invoice payments + advance (₹1,52,000 incl. TDS)", num(ps.received) === 152000, J(ps));
check("Project invoiced and balance from invoices", num(ps.invoiced) === 127440 + inv2Total && num(ps.invoice_balance) === inv2Total, J(ps));
const dash = await one("md", "SELECT get_dashboard('2026-12-01','2026-12-31') d");
check("Dashboard receivables = all customer balances", num(dash.d.receivables.total) === inv2Total + 118000, J(dash.d.receivables));
check("Dashboard sales this month counts sent invoices", num(dash.d.sales.invoiced) === 127440 + inv2Total + 118000, J(dash.d.sales));
check("Global search finds INV-100", (await must("acc", "SELECT * FROM search_all('inv-100')")).some(r => r.kind === "invoice"));
check("Supervisor search does not show invoices or customers", !(await must("sup", "SELECT * FROM search_all('embassy')")).some(r => ["invoice", "client"].includes(r.kind)));
check("Void invoice with payments blocked", await err("acc", "SELECT void_record('sales_docs',$1,'x')", [inv1.id], /Payments are recorded/));
check("Delete invoice with payments blocked", await err("acc", "SELECT soft_delete('sales_docs',$1,'x')", [inv1.id], /payments are recorded/));
check("Customer change on a paid invoice blocked", await err("acc", "SELECT save_sales_doc($1,$2,$3)", [inv1.id, { customer_id: B.id }, [{ name: "x", qty: 4, rate: 27000, gst_percent: 18 }]], /customer cannot change/));
const i1items = await must("acc", "SELECT * FROM sales_doc_items WHERE doc_id=$1", [inv1.id]);
check("Invoice total below amount received blocked", await err("acc", "SELECT save_sales_doc($1,$2,$3)", [inv1.id, { customer_id: A.id }, [{ id: i1items[0].id, name: "x", qty: 1, rate: 27000, gst_percent: 18, source_item_id: soItems[0].id }]], /below/));
check("Invoice cannot go back to draft once paid", await err("acc", "SELECT set_sales_status($1,'draft')", [inv1.id]));
check("Void SO with invoices blocked", await err("acc", "SELECT void_record('sales_docs',$1,'x')", [so.id], /Void those invoices first/));
check("Delete quote that was converted blocked", await err("acc", "SELECT soft_delete('sales_docs',$1,'x')", [q1.id], /made from this quote/));
check("Delete customer with invoices blocked", await err("acc", "SELECT soft_delete('parties',$1,'x')", [A.id], /Cannot delete/));

console.log("\n6. Accountant edits → MD alerts; void / restore flows");
const nBefore = (await admin("SELECT count(*)::int n FROM notifications"))[0].n;
const i2items = await must("acc", "SELECT * FROM sales_doc_items WHERE doc_id=$1 ORDER BY sort_order", [inv2.id]);
await must("acc", "SELECT save_sales_doc($1,$2,$3)", [inv2.id, { customer_id: A.id, project_id: P.id, doc_date: "2026-12-05", due_date: "2026-12-31", customer_notes: "changed" },
  i2items.map(i => ({ id: i.id, name: i.name, qty: num(i.qty), rate: num(i.rate), discount_percent: num(i.discount_percent), gst_percent: num(i.gst_percent), source_item_id: i.source_item_id }))]);
const note = await admin("SELECT title, body FROM notifications ORDER BY id DESC LIMIT 1");
check("Accountant edit of INV-100 notifies MD", (await admin("SELECT count(*)::int n FROM notifications"))[0].n === nBefore + 1 && /Invoice INV-100/.test(note[0].title), J(note));
await must("acc", "SELECT save_sales_doc($1,$2,$3)", [inv2.id, { customer_id: A.id, project_id: P.id, doc_date: "2026-12-05", due_date: "2026-12-31", customer_notes: "changed" },
  i2items.map(i => ({ id: i.id, name: i.name + " (revised)", qty: num(i.qty), rate: num(i.rate), discount_percent: num(i.discount_percent), gst_percent: num(i.gst_percent), source_item_id: i.source_item_id }))]);
const note2 = await admin("SELECT body FROM notifications ORDER BY id DESC LIMIT 1");
check("Changing only a line's text is still caught (line items)", /line items/.test(note2[0].body), note2[0].body);
await must("acc", "SELECT void_record('sales_docs',$1,'Raised twice')", [inv2.id]);
s = await one("acc", "SELECT status, invoiced_status FROM v_sales_docs WHERE id=$1", [so.id]);
check("Voiding INV-100 reopens the SO", s.status === "confirmed" && s.invoiced_status === "partially_invoiced", J(s));
check("Void invoice drops out of receivables", num((await one("acc", "SELECT receivables FROM v_customer_balances WHERE id=$1", [A.id])).receivables) === 0);
await must("acc", "SELECT unvoid_record('sales_docs',$1)", [inv2.id]);
check("Un-void closes the SO again", (await one("acc", "SELECT status FROM sales_docs WHERE id=$1", [so.id])).status === "closed");
await must("acc", "SELECT void_record('transactions',$1,'Bounced cheque')", [pay.id]);
i1 = await one("acc", "SELECT balance_due, display_status FROM v_sales_docs WHERE id=$1", [inv1.id]);
check("Voiding the payment puts ₹1,02,000 back on INV-001", num(i1.balance_due) === 102000, J(i1));
const nb = await one("acc", "SELECT soft_delete('sales_docs',$1,'test') x", [invB.id]);
check("Unpaid invoice can be deleted, and restored", !!nb && !!(await must("acc", "SELECT restore_record('sales_docs',$1)", [invB.id])));
await must("acc", "SELECT soft_delete('sales_docs',$1,'test')", [invB.id]);
check("Deleted invoice in the recycle list", (await must("acc", "SELECT * FROM list_deleted() WHERE table_name='sales_docs'")).length === 1);
const pe = await one("acc", "SELECT save_customer_payment(NULL,$1) id", [{ customer_id: A.id, txn_date: "2026-12-08", amount: 10000, account_id: bank.id, allocations: [{ invoice_id: inv1.id, amount: 10000 }] }]);
const nb2 = (await admin("SELECT count(*)::int n FROM notifications"))[0].n;
await must("acc", "SELECT save_customer_payment($1,$2)", [pe.id, { customer_id: A.id, txn_date: "2026-12-08", amount: 10000, account_id: bank.id, allocations: [{ invoice_id: inv2.id, amount: 10000 }] }]);
const pn = await admin("SELECT title, body FROM notifications ORDER BY id DESC LIMIT 1");
check("Accountant moving a payment to another invoice notifies MD", (await admin("SELECT count(*)::int n FROM notifications"))[0].n > nb2 && /INV-100/.test(pn[0].body), J(pn));
check("Old receipt edit path still works (client receipt with project, no customer)", !(await as("acc", "INSERT INTO transactions(account_id,direction,category,amount,project_id) VALUES ($1,'in','client_receipt',500,$2)", [bank.id, P.id])).error);
check("Client receipt needs a customer or project", await err("acc", "INSERT INTO transactions(account_id,direction,category,amount) VALUES ($1,'in','client_receipt',500)", [bank.id]));
check("TDS only on payments received", await err("acc", "INSERT INTO transactions(account_id,direction,category,amount,tds_amount,expense_category_id) SELECT $1,'out','expense',10,5,id FROM expense_categories LIMIT 1", [bank.id]) === false
  ? num((await admin("SELECT tds_amount FROM transactions WHERE category='expense' ORDER BY created_at DESC LIMIT 1"))[0]?.tds_amount) === 0 : true);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log("\nFailures:\n - " + failures.join("\n - ")); }
await pool.end();
process.exit(fail ? 1 : 0);
