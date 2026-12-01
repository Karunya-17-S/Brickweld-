-- =====================================================================
-- 0007 — client feedback 01 Dec 2026
--  1. Allowances / deductions always carry the worker's site (P&L bug:
--     an untagged ₹100 bus allowance landed in Head-office overhead).
--  2. GST type per PO and bill: intra-state (CGST + SGST) or inter-state (IGST).
--  3. Expense categories from the client's chart of accounts.
-- Safe to run once on a live database; it changes no existing amounts.
-- =====================================================================

-- ---------- 1. allowance / deduction → worker's site ----------
-- Site = where the worker worked most days in that wage week; if no attendance
-- that week, the site of their latest attendance on or before the date.
CREATE OR REPLACE FUNCTION public.worker_site_for(p_employee uuid, p_date date)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH ws AS (
    SELECT (p_date - ((extract(dow FROM p_date)::int - coalesce((SELECT week_start FROM company_settings WHERE id = 1), 0) + 7) % 7))::date AS d
  )
  SELECT coalesce(
    (SELECT a.project_id FROM attendance a, ws
      WHERE a.employee_id = p_employee AND a.deleted_at IS NULL AND a.work_date BETWEEN ws.d AND ws.d + 6
      GROUP BY a.project_id ORDER BY sum(a.day_value) DESC, max(a.work_date) DESC LIMIT 1),
    (SELECT a.project_id FROM attendance a
      WHERE a.employee_id = p_employee AND a.deleted_at IS NULL AND a.work_date <= p_date
      ORDER BY a.work_date DESC LIMIT 1))
$$;

CREATE OR REPLACE FUNCTION public.tg_wage_adj_site()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.project_id IS NULL THEN NEW.project_id := worker_site_for(NEW.employee_id, NEW.adj_date); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wage_adj_site ON public.wage_adjustments;
CREATE TRIGGER wage_adj_site BEFORE INSERT ON public.wage_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.tg_wage_adj_site();

-- fix rows already saved without a site (quietly: a data repair, not a user edit)
SELECT set_config('app.system', 'on', false);
UPDATE public.wage_adjustments SET project_id = public.worker_site_for(employee_id, adj_date)
WHERE project_id IS NULL AND deleted_at IS NULL;
SELECT set_config('app.system', 'off', false);

