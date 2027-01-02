// End-to-end business workflow + role security tests against a database built from
// supabase/migrations. Mirrors the 24 Nov CHECK accounting test and adds the rest.
// Usage: PGHOST=/tmp PGPORT=54329 PGDATABASE=bw node tests/db/workflow.test.mjs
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
    const r = await c.query(sql, params.map(p => Array.isArray(p) ? JSON.stringify(p) : p));
    await c.query("COMMIT");
    return { rows: r.rows, count: r.rowCount };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    return { error: e.message };
  } finally { c.release(); }
}
async function must(who, sql, params = []) {
  const r = await as(who, sql, params);
  if (r.error) throw new Error(`[${who}] ${sql.slice(0, 80)} → ${r.error}`);
  return r.rows;
}
const one = async (who, sql, params) => (await must(who, sql, params))[0];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log("  ✓", name); }
  else { fail++; failures.push(name + (detail ? " — " + detail : "")); console.log("  ✗", name, detail ? "— " + detail : ""); }
}
const num = (x) => Number(x ?? 0);
const J = (x) => JSON.stringify(x);

// ---------- users ----------
for (const [k, email, name] of [["md", "md@bw.test", "Managing Director"], ["acc", "acc@bw.test", "Ravi Accountant"],
  ["sup", "sup@bw.test", "Suresh Supervisor"], ["new", "new@bw.test", "New Signup"]]) {
  const [u] = await admin("INSERT INTO auth.users(email, raw_user_meta_data) VALUES ($1,$2) RETURNING id", [email, { full_name: name }]);
  U[k] = u.id;
}
await admin("INSERT INTO user_roles(user_id, role) VALUES ($1,'md')", [U.md]);

console.log("\n1. Users & roles");
check("New sign-up gets a profile but no role", (await admin("SELECT count(*)::int n FROM user_roles WHERE user_id=$1", [U.new]))[0].n === 0);
await must("md", "SELECT set_user_role($1,'accountant')", [U.acc]);
await must("md", "SELECT set_user_role($1,'supervisor')", [U.sup]);
check("Accountant cannot change roles", !!(await as("acc", "SELECT set_user_role($1,'md')", [U.new])).error);
check("Supervisor cannot change roles", !!(await as("sup", "SELECT set_user_role($1,'md')", [U.sup])).error);
check("MD cannot remove own MD role", !!(await as("md", "SELECT set_user_role($1,'accountant')", [U.md])).error);
check("No-role user sees no projects", (await must("new", "SELECT count(*)::int n FROM projects"))[0].n === 0);
check("No-role user cannot save attendance", !!(await as("new", "SELECT save_attendance('[]'::jsonb)")).error);

console.log("\n2. Masters (Accountant)");
const bank = await one("acc", "SELECT id FROM money_accounts WHERE type='bank' LIMIT 1");
const petty = await one("acc", "SELECT id FROM money_accounts WHERE type='petty_cash' LIMIT 1");
// Accounts count entries from their opening date; the scenario is dated Nov 2026, so open both on 01 Nov.
await must("md", "UPDATE money_accounts SET opening_date='2026-11-01' WHERE deleted_at IS NULL");
const client = await one("acc", "INSERT INTO parties(type,name,phone) VALUES ('client','CHECK Client','9000000001') RETURNING id");
const sup = await one("acc", "INSERT INTO parties(type,name) VALUES ('supplier','CHECK Supplier') RETURNING id");
const con = await one("acc", "INSERT INTO parties(type,name) VALUES ('contractor','CHECK Contractor') RETURNING id");
const proj = await one("acc", "INSERT INTO projects(code,name,client_id) VALUES ('CHECK-241126','CHECK Project',$1) RETURNING id", [client.id]);
await must("acc", "INSERT INTO project_financials(project_id, contract_value) VALUES ($1, 500000)", [proj.id]);
const team = await one("acc", "INSERT INTO teams(name) VALUES ('CHECK Team 24Nov2026') RETURNING id");
const W = [];
for (let i = 1; i <= 5; i++) {
  const e = await one("acc", "INSERT INTO employees(code,name,team_id) VALUES ($1,$2,$3) RETURNING id", [`CHECK-L0${i}`, `CHECK Labour0${i}`, team.id]);
  await must("acc", "INSERT INTO employee_rates(employee_id, rate, effective_from) VALUES ($1,$2,'2026-11-01')", [e.id, 500 + i * 100]);
  W.push(e.id);
}
check("5 workers with rates 600..1000 saved", W.length === 5);
check("Duplicate worker code blocked", !!(await as("acc", "INSERT INTO employees(code,name) VALUES ('check-l01','dup')")).error);
check("Supervisor cannot add a supplier", !!(await as("sup", "INSERT INTO parties(type,name) VALUES ('supplier','x')")).error);

console.log("\n3. MD investment ₹5L bank + ₹5L petty (PDF issue 2)");
await must("acc", "INSERT INTO transactions(account_id,direction,category,amount,txn_date,description) VALUES ($1,'in','md_investment',500000,'2026-11-24','MD capital'),($2,'in','md_investment',500000,'2026-11-24','MD capital')", [bank.id, petty.id]);
let bal = await must("acc", "SELECT type, balance FROM v_account_balances ORDER BY type");
check("Bank ₹5,00,000 and Petty ₹5,00,000", num(bal.find(b => b.type === "bank").balance) === 500000 && num(bal.find(b => b.type === "petty_cash").balance) === 500000, J(bal));
check("Investment with wrong direction blocked", !!(await as("acc", "INSERT INTO transactions(account_id,direction,category,amount) VALUES ($1,'out','md_investment',10)", [bank.id])).error);

console.log("\n4. Materials: indent → PO → GRN → bill → payment (PDF: ₹1,20,000 / paid ₹1,00,000 / pending ₹20,000)");
const ind = await one("sup", "SELECT save_material_request(NULL, $1, $2) id", [{ project_id: proj.id, required_by: "2026-11-28" }, [{ material_name: "Cement OPC 53", unit: "bag", qty: 100 }]]);
check("Supervisor raised indent", !!ind.id);
check("Supervisor cannot approve indent", !!(await as("sup", "SELECT set_request_status($1,'approved')", [ind.id])).error);
await must("acc", "SELECT set_request_status($1,'approved')", [ind.id]);
const po = await one("acc", "SELECT save_purchase_order(NULL,$1,$2) id", [{ project_id: proj.id, supplier_id: sup.id, request_id: ind.id, po_date: "2026-11-24" }, [{ material_name: "Cement OPC 53", unit: "bag", qty: 100, rate: 1200, gst_percent: 0 }]]);
const poRow = await one("acc", "SELECT po_no, total, status FROM purchase_orders WHERE id=$1", [po.id]);
check("PO total ₹1,20,000, status issued", num(poRow.total) === 120000 && poRow.status === "issued", J(poRow));
check("Indent marked ordered", (await one("acc", "SELECT status FROM material_requests WHERE id=$1", [ind.id])).status === "ordered");
check("Supervisor cannot read POs (money)", (await must("sup", "SELECT count(*)::int n FROM purchase_orders"))[0].n === 0);
const open = await must("sup", "SELECT * FROM get_open_pos()");
check("Supervisor sees open PO list (no money)", open.length === 1 && !("total" in open[0]));
const lines = await must("sup", "SELECT * FROM get_po_lines_for_receipt($1)", [po.id]);
// PDF issue 3: wrong project/supplier passed in → PO values must win
const otherProj = await one("acc", "INSERT INTO projects(code,name) VALUES ('SHED-DK','Shed - Denkanikottai') RETURNING id");
const otherSup = await one("acc", "INSERT INTO parties(type,name) VALUES ('supplier','Naresh') RETURNING id");
check("Over-receipt (150 of 100) blocked", !!(await as("sup", "SELECT create_goods_receipt($1,$2,$3,'2026-11-25','CH-1',NULL,NULL,$4)", [po.id, otherProj.id, otherSup.id, J([{ po_item_id: lines[0].po_item_id, qty: 150 }])])).error);
const grn1 = await one("sup", "SELECT create_goods_receipt($1,$2,$3,'2026-11-25','CH-1','KA01',NULL,$4) id", [po.id, otherProj.id, otherSup.id, J([{ po_item_id: lines[0].po_item_id, qty: 60 }])]);
const g1 = await one("acc", "SELECT project_id, supplier_id FROM goods_receipts WHERE id=$1", [grn1.id]);
check("GRN from PO uses PO's project & supplier (PDF issue 3)", g1.project_id === proj.id && g1.supplier_id === sup.id);
check("PO status partial after 60/100", (await one("acc", "SELECT status FROM purchase_orders WHERE id=$1", [po.id])).status === "partial");
const grn2 = await one("sup", "SELECT create_goods_receipt($1,NULL,NULL,'2026-11-26','CH-2',NULL,NULL,$2) id", [po.id, J([{ po_item_id: lines[0].po_item_id, qty: 40 }])]);
check("PO status received after 100/100", (await one("acc", "SELECT status FROM purchase_orders WHERE id=$1", [po.id])).status === "received");
let bills = await must("acc", "SELECT id, total, balance, status FROM v_bill_balances WHERE party_id=$1 ORDER BY bill_date", [sup.id]);
check("Two supplier bills auto-created = ₹72,000 + ₹48,000", bills.length === 2 && num(bills[0].total) === 72000 && num(bills[1].total) === 48000, J(bills));
check("Supervisor cannot see bills", (await must("sup", "SELECT count(*)::int n FROM bills"))[0].n === 0);
check("Supervisor can see GRNs (qty only)", (await must("sup", "SELECT count(*)::int n FROM goods_receipts"))[0].n === 2);
const pay1 = await one("acc", "SELECT record_payment($1) id", [{ category: "supplier_payment", account_id: bank.id, txn_date: "2026-11-26", amount: 100000, party_id: sup.id, mode: "neft", reference: "CHECK-SUPPAY", allocations: [{ bill_id: bills[0].id, amount: 72000 }, { bill_id: bills[1].id, amount: 28000 }] }]);
let pb = await one("acc", "SELECT payables, unused_credits, total_billed FROM v_party_balances WHERE id=$1", [sup.id]);
check("Supplier pending ₹20,000 (PDF)", num(pb.payables) === 20000 && num(pb.unused_credits) === 0, J(pb));
const txnProj = await one("acc", "SELECT project_id FROM transactions WHERE id=$1", [pay1.id]);
check("Payment tagged with the bill's project", txnProj.project_id === proj.id);
check("Over-applying to a bill is blocked", !!(await as("acc", "SELECT record_payment($1)", [{ category: "supplier_payment", account_id: bank.id, amount: 30000, party_id: sup.id, allocations: [{ bill_id: bills[1].id, amount: 30000 }] }])).error);
check("Applying to another party's bill is blocked", !!(await as("acc", "SELECT record_payment($1)", [{ category: "contractor_payment", account_id: bank.id, amount: 10, party_id: con.id, allocations: [{ bill_id: bills[1].id, amount: 10 }] }])).error);

