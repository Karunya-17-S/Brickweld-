-- =====================================================================
-- Brickweld — RESET TO A FRESH START  (run once, before go-live)
--
-- DELETES every entry: projects, attendance, wages, bills, payments, POs,
-- GRNs, work orders, quotes, sales orders, invoices, payments received,
-- sales items, workers, teams, customers, suppliers, contractors,
-- machines, cash counts, audit log, alerts, and the document numbering.
-- Bank & petty cash go back to opening balance ₹0 (set yours in Settings).
-- Logins: keeps ONLY the emails you list below; every other login is removed.
--
-- KEEPS: the logins you list, company details & wage rules (Settings),
-- and the standard lists (expense categories, job types, materials,
-- Head Office). It also brings back any of those that were deleted.
--
-- Run it AFTER migration 0011 (it clears the sales tables too).
-- This cannot be undone. If you're unsure, take a backup first:
-- Supabase → Database → Backups (or Project Settings → Database).
-- =====================================================================

BEGIN;

-- ▼▼▼ 1. PUT YOUR REAL MD AND ACCOUNTANT EMAILS HERE (exactly as you log in) ▼▼▼
CREATE TEMP TABLE keep_logins (email text) ON COMMIT DROP;
INSERT INTO keep_logins (email) VALUES
  ('md@brickweld.com'),         -- MD
  ('ac@brickweld.com');         -- Accountant
-- ▲▲▲ add more lines like ('name@brickweld.com'), to keep other logins ▲▲▲

-- Safety: stop (and delete nothing) unless an MD login is in the list.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM auth.users u JOIN public.user_roles r ON r.user_id = u.id
    WHERE r.role = 'md' AND lower(u.email) IN (SELECT lower(email) FROM keep_logins)) THEN
    RAISE EXCEPTION 'None of the listed emails is an MD login. Nothing was deleted — fix the emails at the top and run again.';
  END IF;
END $$;

-- 2. Remove all entries and masters (document numbers restart at 0001).
TRUNCATE TABLE
  public.invoice_payments, public.sales_doc_items, public.sales_docs, public.sales_items,
  public.payment_allocations, public.bill_items, public.bills,
  public.grn_items, public.goods_receipts, public.po_items, public.purchase_orders,
  public.material_request_items, public.material_requests,
  public.work_orders, public.project_variations, public.project_financials,
  public.attendance, public.wage_adjustments, public.employee_rates, public.employee_private, public.employees, public.teams,
  public.expense_items, public.expense_bills, public.transactions, public.cash_counts, public.money_accounts,
  public.machines, public.parties, public.projects,
  public.materials, public.job_types, public.expense_categories,
  public.audit_log, public.notifications, public.doc_counters
RESTART IDENTITY CASCADE;

-- 3. Remove every login not in the list (their profile and role go with it).
DELETE FROM auth.users WHERE lower(email) NOT IN (SELECT lower(email) FROM keep_logins);

-- 4. Put back the standard starting lists (same as a new install) — quietly, not as user edits.
SELECT set_config('app.system', 'on', true);
INSERT INTO public.expense_categories (name) VALUES
  ('Fuel & Diesel'), ('Transport'), ('Food & Tea'), ('Site Rent'), ('Electricity & Water'), ('Repairs & Maintenance'),
  ('Tools & Consumables'), ('Machinery Hire'), ('Office Expenses'), ('Salaries (Office)'), ('Permits & Fees'), ('Miscellaneous'),
  ('Rent Expense'), ('Postal Charges'), ('Bad Debt'), ('Printing and Stationery Expense'),
  ('Salaries and Employee Wages Expense'), ('Food Expense'), ('Depreciation Expense'), ('Consultant Expense'),
  ('Repairs Expense'), ('Other Expenses'), ('Loading & Unloading Charges'),
  ('Uncategorized'), ('IT and Internet Expenses'), ('Automobile Expense'), ('Telephone Expense'),
  ('Credit Card Charges'), ('Bank Fees and Charges'), ('Advertising Expenses'), ('Purchase Discounts'),
  ('Raw Materials And Consumables'), ('Merchandise'), ('Transportation Expense'), ('Depreciation And Amortisation'),
  ('Contract Assets'), ('Petrol Expenses'), ('Commission'), ('Audit Fees'), ('Tax Paid Expense');

INSERT INTO public.job_types (name) VALUES
  ('Centering'), ('Bar Bending'), ('Masonry'), ('Plastering'), ('Electrical'), ('Plumbing'), ('Painting'),
  ('Tiling & Flooring'), ('Fabrication / Grill'), ('Carpentry'), ('Excavation'), ('Waterproofing');

INSERT INTO public.materials (name, unit, category) VALUES
  ('Cement OPC 53', 'bag', 'Cement'), ('Cement PPC', 'bag', 'Cement'), ('M-Sand', 'unit', 'Aggregates'),
  ('P-Sand', 'unit', 'Aggregates'), ('20mm Jelly', 'unit', 'Aggregates'), ('40mm Jelly', 'unit', 'Aggregates'),
  ('TMT Steel 8mm', 'kg', 'Steel'), ('TMT Steel 10mm', 'kg', 'Steel'), ('TMT Steel 12mm', 'kg', 'Steel'),
  ('TMT Steel 16mm', 'kg', 'Steel'), ('Binding Wire', 'kg', 'Steel'), ('Red Bricks', 'nos', 'Masonry'),
  ('Solid Blocks 6"', 'nos', 'Masonry'), ('Solid Blocks 4"', 'nos', 'Masonry'), ('Ready Mix Concrete M20', 'cum', 'Concrete');

INSERT INTO public.projects (code, name, kind, status) VALUES ('HO', 'Head Office', 'office', 'active');

INSERT INTO public.money_accounts (name, type, opening_balance) VALUES
  ('Main Bank Account', 'bank', 0), ('Petty Cash', 'petty_cash', 0);

-- invoice / quote / sales order numbers start again at 001
UPDATE public.company_settings SET inv_next = 1, qt_next = 1, so_next = 1 WHERE id = 1;

SELECT set_config('app.system', 'off', true);

COMMIT;

-- 5. Check: you should see only your MD and accountant, and empty lists.
SELECT u.email, r.role FROM auth.users u LEFT JOIN public.user_roles r ON r.user_id = u.id ORDER BY r.role;