-- ---------- 2. GST type: intra (CGST+SGST) / inter (IGST) ----------
ALTER TABLE public.purchase_orders ADD COLUMN IF NOT EXISTS gst_type text NOT NULL DEFAULT 'intra';
ALTER TABLE public.bills           ADD COLUMN IF NOT EXISTS gst_type text NOT NULL DEFAULT 'intra';
DO $$ BEGIN
  ALTER TABLE public.purchase_orders ADD CONSTRAINT po_gst_type_chk CHECK (gst_type IN ('intra', 'inter'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.bills ADD CONSTRAINT bill_gst_type_chk CHECK (gst_type IN ('intra', 'inter'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Default: different state code in the first 2 digits of the GSTINs → IGST.
CREATE OR REPLACE FUNCTION public.default_gst_type(p_party uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN left(coalesce(c.gstin, ''), 2) ~ '^[0-9]{2}$' AND left(coalesce(p.gstin, ''), 2) ~ '^[0-9]{2}$'
         AND left(c.gstin, 2) <> left(p.gstin, 2) THEN 'inter' ELSE 'intra' END
  FROM (SELECT gstin FROM company_settings WHERE id = 1) c
  LEFT JOIN parties p ON p.id = p_party
$$;

-- New POs get the default; bills made from a GRN copy their PO's type.
CREATE OR REPLACE FUNCTION public.tg_po_gst_default()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  NEW.gst_type := coalesce(default_gst_type(NEW.supplier_id), 'intra');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS po_gst_default ON public.purchase_orders;
CREATE TRIGGER po_gst_default BEFORE INSERT ON public.purchase_orders FOR EACH ROW EXECUTE FUNCTION public.tg_po_gst_default();

CREATE OR REPLACE FUNCTION public.tg_bill_gst_default()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  NEW.gst_type := coalesce(
    (SELECT po.gst_type FROM goods_receipts g JOIN purchase_orders po ON po.id = g.po_id WHERE g.id = NEW.grn_id),
    default_gst_type(NEW.party_id), 'intra');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bill_gst_default ON public.bills;
CREATE TRIGGER bill_gst_default BEFORE INSERT ON public.bills FOR EACH ROW EXECUTE FUNCTION public.tg_bill_gst_default();

-- Existing records: set from the GSTINs (quiet data repair).
SELECT set_config('app.system', 'on', false);
UPDATE public.purchase_orders SET gst_type = public.default_gst_type(supplier_id) WHERE gst_type IS DISTINCT FROM public.default_gst_type(supplier_id);
UPDATE public.bills b SET gst_type = coalesce(
    (SELECT po.gst_type FROM goods_receipts g JOIN purchase_orders po ON po.id = g.po_id WHERE g.id = b.grn_id),
    public.default_gst_type(b.party_id))
WHERE b.bill_type = 'supplier';
SELECT set_config('app.system', 'off', false);

-- Save with GST type. These wrap the tested save functions: the PO / bill is saved
-- exactly as before, then the chosen GST type is applied. On a new record the type is
-- part of creating it (not logged as a separate edit); on an existing one a change is
-- an ordinary audited edit, so the MD is alerted as for any other change.
CREATE OR REPLACE FUNCTION public.save_purchase_order_gst(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; t text := nullif(p_header->>'gst_type', '');
BEGIN
  IF t IS NOT NULL AND t NOT IN ('intra', 'inter') THEN RAISE EXCEPTION 'GST type must be intra or inter.'; END IF;
  IF p_id IS NOT NULL AND t IS NOT NULL THEN
    PERFORM require_fin();
    UPDATE purchase_orders SET gst_type = t WHERE id = p_id AND gst_type <> t;
  END IF;
  v_id := save_purchase_order(p_id, p_header, p_items);
  IF p_id IS NULL AND t IS NOT NULL THEN
    PERFORM set_config('app.system', 'on', true);
    UPDATE purchase_orders SET gst_type = t WHERE id = v_id;
    PERFORM set_config('app.system', 'off', true);
  END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.save_bill_gst(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; t text := nullif(p_header->>'gst_type', '');
BEGIN
  IF t IS NOT NULL AND t NOT IN ('intra', 'inter') THEN RAISE EXCEPTION 'GST type must be intra or inter.'; END IF;
  IF p_id IS NOT NULL AND t IS NOT NULL THEN
    PERFORM require_fin();
    UPDATE bills SET gst_type = t WHERE id = p_id AND gst_type <> t;
  END IF;
  v_id := save_bill(p_id, p_header, p_items);
  IF p_id IS NULL AND t IS NOT NULL THEN
    PERFORM set_config('app.system', 'on', true);
    UPDATE bills SET gst_type = t WHERE id = v_id;
    PERFORM set_config('app.system', 'off', true);
  END IF;
  RETURN v_id;
END $$;

-- Change GST type on a bill made from a GRN (no line edit needed). Audited like any edit.
CREATE OR REPLACE FUNCTION public.set_bill_gst_type(p_id uuid, p_type text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  IF p_type NOT IN ('intra', 'inter') THEN RAISE EXCEPTION 'GST type must be intra or inter.'; END IF;
  UPDATE bills SET gst_type = p_type WHERE id = p_id AND deleted_at IS NULL AND gst_type <> p_type;
END $$;

REVOKE ALL ON FUNCTION public.save_purchase_order_gst(uuid, jsonb, jsonb), public.save_bill_gst(uuid, jsonb, jsonb),
  public.set_bill_gst_type(uuid, text), public.default_gst_type(uuid), public.worker_site_for(uuid, date) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.save_purchase_order_gst(uuid, jsonb, jsonb), public.save_bill_gst(uuid, jsonb, jsonb),
  public.set_bill_gst_type(uuid, text), public.default_gst_type(uuid), public.worker_site_for(uuid, date) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.tg_wage_adj_site(), public.tg_po_gst_default(), public.tg_bill_gst_default() FROM authenticated, anon, public;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- ---------- 3. expense categories (client's chart of accounts) ----------
INSERT INTO public.expense_categories (name)
SELECT v.name FROM (VALUES
  ('Rent Expense'), ('Postal Charges'), ('Bad Debt'), ('Printing and Stationery Expense'),
  ('Salaries and Employee Wages Expense'), ('Food Expense'), ('Depreciation Expense'), ('Consultant Expense'),
  ('Repairs Expense'), ('Other Expenses'), ('Office Expenses'), ('Loading & Unloading Charges'),
  ('Uncategorized'), ('IT and Internet Expenses'), ('Automobile Expense'), ('Telephone Expense'),
  ('Credit Card Charges'), ('Bank Fees and Charges'), ('Advertising Expenses'), ('Purchase Discounts'),
  ('Raw Materials And Consumables'), ('Merchandise'), ('Transportation Expense'), ('Depreciation And Amortisation'),
  ('Contract Assets'), ('Petrol Expenses'), ('Commission'), ('Audit Fees'), ('Tax Paid Expense')
) AS v(name)
WHERE NOT EXISTS (SELECT 1 FROM public.expense_categories e WHERE lower(e.name) = lower(v.name) AND e.deleted_at IS NULL);