console.log("\n5. Contractors: WO → bill → payment (PDF: ₹20,000 / paid ₹15,000 / pending ₹5,000)");
const jt = await one("acc", "SELECT id FROM job_types LIMIT 1");
const wo = await one("acc", "INSERT INTO work_orders(project_id,contractor_id,job_type_id,description,amount) VALUES ($1,$2,$3,'Centering work',20000) RETURNING id", [proj.id, con.id, jt.id]);
const cb = await one("acc", "SELECT save_bill(NULL,$1,$2) id", [{ bill_type: "contractor", work_order_id: wo.id, bill_date: "2026-11-26", due_date: "2026-12-05" }, [{ description: "Centering 200 sqft", unit: "sqft", qty: 200, rate: 100 }]]);
const cbRow = await one("acc", "SELECT total, party_id, project_id FROM bills WHERE id=$1", [cb.id]);
check("Contractor bill ₹20,000 linked to WO's contractor & project", num(cbRow.total) === 20000 && cbRow.party_id === con.id && cbRow.project_id === proj.id, J(cbRow));
check("Billing over 110% of WO blocked", !!(await as("acc", "SELECT save_bill(NULL,$1,$2)", [{ bill_type: "contractor", work_order_id: wo.id }, [{ description: "extra", qty: 1, rate: 5000 }]])).error);
check("Negative bill line blocked", !!(await as("acc", "SELECT save_bill(NULL,$1,$2)", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id }, [{ description: "x", qty: 1, rate: -5 }]])).error);
await must("acc", "SELECT record_payment($1)", [{ category: "contractor_payment", account_id: bank.id, txn_date: "2026-11-27", amount: 15000, party_id: con.id, allocations: [{ bill_id: cb.id, amount: 15000 }] }]);
let cbal = await one("acc", "SELECT payables FROM v_party_balances WHERE id=$1", [con.id]);
check("Contractor pending ₹5,000 (PDF)", num(cbal.payables) === 5000, J(cbal));
const adv = await one("acc", "SELECT record_payment($1) id", [{ category: "contractor_payment", account_id: petty.id, amount: 8000, party_id: con.id, description: "Advance" }]);
cbal = await one("acc", "SELECT payables, unused_credits FROM v_party_balances WHERE id=$1", [con.id]);
check("Advance without bill shows as unused credit ₹8,000", num(cbal.unused_credits) === 8000, J(cbal));
check("Applying ₹8,000 credit to ₹5,000 due is blocked", !!(await as("acc", "SELECT apply_credit($1,$2)", [adv.id, J([{ bill_id: cb.id, amount: 8000 }])])).error);
await must("acc", "SELECT apply_credit($1,$2)", [adv.id, J([{ bill_id: cb.id, amount: 5000 }])]);
cbal = await one("acc", "SELECT payables, unused_credits FROM v_party_balances WHERE id=$1", [con.id]);
check("After applying credit: pending 0, credit ₹3,000", num(cbal.payables) === 0 && num(cbal.unused_credits) === 3000, J(cbal));

console.log("\n6. Attendance linked to project (PDF issue 1) & wages");
const wk = "2026-11-22"; // Sunday
const rows = [];
for (const d of ["2026-11-23", "2026-11-24", "2026-11-25"]) for (const e of W) rows.push({ employee_id: e, project_id: proj.id, work_date: d, in_time: "9", out_time: "6" });
rows[0].in_time = "6"; // worker1 Mon 6→6 = 1.5
let res = await one("sup", "SELECT save_attendance($1) r", [J(rows)]);
check("Supervisor saved 15 attendance rows", res.r.inserted === 15, J(res.r));
check("6→6 = 1.5 days", num((await one("sup", "SELECT day_value FROM attendance WHERE employee_id=$1 AND work_date='2026-11-23'", [W[0]])).day_value) === 1.5);
check("9→6 = 1 day", num((await one("sup", "SELECT day_value FROM attendance WHERE employee_id=$1 AND work_date='2026-11-24'", [W[0]])).day_value) === 1);
check("6.30 parsed as 6:30 (8:00→4.30 = 0.5? no → 8.5h = 1)", num((await one("acc", "SELECT calc_day_value('8','4.30') v")).v) === 1);
check("6→2 = 1 day", num((await one("acc", "SELECT calc_day_value('6','2') v")).v) === 1);
res = await one("sup", "SELECT save_attendance($1) r", [J([{ employee_id: W[1], project_id: proj.id, work_date: "2026-11-24", day_value: 1 }])]);
check("Re-saving same worker/day updates, no duplicate", (await one("acc", "SELECT count(*)::int n FROM attendance WHERE employee_id=$1 AND work_date='2026-11-24'", [W[1]])).n === 1);
await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[4], project_id: proj.id, work_date: "2026-11-26", is_leave: true }])]);
res = await one("sup", "SELECT save_attendance($1, false) r", [J(W.map(e => ({ employee_id: e, project_id: proj.id, work_date: "2026-11-26", day_value: 1 })))]);
check("Mark-all without overwrite keeps the leave entry", res.r.skipped === 1 && res.r.inserted === 4, J(res.r));
check("Duplicate attendance blocked by DB", !!(await as("sup", "INSERT INTO attendance(employee_id,project_id,work_date,day_value) VALUES ($1,$2,'2026-11-26',1)", [W[0], proj.id])).error);
check("Supervisor cannot read wage rates", (await must("sup", "SELECT count(*)::int n FROM employee_rates"))[0].n === 0);
check("Supervisor gets no wage lines", (await must("sup", "SELECT count(*)::int n FROM v_wage_lines"))[0].n === 0);
check("Supervisor cannot open wage sheet", !!(await as("sup", "SELECT * FROM get_wage_sheet('2026-11-22')")).error);
let sheet = await must("acc", "SELECT * FROM get_wage_sheet($1,$2)", [wk, proj.id]);
const w1 = sheet.find(r => r.employee_id === W[0]);
// worker1: Mon 1.5 + Tue 1 + Wed 1 + Thu 1 = 4.5 days × 600 = 2700
check("Wage sheet: worker1 4.5 days × ₹600 = ₹2,700", num(w1.total_days) === 4.5 && num(w1.earned) === 2700, J({ d: w1.days, e: w1.earned }));
const w5 = sheet.find(r => r.employee_id === W[4]);
check("Worker on leave Thursday: 3 days × ₹1,000", num(w5.total_days) === 3 && num(w5.earned) === 3000, J(w5.days));
// rate change effective next week must not change this week
await must("acc", "INSERT INTO employee_rates(employee_id, rate, effective_from) VALUES ($1, 650, '2026-11-29')", [W[0]]);
sheet = await must("acc", "SELECT * FROM get_wage_sheet($1,$2)", [wk, proj.id]);
check("New rate from next week leaves this week at ₹2,700", num(sheet.find(r => r.employee_id === W[0]).earned) === 2700);
await must("acc", "INSERT INTO wage_adjustments(employee_id, project_id, adj_date, kind, label, amount) VALUES ($1,$2,'2026-11-25','allowance','Bus/Petrol',100)", [W[0], proj.id]);
await must("acc", "SELECT pay_wages($1,'2026-11-24',NULL,'cash',NULL,$2,$3,'labour_advance')", [petty.id, team.id, J([{ employee_id: W[0], amount: 500 }])]);
sheet = await must("acc", "SELECT * FROM get_wage_sheet($1,$2)", [wk, proj.id]);
let r1 = sheet.find(r => r.employee_id === W[0]);
check("Balance = 2700 + 100 bus − 500 advance = ₹2,300", num(r1.balance) === 2300, J(r1));
const teamPay = sheet.map(r => ({ employee_id: r.employee_id, amount: num(r.balance) }));
await must("acc", "SELECT pay_wages($1,'2026-11-29',$2,'cash','WK48',$3,$4)", [petty.id, wk, team.id, J(teamPay)]);
sheet = await must("acc", "SELECT * FROM get_wage_sheet($1,$2)", [wk, proj.id]);
check("After team payment every balance is 0", sheet.every(r => Math.abs(num(r.balance)) < 0.01), J(sheet.map(r => r.balance)));
const nextWeek = await must("acc", "SELECT * FROM get_wage_sheet('2026-11-29')");
check("Next week starts with previous balance 0", nextWeek.filter(r => W.includes(r.employee_id)).every(r => Math.abs(num(r.prev_balance)) < 0.01));
const totalLabour = teamPay.reduce((s, r) => s + r.amount, 0) + 500;
console.log("    (labour paid this week incl. advance: ₹" + totalLabour + ")");

console.log("\n7. Expenses, client receipt, transfer");
const fuel = await one("acc", "SELECT id FROM expense_categories WHERE name ILIKE 'Fuel%'");
const exp = await one("acc", "INSERT INTO transactions(account_id,direction,category,amount,project_id,expense_category_id,txn_date,description) VALUES ($1,'out','expense',2000,$2,$3,'2026-11-26','Diesel for mixer') RETURNING id", [petty.id, proj.id, fuel.id]);
check("Expense without category blocked", !!(await as("acc", "INSERT INTO transactions(account_id,direction,category,amount) VALUES ($1,'out','expense',50)", [petty.id])).error);
check("Supervisor cannot record expenses", !!(await as("sup", "INSERT INTO transactions(account_id,direction,category,amount,expense_category_id) VALUES ($1,'out','expense',50,$2)", [petty.id, fuel.id])).error);
await must("acc", "INSERT INTO transactions(account_id,direction,category,amount,project_id,party_id,txn_date,mode) VALUES ($1,'in','client_receipt',200000,$2,$3,'2026-11-27','neft')", [bank.id, proj.id, client.id]);
const before = await must("acc", "SELECT sum(balance) s FROM v_account_balances");
await must("acc", "SELECT transfer_funds($1,$2,10000,'2026-11-27','cash',NULL,NULL)", [bank.id, petty.id]);
const after = await must("acc", "SELECT sum(balance) s FROM v_account_balances");
check("Transfer keeps total cash unchanged", num(before[0].s) === num(after[0].s));

console.log("\n8. Balances reconcile");
bal = await must("acc", "SELECT type, opening_balance, total_in, total_out, balance FROM v_account_balances ORDER BY type");
const bankB = bal.find(b => b.type === "bank"), pettyB = bal.find(b => b.type === "petty_cash");
// bank: +500000 +200000 −100000 −15000 −10000 = 575000
check("Bank = ₹5,75,000", num(bankB.balance) === 575000, J(bankB));
// petty: +500000 +10000 −8000 −2000 −500 − wages
const wagesPaid = teamPay.reduce((s, r) => s + r.amount, 0);
check(`Petty = ₹${500000 + 10000 - 8000 - 2000 - 500 - wagesPaid}`, num(pettyB.balance) === 500000 + 10000 - 8000 - 2000 - 500 - wagesPaid, J(pettyB));
const ps = await one("acc", "SELECT * FROM v_project_summary WHERE id=$1", [proj.id]);
const expectLabour = sheet.reduce((s, r) => s + num(r.earned), 0) + 100;
check("Project cost = material ₹1,20,000 + contractor ₹20,000 + labour + ₹2,000 expense",
  num(ps.material_cost) === 120000 && num(ps.contractor_cost) === 20000 && Math.abs(num(ps.labour_cost) - expectLabour) < 0.01 && num(ps.other_expenses) === 2000,
  J({ m: ps.material_cost, c: ps.contractor_cost, l: ps.labour_cost, exp: expectLabour, e: ps.other_expenses }));
check("Project received ₹2,00,000, receivable ₹3,00,000", num(ps.received) === 200000 && num(ps.receivable) === 300000);
check("Supervisor cannot read project summary", (await must("sup", "SELECT count(*)::int n FROM v_project_summary"))[0].n === 0);
check("Supervisor cannot read contract value", (await must("sup", "SELECT count(*)::int n FROM project_financials"))[0].n === 0);
const cc = await one("acc", "INSERT INTO cash_counts(account_id, count_date, counted, book_balance) VALUES ($1, greatest(current_date, '2026-11-30'::date), 100, 0) RETURNING book_balance, difference", [petty.id]);
check("Cash count computes book balance & difference", num(cc.book_balance) === num(pettyB.balance) && num(cc.difference) === 100 - num(pettyB.balance));

console.log("\n9. Dashboards");
const dmd = (await one("md", "SELECT get_dashboard() d")).d;
check("MD dashboard has projects with profit", Array.isArray(dmd.projects) && dmd.projects.some(p => p.code === "CHECK-241126" && "profit" in p));
check("MD dashboard cash total = bank + petty", num(dmd.cash.total) === num(bankB.balance) + num(pettyB.balance));
check("MD dashboard payables supplier ₹20,000", num(dmd.payables.supplier) === 20000, J(dmd.payables));
const dacc = (await one("acc", "SELECT get_dashboard() d")).d;
check("Accountant dashboard has no project profit section", dacc.role === "accountant" && !("projects" in dacc) && Array.isArray(dacc.workers_due));
check("Supervisor cannot open finance dashboard", !!(await as("sup", "SELECT get_dashboard()")).error);
check("Supervisor site summary works", !!(await one("sup", "SELECT get_site_summary() s")).s);

console.log("\n10. Edit / delete / void → MD notifications & audit");
await admin("DELETE FROM notifications");
await must("acc", "UPDATE transactions SET amount = 2500 WHERE id=$1", [exp.id]);
let nt = await admin("SELECT title, body FROM notifications");
check("Accountant edit → 1 MD notification", nt.length === 1 && /edited/.test(nt[0].title), J(nt));
await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[2], project_id: proj.id, work_date: "2026-11-23", day_value: 0.5 }])]);
nt = await admin("SELECT title FROM notifications ORDER BY id");
check("Supervisor attendance edit → MD notified", nt.length === 2 && /attendance/.test(nt[1].title), J(nt));
check("MD reads notifications", (await must("md", "SELECT count(*)::int n FROM notifications"))[0].n === 2);
check("Accountant does not read MD notifications", (await must("acc", "SELECT count(*)::int n FROM notifications"))[0].n === 0);
check("Delete needs a reason", !!(await as("acc", "SELECT soft_delete('transactions',$1,'')", [exp.id])).error);
await must("acc", "SELECT soft_delete('transactions',$1,'Duplicate entry')", [exp.id]);
nt = await admin("SELECT title, body FROM notifications ORDER BY id");
check("Accountant delete → MD notified with reason", nt.length === 3 && /deleted/.test(nt[2].title) && /Duplicate/.test(nt[2].body), J(nt[2]));
check("Deleted entry hidden", (await must("acc", "SELECT count(*)::int n FROM transactions WHERE id=$1", [exp.id]))[0].n === 0);
check("Deleted entry listed for restore", (await must("acc", "SELECT * FROM list_deleted()")).some(d => d.id === exp.id));
await must("acc", "SELECT restore_record('transactions',$1)", [exp.id]);
check("Restored entry visible again", (await must("acc", "SELECT count(*)::int n FROM transactions WHERE id=$1", [exp.id]))[0].n === 1);
await admin("DELETE FROM notifications");
await must("acc", "SELECT void_record('transactions',$1,'Wrong bank')", [pay1.id]);
nt = await admin("SELECT title FROM notifications");
check("Void → exactly 1 MD notification", nt.length === 1 && /voided/.test(nt[0].title), J(nt));
pb = await one("acc", "SELECT payables FROM v_party_balances WHERE id=$1", [sup.id]);
check("Voided payment puts ₹1,20,000 back to pending", num(pb.payables) === 120000);
bal = await must("acc", "SELECT balance FROM v_account_balances WHERE type='bank'");
check("Voided payment returns ₹1,00,000 to bank", num(bal[0].balance) === 675000);
const audit = await must("acc", "SELECT action FROM audit_log WHERE record_id=$1 ORDER BY id", [pay1.id]);
check("Audit trail: create → void", J(audit.map(a => a.action)) === J(["create", "void"]), J(audit));
check("Bill with payments cannot be voided", !!(await as("acc", "SELECT void_record('bills',$1,'x')", [cb.id])).error);
check("PO with receipts cannot be deleted", !!(await as("acc", "SELECT soft_delete('purchase_orders',$1,'x')", [po.id])).error);
await must("acc", "SELECT soft_delete('goods_receipts',$1,'Wrong challan')", [grn2.id]);
check("Deleting unpaid GRN removes its bill & reopens PO", (await one("acc", "SELECT status FROM purchase_orders WHERE id=$1", [po.id])).status === "partial"
  && (await must("acc", "SELECT count(*)::int n FROM bills WHERE grn_id=$1", [grn2.id]))[0].n === 0);
check("Supervisor cannot delete payments", !!(await as("sup", "SELECT soft_delete('transactions',$1,'x')", [adv.id])).error);
check("Project with records cannot be deleted", !!(await as("acc", "SELECT soft_delete('projects',$1,'x')", [proj.id])).error);
check("Supervisor deletes own pending indent only", !!(await as("sup", "SELECT soft_delete('material_requests',$1,'x')", [ind.id])).error);

console.log("\n11. Direct purchase by supervisor waits for bill");
const dg = await one("sup", "SELECT create_goods_receipt(NULL,$1,$2,'2026-11-27','CH-9',NULL,NULL,$3) id", [proj.id, sup.id, J([{ material_name: "M-Sand", unit: "unit", qty: 2 }])]);
check("No bill yet for supervisor direct receipt", (await must("acc", "SELECT count(*)::int n FROM bills WHERE grn_id=$1", [dg.id]))[0].n === 0);
const gi = await must("acc", "SELECT id FROM grn_items WHERE grn_id=$1", [dg.id]);
await must("acc", "SELECT bill_goods_receipt($1,'2026-11-27',NULL,'INV-55',$2)", [dg.id, J([{ grn_item_id: gi[0].id, rate: 4500, gst_percent: 5 }])]);
check("Accountant bills it: 2 × 4500 + 5% = ₹9,450", num((await one("acc", "SELECT total FROM bills WHERE grn_id=$1", [dg.id])).total) === 9450);
check("Cannot bill the same receipt twice", !!(await as("acc", "SELECT bill_goods_receipt($1,NULL,NULL,NULL,'[]')", [dg.id])).error);

console.log("\n12. Search");
check("Search finds project by code", (await must("sup", "SELECT * FROM search_all('check-24')")).some(r => r.kind === "project"));
check("Supervisor search does not return bills", !(await must("sup", "SELECT * FROM search_all('BILL')")).some(r => r.kind === "bill"));

console.log("\n13. Two sites in one day, and team wage batches (03 Dec feedback)");
{
  const d = "2026-12-14";
  const day = async (e) => must("acc", "SELECT p.code, a.day_value, a.is_leave FROM attendance a JOIN projects p ON p.id=a.project_id WHERE a.employee_id=$1 AND a.work_date=$2 AND a.deleted_at IS NULL ORDER BY p.code", [e, d]);
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[0], project_id: proj.id, work_date: d, day_value: 1 }])]);
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[0], project_id: otherProj.id, work_date: d, day_value: 0.5 }])]);
  let rows = await day(W[0]);
  check("Worker can be 1 day at Site A + 0.5 at Site B", rows.length === 2 && rows.map(r => num(r.day_value)).sort().join() === "0.5,1", J(rows));
  const wl = await must("acc", "SELECT p.code, l.wage FROM v_wage_lines l JOIN projects p ON p.id=l.project_id WHERE l.employee_id=$1 AND l.work_date=$2 ORDER BY p.code", [W[0], d]);
  const wA = num(wl.find(r => r.code === "CHECK-241126")?.wage), wB = num(wl.find(r => r.code === "SHED-DK")?.wage);
  check("Wage cost split by site: Site B gets half of Site A (1 day vs 0.5)", wl.length === 2 && wA > 0 && Math.abs(wB * 2 - wA) < 0.01, J(wl));
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[0], project_id: otherProj.id, work_date: d, day_value: 1 }])]);
  rows = await day(W[0]);
  check("Re-marking Site B updates its entry (not a third one)", rows.length === 2 && num(rows.find(r => r.code === "SHED-DK").day_value) === 1);
  check("Total over 2 days in one day is blocked", !!(await as("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[0], project_id: otherProj.id, work_date: d, day_value: 1.5 }])])).error);
  check("Leave while present at two sites is blocked", !!(await as("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[0], project_id: proj.id, work_date: d, is_leave: true }])])).error);
  const sk = await one("sup", "SELECT save_attendance($1, false) r", [J([{ employee_id: W[0], project_id: proj.id, work_date: d, day_value: 1 }])]);
  check("Mark-all (no overwrite) skips a worker already marked", sk.r.skipped === 1);
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[0], project_id: proj.id, work_date: d, day_value: 1, replace_day: true }])]);
  rows = await day(W[0]);
  check("Mark-all with overwrite leaves one entry for the day", rows.length === 1 && rows[0].code === "CHECK-241126");
  // leave elsewhere, then present at a site → replaces the leave
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[1], project_id: otherProj.id, work_date: d, is_leave: true }])]);
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[1], project_id: proj.id, work_date: d, day_value: 1 }])]);
  rows = await day(W[1]);
  check("Present mark replaces a leave entry for the day", rows.length === 1 && rows[0].code === "CHECK-241126" && num(rows[0].day_value) === 1 && !rows[0].is_leave, J(rows));
  const ws = await must("acc", "SELECT employee_id, days, day_projects FROM get_wage_sheet('2026-12-13', NULL, NULL) WHERE employee_id=$1", [W[0]]);
  check("Wage sheet shows the day once", ws.length === 1);
  const dash = (await one("md", "SELECT get_dashboard() d")).d;
  check("Dashboard counts workers, not entries", typeof dash.today_attendance.present === "number");

  // team payment = one batch
  const bid = (await one("acc", "SELECT pay_wages($1,$2,NULL,'cash',NULL,$3,$4) b", [petty.id, d, team.id, J([{ employee_id: W[2], amount: 100 }, { employee_id: W[3], amount: 200 }, { employee_id: W[4], amount: 300 }])])).b;
  const bt = await must("acc", "SELECT amount FROM transactions WHERE batch_id=$1 AND NOT is_void", [bid]);
  check("Team payment saved as one batch of 3 workers (₹600)", bt.length === 3 && bt.reduce((t, r) => t + num(r.amount), 0) === 600);
  const before = num((await one("acc", "SELECT balance FROM v_account_balances WHERE id=$1", [petty.id])).balance);
  check("Batch void needs a reason", !!(await as("acc", "SELECT batch_action($1,'void','')", [bid])).error);
  await must("acc", "SELECT batch_action($1,'void','Paid twice')", [bid]);
  const after = num((await one("acc", "SELECT balance FROM v_account_balances WHERE id=$1", [petty.id])).balance);
  check("Voiding the batch voids all 3 lines (petty +₹600)", Math.abs(after - before - 600) < 0.01 && (await must("acc", "SELECT 1 FROM transactions WHERE batch_id=$1 AND NOT is_void", [bid])).length === 0);
  await must("acc", "SELECT batch_action($1,'unvoid')", [bid]);
  check("Un-void brings the batch back", (await must("acc", "SELECT 1 FROM transactions WHERE batch_id=$1 AND NOT is_void", [bid])).length === 3);
  check("Supervisor cannot void a batch", !!(await as("sup", "SELECT batch_action($1,'void','x')", [bid])).error);
}

console.log("\n14. Expense with several items, GST detail, wage sheet by site (07 Dec feedback)");
{
  const cat = (await one("acc", "SELECT id FROM expense_categories WHERE deleted_at IS NULL ORDER BY name LIMIT 1")).id;
  const pettyBefore = num((await one("acc", "SELECT balance FROM v_account_balances WHERE id=$1", [petty.id])).balance);
  const items = [{ description: "Thinner", qty: 2, unit: "ltr", rate: 50 }, { description: "1in Wire", qty: 1, rate: 300 }, { description: "Paint brush", qty: 2, rate: 100, gst_percent: 18 }];
  const eid = (await one("acc", "SELECT save_expense(NULL, $1, $2) id", [J({ txn_date: "2026-12-07", account_id: petty.id, expense_category_id: cat, project_id: proj.id, mode: "cash", reference: "SHOP-77", vendor_name: "Sri Hardware", vendor_gstin: "33abcde1234f1z5" }), J(items)])).id;
  const t = await one("acc", "SELECT amount, description, reference FROM transactions WHERE id=$1", [eid]);
  check("One shop bill with 3 items = ONE expense entry", (await must("acc", "SELECT 1 FROM transactions WHERE reference='SHOP-77'")).length === 1);
  check("Bill total = items + GST (100 + 300 + 200 + 36 = ₹636)", num(t.amount) === 636, t.amount);
  check("Cash book description lists the items", /Thinner, 1in Wire, Paint brush/.test(t.description), t.description);
  check("Items saved with qty, rate, GST", (await must("acc", "SELECT * FROM expense_items WHERE transaction_id=$1", [eid])).length === 3);
  check("Shop GSTIN saved (upper-case)", (await one("acc", "SELECT vendor_gstin FROM expense_bills WHERE transaction_id=$1", [eid])).vendor_gstin === "33ABCDE1234F1Z5");
  const pettyAfter = num((await one("acc", "SELECT balance FROM v_account_balances WHERE id=$1", [petty.id])).balance);
  check("Petty cash goes down by the bill total", Math.abs(pettyBefore - pettyAfter - 636) < 0.01);
  await must("acc", "SELECT save_expense($1, $2, $3)", [eid, J({ txn_date: "2026-12-07", account_id: petty.id, expense_category_id: cat, project_id: proj.id, reference: "SHOP-77" }), J(items.slice(0, 2))]);
  check("Editing replaces the items and total (₹400)", num((await one("acc", "SELECT amount FROM transactions WHERE id=$1", [eid])).amount) === 400
    && (await must("acc", "SELECT 1 FROM expense_items WHERE transaction_id=$1", [eid])).length === 2);
  check("An expense needs at least one item", !!(await as("acc", "SELECT save_expense(NULL, $1, '[]')", [J({ account_id: petty.id, expense_category_id: cat })])).error);
  check("Supervisor cannot record expenses", !!(await as("sup", "SELECT save_expense(NULL, $1, $2)", [J({ account_id: petty.id, expense_category_id: cat }), J(items)])).error);
  check("Supervisor cannot read expense items", (await must("sup", "SELECT 1 FROM expense_items")).length === 0);

  // HSN: set on the material → PO line and bill line get it
  await must("md", "UPDATE materials SET hsn='2523' WHERE name='Cement OPC 53'");
  const po2 = await one("acc", "SELECT save_purchase_order(NULL, $1, $2) id", [J({ supplier_id: sup.id, project_id: proj.id, po_date: "2026-12-07" }), J([{ material_name: "Cement OPC 53", unit: "bag", qty: 10, rate: 380, gst_percent: 18 }])]);
  check("PO line takes the material's HSN", (await one("acc", "SELECT hsn FROM po_items WHERE po_id=$1", [po2.id])).hsn === "2523");
  const lines = await must("acc", "SELECT * FROM get_po_lines_for_receipt($1)", [po2.id]);
  const g2 = await one("sup", "SELECT create_goods_receipt($1, NULL, NULL, '2026-12-07', 'CH-9', NULL, NULL, $2) id", [po2.id, J(lines.map(l => ({ po_item_id: l.po_item_id, qty: 10 })))]);
  const b2 = await one("acc", "SELECT b.id, bi.hsn FROM bills b JOIN bill_items bi ON bi.bill_id=b.id JOIN goods_receipts g ON g.id=b.grn_id WHERE g.po_id=$1", [po2.id]);
  check("Bill line from the GRN carries the HSN", b2.hsn === "2523");
  await must("acc", "SELECT set_bill_vendor_ref($1, ' INV-2201 ')", [b2.id]);
  check("Supplier bill no. can be set on a GRN bill", (await one("acc", "SELECT vendor_ref FROM bills WHERE id=$1", [b2.id])).vendor_ref === "INV-2201");
  check("Supervisor cannot change the supplier bill no.", !!(await as("sup", "SELECT set_bill_vendor_ref($1, 'X')", [b2.id])).error);

  // wage sheet with a site filter = that site's share
  const d = "2026-12-21";
  await must("sup", "SELECT save_attendance($1)", [J([{ employee_id: W[2], project_id: proj.id, work_date: d, day_value: 1 }, { employee_id: W[2], project_id: otherProj.id, work_date: d, day_value: 0.5 }])]);
  const all = await one("acc", "SELECT total_days, earned, balance FROM get_wage_sheet('2026-12-20', NULL, NULL) WHERE employee_id=$1", [W[2]]);
  const siteB = await one("acc", "SELECT total_days, earned, balance FROM get_wage_sheet('2026-12-20', $2, NULL) WHERE employee_id=$1", [W[2], otherProj.id]);
  check("Wage sheet, all sites: 1.5 days", num(all.total_days) === 1.5);
  check("Wage sheet filtered to Site B: only its 0.5 day and a third of the earnings", num(siteB.total_days) === 0.5 && Math.abs(num(siteB.earned) * 3 - num(all.earned)) < 0.02, J(siteB));
  check("Balance stays the worker's full balance (paid as one person)", num(siteB.balance) === num(all.balance));
}

console.log("\n15. Indent status follows its purchase orders (07 Dec feedback)");
{
  const st = async (id) => (await one("acc", "SELECT status FROM material_requests WHERE id=$1", [id])).status;
  const ind = (await one("sup", "SELECT save_material_request(NULL, $1, $2) id", [J({ project_id: proj.id, req_date: "2026-12-07" }), J([{ material_name: "M-Sand", unit: "unit", qty: 4 }])])).id;
  check("New indent is pending", await st(ind) === "pending");
  await must("acc", "SELECT set_request_status($1, 'approved')", [ind]);
  const notesBefore = Number((await one("md", "SELECT count(*) c FROM notifications")).c);
  const po = (await one("acc", "SELECT save_purchase_order(NULL, $1, $2) id", [J({ supplier_id: sup.id, project_id: proj.id, request_id: ind, po_date: "2026-12-07" }), J([{ material_name: "M-Sand", unit: "unit", qty: 4, rate: 2000 }])])).id;
  check("PO made from the indent → Ordered", await st(ind) === "ordered");
  const line = (await must("acc", "SELECT * FROM get_po_lines_for_receipt($1)", [po]))[0];
  await must("sup", "SELECT create_goods_receipt($1, NULL, NULL, '2026-12-08', 'C1', NULL, NULL, $2)", [po, J([{ po_item_id: line.po_item_id, qty: 1 }])]);
  check("Part of the goods received → Partly received", await st(ind) === "partial");
  await must("sup", "SELECT create_goods_receipt($1, NULL, NULL, '2026-12-09', 'C2', NULL, NULL, $2)", [po, J([{ po_item_id: line.po_item_id, qty: 3 }])]);
  check("All goods received (and billed) → Received", await st(ind) === "received");
  check("Automatic status changes don't alert the MD", Number((await one("md", "SELECT count(*) c FROM notifications")).c) === notesBefore);
  await must("acc", "SELECT set_request_status($1, 'closed')", [ind]);
  check("Accountant can close an indent", await st(ind) === "closed");
  await must("acc", "SELECT set_request_status($1, 'reopen')", [ind]);
  check("Reopen works the status out again (Received)", await st(ind) === "received");
  check("Supervisor cannot close an indent", !!(await as("sup", "SELECT set_request_status($1, 'closed')", [ind])).error);
  // cancelled PO → back to approved
  const ind2 = (await one("sup", "SELECT save_material_request(NULL, $1, $2) id", [J({ project_id: proj.id, req_date: "2026-12-07" }), J([{ material_name: "P-Sand", unit: "unit", qty: 2 }])])).id;
  const po2 = (await one("acc", "SELECT save_purchase_order(NULL, $1, $2) id", [J({ supplier_id: sup.id, project_id: proj.id, request_id: ind2, po_date: "2026-12-07" }), J([{ material_name: "P-Sand", unit: "unit", qty: 2, rate: 1500 }])])).id;
  check("Second indent → Ordered", await st(ind2) === "ordered");
  await must("acc", "UPDATE purchase_orders SET status='cancelled' WHERE id=$1", [po2]);
  check("PO cancelled → indent back to Approved (ready to order again)", await st(ind2) === "approved");
}

console.log("\n16. 16 Dec: advances / wages carry a site, master deletes, machine history");
{
  // W[0] got an advance on 24 Nov with no project → filled from their latest attendance on or before that date
  const adv = await one("acc", "SELECT project_id FROM transactions WHERE employee_id=$1 AND category='labour_advance' ORDER BY created_at LIMIT 1", [W[0]]);
  const lastSite = await one("acc", "SELECT project_id FROM attendance WHERE employee_id=$1 AND work_date <= '2026-11-24' ORDER BY work_date DESC LIMIT 1", [W[0]]);
  check("Advance with no site takes the worker's latest attendance site", !!adv.project_id && (!lastSite || adv.project_id === lastSite.project_id), J({ adv, lastSite }));
  const fresh = (await one("acc", "INSERT INTO employees(code,name) VALUES ('NOATT-1','No Attendance Yet') RETURNING id")).id;
  const r = await as("acc", "SELECT pay_wages($1,'2026-12-10',NULL,'cash',NULL,NULL,$2,'labour_advance')", [petty.id, J([{ employee_id: fresh, amount: 100 }])]);
  check("24 Dec: advance to a worker with no attendance is saved with no site (site not asked)", !r.error && (await one("acc", "SELECT project_id FROM transactions WHERE employee_id=$1", [fresh])).project_id === null, r.error);

  for (const t of ["expense_categories", "job_types", "materials"]) {
    const id = (await one("acc", `INSERT INTO ${t}(name) VALUES ('ZZ del ${t}') RETURNING id`)).id;
    const d = await as("acc", "SELECT soft_delete($1,$2,'test')", [t, id]);
    check(`Delete works on ${t}`, !d.error, d.error);
  }

  const m = (await one("acc", "INSERT INTO machines(name,ownership,project_id) VALUES ('ZZ Mixer','owned',$1) RETURNING id", [proj.id])).id;
  check("New machine starts its history", Number((await one("acc", "SELECT count(*) c FROM machine_movements WHERE machine_id=$1", [m])).c) === 1);
  await admin("UPDATE machine_movements SET from_date='2026-12-01' WHERE machine_id=$1", [m]);
  await must("acc", "SELECT move_machine($1,$2,'2026-12-05','Lorry')", [m, otherProj.id]);
  const h = await must("acc", "SELECT project_id, from_date::text f, to_date::text t, note FROM machine_movements WHERE machine_id=$1 ORDER BY from_date", [m]);
  check("Move closes the old stay and opens the new one", h.length === 2 && h[0].t === "2026-12-05" && h[1].f === "2026-12-05" && h[1].project_id === otherProj.id && h[1].note === "Lorry", J(h));
  check("Machine now at the new site", (await one("acc", "SELECT project_id FROM machines WHERE id=$1", [m])).project_id === otherProj.id);
  check("Move dated before the current stay is refused", !!(await as("acc", "SELECT move_machine($1,$2,'2026-12-02',NULL)", [m, proj.id])).error);
  check("Supervisor cannot move machines", !!(await as("sup", "SELECT move_machine($1,$2,'2026-12-06',NULL)", [m, proj.id])).error);
  check("Nobody writes machine_movements directly", !!(await as("md", "INSERT INTO machine_movements(machine_id,project_id,from_date) VALUES ($1,$2,'2026-12-07')", [m, proj.id])).error);
  await must("acc", "UPDATE machines SET project_id=$2 WHERE id=$1", [m, proj.id]);
  check("Plain site change is recorded too", Number((await one("acc", "SELECT count(*) c FROM machine_movements WHERE machine_id=$1", [m])).c) === 3);
}

console.log("\n17. 21 Dec: advance recovery, worker opening balance, allowance category");
{
  const e = (await one("acc", "INSERT INTO employees(code,name) VALUES ('ADV-1','Advance Tester') RETURNING id")).id;
  await must("acc", "INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ($1,1000,'2026-01-01')", [e]);
  await admin("INSERT INTO attendance(employee_id,project_id,work_date,day_value) SELECT $1,$2,d,1 FROM generate_series('2026-12-01'::date,'2026-12-10'::date,'1 day') d", [e, proj.id]);
  const bal = async () => await one("acc", "SELECT balance::float b, advance_given::float g, advance_recovered::float r, advance_outstanding::float o, wages_due::float d FROM v_labour_balances WHERE employee_id=$1", [e]);
  await must("acc", "SELECT pay_wages($1,'2026-12-02',NULL,'cash',NULL,NULL,$2,'labour_advance')", [petty.id, J([{ employee_id: e, amount: 4000, project_id: proj.id }])]);
  let b = await bal();
  check("Advance: earned 10,000, advance 4,000 → net 6,000, outstanding 4,000, wages due 10,000", b.b === 6000 && b.g === 4000 && b.o === 4000 && b.d === 10000, J(b));
  check("Outstanding does NOT fall just because wages earned exceed the advance", b.r === 0);
  await must("acc", "SELECT pay_wages($1,'2026-12-11','2026-12-07','cash',NULL,NULL,$2)", [petty.id, J([{ employee_id: e, amount: 4500, recover: 1500, project_id: proj.id }])]);
  b = await bal();
  check("Pay ₹4,500 + recover ₹1,500 → outstanding 2,500, net 1,500, wages due 4,000", b.o === 2500 && b.r === 1500 && b.b === 1500 && b.d === 4000, J(b));
  const so = await must("acc", "SELECT project_id, amount::float a, payment_id FROM v_advance_setoffs WHERE employee_id=$1", [e]);
  check("Recovery row carries the advance's site and the payment", so.length === 1 && so[0].project_id === proj.id && !!so[0].payment_id, J(so));
  check("Recovering more than outstanding is refused", !!(await as("acc", "SELECT record_advance_setoff($1,9000,'2026-12-11',NULL)", [e])).error);
  check("Supervisor cannot record a recovery", !!(await as("sup", "SELECT record_advance_setoff($1,100,'2026-12-11',NULL)", [e])).error);
  check("Supervisor cannot read advances", (await as("sup", "SELECT count(*)::int n FROM v_advances")).rows?.[0]?.n === 0 || !!(await as("sup", "SELECT count(*)::int n FROM v_advances")).error);
  const adv = await one("acc", "SELECT id FROM transactions WHERE employee_id=$1 AND category='labour_advance'", [e]);
  check("An advance with recoveries cannot be voided", !!(await as("acc", "SELECT void_record('transactions',$1,'test')", [adv.id])).error);
  const pay = await one("acc", "SELECT id FROM transactions WHERE employee_id=$1 AND category='wage_payment'", [e]);
  await must("acc", "SELECT void_record('transactions',$1,'wrong amount')", [pay.id]);
  b = await bal();
  check("Voiding the wage payment takes its recovery back", b.o === 4000 && b.r === 0, J(b));
  await must("acc", "SELECT unvoid_record('transactions',$1)", [pay.id]);
  check("Un-voiding brings it back", (await bal()).o === 2500);
  await must("acc", "SELECT record_advance_setoff($1,500,'2026-12-12','settled in hand')", [e]);
  check("Recovery without cash", (await bal()).o === 2000 && (await bal()).b === 1500);
  const s2 = await one("acc", "SELECT id FROM advance_setoffs WHERE employee_id=$1 AND payment_id IS NULL AND deleted_at IS NULL", [e]);
  await must("acc", "SELECT remove_advance_setoff($1,'typo')", [s2.id]);
  check("A stand-alone recovery can be removed", (await bal()).o === 2500);

  // opening balance
  const o = (await one("acc", "INSERT INTO employees(code,name) VALUES ('OPN-1','Opening Tester') RETURNING id")).id;
  await must("acc", "INSERT INTO employee_openings(employee_id,opening_balance,opening_advance,opening_date) VALUES ($1,3000,1200,'2026-11-30')", [o]);
  check("Supervisor cannot see opening balances", ((await as("sup", "SELECT count(*)::int n FROM employee_openings")).rows?.[0]?.n ?? 0) === 0);
  check("Supervisor cannot set an opening balance", !!(await as("sup", "INSERT INTO employee_openings(employee_id,opening_balance,opening_date) VALUES ($1,1,'2026-12-01')", [W[0]])).error);
  const ob = await one("acc", "SELECT balance::float b, advance_outstanding::float o, wages_due::float d FROM v_labour_balances WHERE employee_id=$1", [o]);
  check("Opening ₹3,000 owed and ₹1,200 advance → net 1,800, advance outstanding 1,200", ob.b === 1800 && ob.o === 1200 && ob.d === 3000, J(ob));
  const ws = await one("acc", "SELECT prev_balance::float p, balance::float b FROM get_wage_sheet('2026-12-07') WHERE employee_id=$1", [o]);
  check("Wage sheet carries the opening balance in Previous balance", ws.p === 1800 && ws.b === 1800, J(ws));
  const ws0 = await as("acc", "SELECT prev_balance::float p FROM get_wage_sheet('2026-11-16') WHERE employee_id=$1", [o]);
  check("…but not in weeks before its date", (ws0.rows?.[0]?.p ?? 0) === 0, J(ws0));
  await must("acc", "SELECT record_advance_setoff($1,200,'2026-12-01',NULL)", [o]);
  check("Opening advance can be recovered", (await one("acc", "SELECT advance_outstanding::float o FROM v_labour_balances WHERE employee_id=$1", [o])).o === 1000);
  check("Opening advance cannot go below what is recovered", !!(await as("acc", "UPDATE employee_openings SET opening_advance=100 WHERE employee_id=$1", [o])).error);
  check("Opening date cannot move after a recovery from it", !!(await as("acc", "UPDATE employee_openings SET opening_date='2026-12-05' WHERE employee_id=$1", [o])).error);
  check("Opening amount without a date is refused", !!(await as("acc", "INSERT INTO employee_openings(employee_id,opening_balance) VALUES ($1,500)", [e])).error);

  // allowance category
  const a1 = await one("acc", "INSERT INTO wage_adjustments(employee_id,project_id,adj_date,kind,label,amount) VALUES ($1,$2,'2026-12-05','allowance','Transport Allowance',150) RETURNING expense_category_id", [e, proj.id]);
  const cat = await one("acc", "SELECT name FROM expense_categories WHERE id=$1", [a1.expense_category_id]);
  check("Transport allowance gets the Transport Allowance category", cat?.name === "Transport Allowance", J(cat));
  const d1 = await one("acc", "INSERT INTO wage_adjustments(employee_id,project_id,adj_date,kind,label,amount) VALUES ($1,$2,'2026-12-05','deduction','Fine',50) RETURNING expense_category_id", [e, proj.id]);
  check("Deduction has no category", d1.expense_category_id === null);
}

console.log("\n18. 22 Dec: office salary, days for pay, wage payment without site, same pay amount, round-off, CSV import, cost basis");
{
  // --- salaried staff: attendance pay carried into slips, then out of the wage run
  const st = (await one("acc", "INSERT INTO employees(code,name,staff_type,wage_type) VALUES ('ST-1','Office Staff','staff','daily') RETURNING id")).id;
  await must("acc", "INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ($1,1000,'2026-01-01')", [st]);
  await admin("INSERT INTO attendance(employee_id,project_id,work_date,day_value) SELECT $1,$2,d,1 FROM generate_series('2026-11-02'::date,'2026-11-06'::date,'1 day') d", [st, proj.id]);
  const before = await one("acc", "SELECT balance::float b FROM v_labour_balances WHERE employee_id=$1", [st]);
  // switch to monthly salary 30,000: the 5 days already earned (5,000) become a carried slip for Nov
  await must("acc", "UPDATE employees SET wage_type='monthly' WHERE id=$1", [st]);
  await must("acc", "INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ($1,30000,'2026-11-07')", [st]);
  const after = await one("acc", "SELECT balance::float b FROM v_labour_balances WHERE employee_id=$1", [st]);
  check("Unpaid pay carries into the salary ledger unchanged (5,000)", before.b === 5000 && after.b === 5000, J({ before, after }));
  const carried = await must("acc", "SELECT month::text m, net::float net, source FROM salary_slips WHERE employee_id=$1", [st]);
  check("…as a slip for Nov marked 'attendance'", carried.length === 1 && carried[0].m === "2026-11-01" && carried[0].net === 5000 && carried[0].source === "attendance", J(carried));
  // fix16: a carried FULL month (old ÷30 rule: 833.33 × 30 = 24,999.90) becomes exactly the salary; part months stay
  const fm = (await one("acc", "INSERT INTO employees(code,name,staff_type,wage_type) VALUES ('ST-9','Full Month','staff','monthly') RETURNING id")).id;
  await must("acc", "INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ($1,25000,'2026-01-01')", [fm]);
  await admin("INSERT INTO salary_slips(employee_id,month,monthly_salary,days_in_month,days_paid,source) VALUES ($1,'2026-09-01',24999.90,30,30,'attendance'),($1,'2026-10-01',22580.40,31,28,'attendance')", [fm]);
  await admin("SELECT fix_carried_full_months($1)", [fm]);
  const fx = await must("acc", "SELECT month::text m, net::float n FROM salary_slips WHERE employee_id=$1 ORDER BY month", [fm]);
  check("Carried full month 24,999.90 → 25,000; part month unchanged", J(fx) === J([{ m: "2026-09-01", n: 25000 }, { m: "2026-10-01", n: 22580.4 }]), J(fx));
  check("Salaried staff are out of the wage sheet", (await as("acc", "SELECT count(*)::int n FROM get_wage_sheet('2026-11-02') WHERE employee_id=$1", [st])).rows[0].n === 0);
  check("…and out of wage lines (no attendance pay any more)", Number((await one("acc", "SELECT count(*) n FROM v_wage_lines WHERE employee_id=$1", [st])).n) === 0);
  check("Pay wages refuses salaried staff", !!(await as("acc", "SELECT pay_wages($1,'2026-12-01',NULL,'cash',NULL,NULL,$2)", [petty.id, J([{ employee_id: st, amount: 100 }])])).error);
  // full-month slip: full salary, not salary ÷ 30 × days
  await must("acc", "SELECT save_salary_slip($1,'2026-11-01',30,1500,'2 days loss of pay',NULL)", [st]);
  const sl = await one("acc", "SELECT monthly_salary::float s, deductions::float d, net::float n, days_in_month dim, source FROM salary_slips WHERE employee_id=$1 AND month='2026-11-01' AND deleted_at IS NULL", [st]);
  check("Nov slip = full 30,000 − 1,500 deduction = 28,500 (30 days in Nov)", sl.s === 30000 && sl.n === 28500 && sl.dim === 30 && sl.source === "slip", J(sl));
  check("A deduction needs a reason", !!(await as("acc", "SELECT save_salary_slip($1,'2026-11-01',30,100,'',NULL)", [st])).error);
  check("No slip for a future month", !!(await as("acc", "SELECT save_salary_slip($1,(date_trunc('month',current_date)+interval '1 month')::date,30,0,NULL,NULL)", [st])).error);
  check("No slip for a daily worker", !!(await as("acc", "SELECT save_salary_slip($1,'2026-11-01',30,0,NULL,NULL)", [W[0]])).error);
  await must("acc", "SELECT pay_salary($1,'2026-12-01','2026-11-01','neft','SAL-NOV',$2)", [bank.id, J([{ employee_id: st, amount: 28500 }])]);
  const sp = await one("acc", "SELECT category::text c, project_id, description FROM transactions WHERE employee_id=$1 AND category::text='salary_payment'", [st]);
  check("Pay salary posts a Salary payment with no site", sp.c === "salary_payment" && sp.project_id === null && /Salary — Nov 2026/.test(sp.description), J(sp));
  check("Salary paid → balance 0", (await one("acc", "SELECT balance::float b FROM v_labour_balances WHERE employee_id=$1", [st])).b === 0);
  check("Salary cost goes to the head office in the project summary", Number((await one("acc", "SELECT labour_cost FROM v_project_summary WHERE kind='office' LIMIT 1")).labour_cost) >= 28500);
  check("Switching back to daily is refused once slips exist", !!(await as("acc", "UPDATE employees SET wage_type='daily' WHERE id=$1", [st])).error);

  // --- days for pay
  const dw = (await one("acc", "INSERT INTO employees(code,name) VALUES ('DW-1','Days Worker') RETURNING id")).id;
  await must("acc", "INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ($1,800,'2026-01-01')", [dw]);
  const wk = "2026-11-30";
  await admin("INSERT INTO attendance(employee_id,project_id,work_date,day_value) SELECT $1,$2,d,1 FROM generate_series('2026-12-01'::date,'2026-12-03'::date,'1 day') d", [dw, proj.id]);
  const ws0 = await one("acc", "SELECT total_days::float t, att_days::float a, adj_days::float j, earned::float e FROM get_wage_sheet($1::date) WHERE employee_id=$2", [wk, dw]);
  await must("acc", "SELECT set_wage_days($1,$2::date,$3,4,'Worked Thursday, not marked')", [dw, wk, proj.id]);
  const ws1 = await one("acc", "SELECT total_days::float t, att_days::float a, adj_days::float j, earned::float e, balance::float b FROM get_wage_sheet($1::date) WHERE employee_id=$2", [wk, dw]);
  check("Days for pay: attendance 3 → pay 4 days, wages 3,200", ws0.t === 3 && ws1.t === 4 && ws1.a === 3 && ws1.j === 1 && ws1.e === 3200 && ws1.b === 3200, J({ ws0, ws1 }));
  check("Attendance itself is unchanged", Number((await one("acc", "SELECT sum(day_value) s FROM attendance WHERE employee_id=$1 AND deleted_at IS NULL", [dw])).s) === 3);
  check("Site P&L labour follows the days for pay", Number((await one("acc", "SELECT sum(wage) s FROM v_wage_lines WHERE employee_id=$1 AND project_id=$2", [dw, proj.id])).s) === 3200);
  await must("acc", "SELECT set_wage_days($1,$2::date,$3,4,'same again')", [dw, wk, proj.id]);
  check("Setting the same days again adds nothing", Number((await one("acc", "SELECT count(*) n FROM wage_day_adjustments WHERE employee_id=$1 AND deleted_at IS NULL", [dw])).n) === 1);
  check("Days for pay needs a reason", !!(await as("acc", "SELECT set_wage_days($1,$2::date,$3,5,'')", [dw, wk, proj.id])).error);
  check("Supervisor cannot change days for pay", !!(await as("sup", "SELECT set_wage_days($1,$2::date,$3,5,'x')", [dw, wk, proj.id])).error);

  // --- wage payment without a site, with a deduction; both routes offer the same week amount
  const pos = await one("acc", "SELECT net::float n, wages_due::float d FROM labour_position(($1::date + 6)) WHERE employee_id=$2", [wk, dw]);
  check("Position at week end = the sheet's balance at end of week (3,200)", pos.n === ws1.b && pos.d === 3200, J(pos));
  await must("acc", "SELECT pay_wages($1,'2026-12-07',$2::date,'cash',NULL,NULL,$3)", [petty.id, wk, J([{ employee_id: dw, amount: 3000, deduction: 200, deduction_label: "Tools damage" }])]);
  const wp = await one("acc", "SELECT project_id FROM transactions WHERE employee_id=$1 AND category='wage_payment'", [dw]);
  check("Wage payment saved with no site", wp.project_id === null, J(wp));
  const ws2 = await one("acc", "SELECT deductions::float d, balance::float b FROM get_wage_sheet($1::date) WHERE employee_id=$2", [wk, dw]);
  check("Deduction 200 lands on the week; balance 3,200 − 200 − 3,000 = 0", ws2.d === 200 && ws2.b === 0, J(ws2));
  check("A deduction needs a reason", !!(await as("acc", "SELECT pay_wages($1,'2026-12-07',$2::date,'cash',NULL,NULL,$3)", [petty.id, wk, J([{ employee_id: dw, amount: 1, deduction: 5 }])])).error);
  // overpaid earlier shows up in the position
  await must("acc", "SELECT pay_wages($1,'2026-12-07',$2::date,'cash',NULL,NULL,$3)", [petty.id, wk, J([{ employee_id: dw, amount: 500 }])]);
  check("Paying more than earned shows as overpaid 500", (await one("acc", "SELECT overpaid::float o FROM labour_position(($1::date + 6)) WHERE employee_id=$2", [wk, dw])).o === 500);

  // --- purchase bill round-off
  const rb = await one("acc", "SELECT save_bill_gst(NULL,$1,$2) id", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-10", gst_type: "intra" },
    [{ description: "Sand", qty: 1, rate: 7517.60, gst_percent: 18 }]]);
  let b = await one("acc", "SELECT subtotal::float s, tax_amount::float t, round_off::float r, total::float tot FROM bills WHERE id=$1", [rb.id]);
  check("New bill: 7,517.60 + CGST 676.58 + SGST 676.58 = 8,870.76 → rounds to 8,871 (round off +0.24)", b.s === 7517.6 && b.t === 1353.16 && b.r === 0.24 && b.tot === 8871, J(b));
  await must("acc", "SELECT set_bill_round_off($1,-0.76,'Bank paid 8,870')", [rb.id]);
  b = await one("acc", "SELECT subtotal::float s, tax_amount::float t, round_off::float r, total::float tot FROM bills WHERE id=$1", [rb.id]);
  check("Round off set to −0.76 → payable 8,870.00; taxable and GST unchanged", b.s === 7517.6 && b.t === 1353.16 && b.r === -0.76 && b.tot === 8870, J(b));
  // 29 Dec: no ₹10 limit — any amount typed; only a total below zero is refused
  await must("acc", "SELECT set_bill_round_off($1,-70.76,'Discount agreed')", [rb.id]);
  check("Round off −70.76 (over ₹10) accepted → 8,800.00", Number((await one("acc", "SELECT total FROM bills WHERE id=$1", [rb.id])).total) === 8800);
  check("Round off that makes the total below zero is refused", !!(await as("acc", "SELECT set_bill_round_off($1,-9000,'x')", [rb.id])).error);
  await must("acc", "SELECT set_bill_round_off($1,-0.76,'Bank paid 8,870')", [rb.id]);
  check("Supervisor cannot change round off", !!(await as("sup", "SELECT set_bill_round_off($1,0,'x')", [rb.id])).error);
  // an older-style bill with 0.77 left open after payment
  const ob = await one("acc", "SELECT save_bill_gst(NULL,$1,$2) id", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-10", gst_type: "intra", round_off: "0" },
    [{ description: "Sand", qty: 1, rate: 7517.60, gst_percent: 18 }]]);
  check("Round off 0 by hand keeps 8,870.76", Number((await one("acc", "SELECT total FROM bills WHERE id=$1", [ob.id])).total) === 8870.76);
  check("Close with round-off needs a payment first", !!(await as("acc", "SELECT close_bill_round_off($1,'paise')", [ob.id])).error);
  await must("acc", "SELECT record_payment($1)", [{ category: "supplier_payment", account_id: bank.id, txn_date: "2026-12-11", amount: 8870, party_id: sup.id, allocations: [{ bill_id: ob.id, amount: 8870 }] }]);
  check("Paid 8,870 → 0.76 open, partial", (await one("acc", "SELECT balance::float b, status FROM v_bill_balances WHERE id=$1", [ob.id])).status === "partial");
  await must("acc", "SELECT close_bill_round_off($1,'Bank paid 8,870')", [ob.id]);
  const cl = await one("acc", "SELECT balance::float b, status, round_off::float r, tax_amount::float t FROM v_bill_balances WHERE id=$1", [ob.id]);
  check("Close with round-off: balance 0, Paid, round off −0.76, GST unchanged", cl.b === 0 && cl.status === "paid" && cl.r === -0.76 && cl.t === 1353.16, J(cl));
  check("Close with round-off is in the audit log", Number((await one("acc", "SELECT count(*) n FROM audit_log WHERE table_name='bills' AND record_id=$1 AND action='update'", [ob.id])).n) >= 1);
  // --- fix16: CGST = SGST per line; IGST on the whole; GST type change re-works the lines
  const ib = await one("acc", "SELECT save_bill_gst(NULL,$1,$2) id", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-10", gst_type: "inter", round_off: "0" },
    [{ description: "Sand", qty: 1, rate: 7517.60, gst_percent: 18 }]]);
  check("Other-state bill: IGST 18% on 7,517.60 = 1,353.17", Number((await one("acc", "SELECT tax_amount FROM bills WHERE id=$1", [ib.id])).tax_amount) === 1353.17);
  await must("acc", "SELECT set_bill_gst_type($1,'intra')", [ib.id]);
  check("Switched to within state → 676.58 × 2 = 1,353.16, total follows", J(await one("acc", "SELECT tax_amount::float t, total::float tot FROM bills WHERE id=$1", [ib.id])) === J({ t: 1353.16, tot: 8870.76 }));
  // --- 2 Jan 2027: GST bills — one source of truth; editing a bill's lines re-works GST; HSN and GRN links kept
  const gb = await one("acc", "SELECT save_bill_gst(NULL,$1,$2) id", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-30", gst_type: "intra", vendor_ref: "1173" },
    [{ description: "Priya Cement", unit: "bag", qty: 20, rate: 262.71, gst_percent: 18, hsn: "2523" }, { description: "Transport", unit: "trip", qty: 1, rate: 500, gst_percent: 0 }]]);
  const gv = await one("acc", "SELECT taxable::float t, non_gst::float ng, cgst::float c, sgst::float s, gst::float g, total::float tot FROM v_gst_docs WHERE id=$1", [gb.id]);
  check("Client's BILL-0024 pattern: taxable 5,254.20 + transport 500 at 0% → CGST 472.88 + SGST 472.88, total 6,700", J(gv) === J({ t: 5254.2, ng: 500, c: 472.88, s: 472.88, g: 945.76, tot: 6700 }), J(gv));
  check("HSN typed on the bill line is kept", (await one("acc", "SELECT hsn FROM bill_items WHERE bill_id=$1 AND description='Priya Cement'", [gb.id])).hsn === "2523");
  await must("acc", "SELECT save_bill_gst($1,$2,$3)", [gb.id, { bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-30", gst_type: "intra", vendor_ref: "1173", round_off: "" },
    [{ description: "Priya Cement", unit: "bag", qty: 25, rate: 262.71, gst_percent: 18, hsn: "2523" }, { description: "Transport", unit: "trip", qty: 1, rate: 500, gst_percent: 0 }]]);
  const gv2 = await one("acc", "SELECT taxable::float t, cgst::float c, sgst::float s, gst::float g FROM v_gst_docs WHERE id=$1", [gb.id]);
  check("Edit qty 20 → 25: GST re-worked from the lines (6,567.75 → 591.10 + 591.10), no old figure left", J(gv2) === J({ t: 6567.75, c: 591.1, s: 591.1, g: 1182.2 }), J(gv2));
  check("Bill header GST = its lines after the edit", Number((await one("acc", "SELECT tax_amount FROM bills WHERE id=$1", [gb.id])).tax_amount) === 1182.2);
  const dupb = await one("acc", "SELECT save_bill_gst(NULL,$1,$2) id", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-31", gst_type: "intra", vendor_ref: "1173" },
    [{ description: "Sand", qty: 1, rate: 100, gst_percent: 0 }]]);
  check("Same supplier bill no. twice is flagged on both bills", J((await must("acc", "SELECT dup_vendor_ref::int d FROM v_bills_gst WHERE id IN ($1,$2)", [gb.id, dupb.id])).map(r => r.d)) === "[1,1]");
  const sums = await one("acc", `SELECT (SELECT sum(tax) FROM v_gst_lines WHERE side='in')::float lines, (SELECT sum(gst) FROM v_gst_docs WHERE side='in')::float docs,
    (SELECT sum(gst) FROM v_bills_gst WHERE NOT is_void)::float bills, (SELECT sum(gst) FROM v_gst_docs WHERE side='in' AND source IN ('supplier','contractor'))::float bdocs`);
  check("Input GST: lines = documents (GST summary = GST bills tab)", sums.lines === sums.docs, J(sums));
  check("Bill list GST = GST bills tab", sums.bills === sums.bdocs, J(sums));
  const halves = await one("acc", "SELECT bool_and(cgst + sgst + igst = tax) ok FROM v_gst_lines");
  check("Every line: CGST + SGST + IGST = its GST", halves.ok === true);
  const grnBill = await one("acc", "SELECT b.id, i.grn_item_id, i.description, i.qty, i.rate, i.gst_percent FROM bills b JOIN bill_items i ON i.bill_id=b.id WHERE b.grn_id IS NOT NULL AND NOT b.is_void ORDER BY b.created_at LIMIT 1");
  const gbh = await one("acc", "SELECT * FROM bills WHERE id=$1", [grnBill.id]);
  await must("acc", "SELECT save_bill_gst($1,$2,$3)", [grnBill.id, { bill_type: "supplier", party_id: gbh.party_id, project_id: gbh.project_id, bill_date: gbh.bill_date, vendor_ref: gbh.vendor_ref },
    [{ description: grnBill.description, qty: Number(grnBill.qty), rate: Number(grnBill.rate), gst_percent: Number(grnBill.gst_percent), grn_item_id: grnBill.grn_item_id }]]);
  check("Editing a goods-receipt bill keeps the receipt link on its line", (await one("acc", "SELECT grn_item_id FROM bill_items WHERE bill_id=$1", [grnBill.id])).grn_item_id === grnBill.grn_item_id);
  check("Supervisor sees no GST figures", (await one("sup", "SELECT count(*)::int n FROM v_gst_lines")).n === 0);
  await must("acc", "SELECT void_record('bills',$1,'test cleanup')", [dupb.id]).catch(() => {});
  const po16 = await one("acc", "SELECT save_purchase_order_gst(NULL,$1,$2) id", [{ project_id: proj.id, supplier_id: sup.id, po_date: "2026-12-24", gst_type: "intra" },
    [{ material_name: "paint - 20 Ltr", unit: "nos", qty: 1, rate: 159, gst_percent: 18 }]]);
  check("PO 159 + CGST 14.31 + SGST 14.31 = 187.62 → rounds to 188 (round off +0.38)", J(await one("acc", "SELECT subtotal::float s, tax_amount::float t, round_off::float r, total::float tot FROM purchase_orders WHERE id=$1", [po16.id])) === J({ s: 159, t: 28.62, r: 0.38, tot: 188 }));
  await must("acc", "SELECT save_purchase_order_gst($1,$2,$3)", [po16.id, { project_id: proj.id, supplier_id: sup.id, po_date: "2026-12-24", gst_type: "intra", round_off: "0" },
    [{ material_name: "paint - 20 Ltr", unit: "nos", qty: 1, rate: 159, gst_percent: 18 }]]);
  check("PO round off typed 0 → 187.62", Number((await one("acc", "SELECT total FROM purchase_orders WHERE id=$1", [po16.id])).total) === 187.62);
  // client's PO: 10,096.00 with round off −96 → 10,000.00 (no ₹10 limit)
  const po96 = await one("acc", "SELECT save_purchase_order_gst(NULL,$1,$2) id", [{ project_id: proj.id, supplier_id: sup.id, po_date: "2026-12-29", gst_type: "intra", round_off: "-96" },
    [{ material_name: "tilesb/w (12:18)", unit: "nos", qty: 232, rate: 38, gst_percent: 0 }, { material_name: "Tiles b/F (1:1)", unit: "nos", qty: 32, rate: 40, gst_percent: 0 }]]);
  check("PO 10,096 with round off −96 → 10,000.00", J(await one("acc", "SELECT subtotal::float s, round_off::float r, total::float t FROM purchase_orders WHERE id=$1", [po96.id])) === J({ s: 10096, r: -96, t: 10000 }));
  check("PO round off below zero total refused", !!(await as("acc", "SELECT save_purchase_order_gst($1,$2,$3)", [po16.id, { project_id: proj.id, supplier_id: sup.id, gst_type: "intra", round_off: "-200" },
    [{ material_name: "paint - 20 Ltr", unit: "nos", qty: 1, rate: 159, gst_percent: 18 }]])).error);
  check("Old POs keep their totals (round-off off)", Number((await one("md", "SELECT count(*) n FROM purchase_orders WHERE id NOT IN ($1,$2) AND round_off<>0", [po16.id, po96.id])).n) === 0);
  const big = await one("acc", "SELECT save_bill_gst(NULL,$1,$2) id", [{ bill_type: "supplier", party_id: sup.id, project_id: proj.id, bill_date: "2026-12-10", gst_type: "intra" }, [{ description: "Bricks", qty: 1, rate: 1000 }]]);
  await must("acc", "SELECT record_payment($1)", [{ category: "supplier_payment", account_id: bank.id, txn_date: "2026-12-11", amount: 900, party_id: sup.id, allocations: [{ bill_id: big.id, amount: 900 }] }]);
  check("A balance over ₹10 cannot be closed with round-off", !!(await as("acc", "SELECT close_bill_round_off($1,'x')", [big.id])).error);

  // --- CSV import: all or nothing
  const imp = await as("acc", "SELECT import_attendance($1)", [J([
    { line: 2, worker_code: "DW-1", date: "2026-12-08", site: "CHECK-241126", day_value: "1" },
    { line: 3, worker_code: "dw-1", date: "2026-12-09", site: "CHECK-241126", day_value: "1.5" },
    { line: 4, worker_code: "NOPE", date: "2026-12-09", site: "CHECK-241126", day_value: "1" },
    { line: 5, worker_code: "DW-1", date: "09-12-2026", site: "CHECK-241126", day_value: "1" },
    { line: 6, worker_code: "DW-1", date: "2026-12-08", site: "CHECK-241126", day_value: "1" },
    { line: 7, worker_code: "DW-1", date: "2026-12-10", site: "Nowhere", day_value: "1" },
    { line: 8, worker_code: "DW-1", date: "2026-12-01", site: "CHECK-241126", day_value: "1" },
    { line: 9, worker_code: "DW-1", date: "2026-12-11", site: "CHECK-241126", day_value: "2" }])]);
  const msg = imp.error ?? "";
  check("Bad attendance file: refused with each bad line", /Nothing was imported/.test(msg) && /Line 4: worker code "NOPE"/.test(msg) && /Line 5: date/.test(msg) && /Line 6: .*twice/.test(msg)
    && /Line 7: site "Nowhere"/.test(msg) && /Line 8: .*already marked/.test(msg) && /Line 9: day value/.test(msg) && !/Line 2|Line 3:/.test(msg), msg);
  check("…and nothing was saved", Number((await one("acc", "SELECT count(*) n FROM attendance WHERE employee_id=$1 AND work_date >= '2026-12-08'", [dw])).n) === 0);
  const chk = await as("acc", "SELECT import_attendance($1, true)", [J([{ line: 2, worker_code: "DW-1", date: "2026-12-08", site: "CHECK-241126", day_value: "1" }, { line: 3, worker_code: "DW-1", date: "2026-12-09", site: "CHECK Project", status: "leave" }])]);
  check("Check-only run reports counts and saves nothing", /CHECK_OK:2:1:1/.test(chk.error ?? "") && Number((await one("acc", "SELECT count(*) n FROM attendance WHERE employee_id=$1 AND work_date >= '2026-12-08'", [dw])).n) === 0, chk.error);
  const ok = await one("acc", "SELECT import_attendance($1) r", [J([{ line: 2, worker_code: "DW-1", date: "2026-12-08", site: "CHECK-241126", day_value: "1" }, { line: 3, worker_code: "DW-1", date: "2026-12-09", site: "CHECK Project", status: "leave" }])]);
  check("Good attendance file imports (2 rows, 1 day)", ok.r.rows === 2 && Number(ok.r.days) === 1, J(ok));
  const leave = await one("acc", "SELECT is_leave, day_value::float v FROM attendance WHERE employee_id=$1 AND work_date='2026-12-09'", [dw]);
  check("Leave imported as leave", leave.is_leave === true && leave.v === 0);
  const cat = await one("acc", "SELECT name FROM expense_categories WHERE deleted_at IS NULL ORDER BY name LIMIT 1");
  const acct = await one("acc", "SELECT name FROM money_accounts WHERE id=$1", [petty.id]);
  const ex1 = await as("acc", "SELECT import_expenses($1)", [J([
    { line: 2, date: "2026-12-05", category: cat.name, project: "CHECK-241126", account: acct.name, mode: "cash", vendor: "Ravi Hardware", bill_no: "RH-1", gstin: "33ABCDE1234F1Z5", amount: "1000", gst_rate: "18", note: "Nails" },
    { line: 3, date: "2026-12-05", category: "No Such", project: "", account: acct.name, amount: "50" },
    { line: 4, date: "2026-12-05", category: cat.name, project: "", account: acct.name, vendor: "Ravi Hardware", bill_no: "rh-1", amount: "50" }])]);
  check("Bad expense file: refused with reasons, nothing saved", /Line 3: category "No Such"/.test(ex1.error ?? "") && /Line 4: .*twice/.test(ex1.error ?? "")
    && Number((await one("acc", "SELECT count(*) n FROM transactions WHERE reference='RH-1'")).n) === 0, ex1.error);
  const ex2 = await one("acc", "SELECT import_expenses($1) r", [J([
    { line: 2, date: "2026-12-05", category: cat.name, project: "CHECK-241126", account: acct.name, mode: "cash", vendor: "Ravi Hardware", bill_no: "RH-1", gstin: "33ABCDE1234F1Z5", amount: "1000", gst_rate: "18", note: "Nails" },
    { line: 3, date: "2026-12-06", category: cat.name, project: "", account: acct.name, amount: "250", note: "Tea" }])]);
  check("Good expense file imports (2 rows, ₹1,430)", ex2.r.rows === 2 && Number(ex2.r.total) === 1430, J(ex2));
  const t1 = await one("acc", "SELECT t.amount::float a, (SELECT sum(tax) FROM expense_items i WHERE i.transaction_id=t.id)::float g, eb.vendor_gstin FROM transactions t JOIN expense_bills eb ON eb.transaction_id=t.id WHERE t.reference='RH-1'");
  check("Imported expense keeps GST and GSTIN", t1.a === 1180 && t1.g === 180 && t1.vendor_gstin === "33ABCDE1234F1Z5", J(t1));
  check("Same bill again is refused as a duplicate", /already recorded/.test((await as("acc", "SELECT import_expenses($1)", [J([{ line: 2, date: "2026-12-05", category: cat.name, account: acct.name, vendor: "Ravi Hardware", bill_no: "RH-1", gstin: "33ABCDE1234F1Z5", amount: "1000", gst_rate: "18" }])])).error ?? ""));
  check("Supervisor cannot import expenses", !!(await as("sup", "SELECT import_expenses($1)", [J([{ line: 2, date: "2026-12-05", category: cat.name, account: acct.name, amount: "1" }])])).error);

  // --- project cost on the P&L basis (excl. GST); cash position keeps GST
  const ps = await one("acc", "SELECT total_cost::float c, total_cost_incl_gst::float ci, gst_on_costs::float g FROM v_project_summary WHERE id=$1", [proj.id]);
  check("Project cost excludes GST; incl-GST figure = cost + GST on costs", Math.abs(ps.ci - ps.c - ps.g) < 0.01 && ps.g > 0, J(ps));
}

console.log("\n19. 24 Dec: days paid drive loss of pay; salary paid counts for its month");
{
  const s2 = (await one("acc", "INSERT INTO employees(code,name,staff_type,wage_type) VALUES ('ST-2','Site Engineer','staff','monthly') RETURNING id")).id;
  await must("acc", "INSERT INTO employee_rates(employee_id,rate,effective_from) VALUES ($1,20000,'2026-01-01')", [s2]);
  await must("acc", "SELECT save_salary_slip($1,'2026-11-01',28,0,NULL,NULL)", [s2]);
  let sl = await one("acc", "SELECT days_paid::float d, lop_amount::float l, deductions::float x, net::float n FROM salary_slips WHERE employee_id=$1 AND month='2026-11-01' AND deleted_at IS NULL", [s2]);
  check("28 of 30 days: loss of pay 20,000 ÷ 30 × 2 = 1,333.33, net 18,666.67", sl.d === 28 && sl.l === 1333.33 && sl.n === 18666.67, J(sl));
  await must("acc", "SELECT save_salary_slip($1,'2026-11-01',30,500,'Canteen',NULL)", [s2]);
  sl = await one("acc", "SELECT lop_amount::float l, deductions::float x, net::float n FROM salary_slips WHERE employee_id=$1 AND month='2026-11-01' AND deleted_at IS NULL", [s2]);
  check("Full month: no loss of pay, exact salary − other deductions (19,500)", sl.l === 0 && sl.x === 500 && sl.n === 19500, J(sl));
  check("Half days allowed, quarter days refused", !(await as("acc", "SELECT save_salary_slip($1,'2026-11-01',29.5,0,NULL,NULL)", [s2])).error && !!(await as("acc", "SELECT save_salary_slip($1,'2026-11-01',29.25,0,NULL,NULL)", [s2])).error);
  check("Loss of pay + deductions over the salary is refused", !!(await as("acc", "SELECT save_salary_slip($1,'2026-11-01',0,1,'x',NULL)", [s2])).error);
  await must("acc", "SELECT save_salary_slip($1,'2026-11-01',30,0,NULL,NULL)", [s2]);
  await must("acc", "SELECT save_salary_slip($1,'2026-12-01',31,0,NULL,NULL)", [s2]);
  // November's salary paid on 3 Dec still settles November
  await must("acc", "SELECT pay_salary($1,'2026-12-03','2026-11-01','neft',NULL,$2)", [bank.id, J([{ employee_id: s2, amount: 20000 }])]);
  const ws = await one("acc", "SELECT week_start::text w FROM transactions WHERE employee_id=$1 AND category::text='salary_payment'", [s2]);
  check("Salary payment keeps the month it pays (Nov)", ws.w === "2026-11-01", J(ws));
  const nov = await one("acc", "SELECT net::float n FROM labour_position('2026-11-30') WHERE employee_id=$1", [s2]);
  const dec = await one("acc", "SELECT net::float n FROM labour_position('2026-12-31') WHERE employee_id=$1", [s2]);
  check("Owed up to end of Nov = 0 after paying Nov; up to end of Dec = Dec salary 20,000", nov.n === 0 && dec.n === 20000, J({ nov, dec }));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log("\nFailures:\n - " + failures.join("\n - ")); }
await pool.end();
process.exit(fail ? 1 : 0);
