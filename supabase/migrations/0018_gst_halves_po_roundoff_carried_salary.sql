-- 0018 · equal CGST/SGST per line · round-off on purchase orders · carried full-month salary = the salary
-- Safe to run more than once. Run in the Supabase SQL Editor ("Run without RLS").
BEGIN;

-- =====================================================================================
-- 1. GST worked out per line, CGST and SGST each rounded separately (as suppliers invoice)
--    Within state: tax = round(amount × GST% ÷ 2) × 2  → CGST = SGST exactly.
--    Other state:  tax = round(amount × GST%)          (IGST).
--    Only lines saved from now on use this; saved documents keep their figures until edited.
-- =====================================================================================
CREATE OR REPLACE FUNCTION public.line_tax(p_amount numeric, p_gst numeric, p_type text)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN coalesce(p_type, 'intra') = 'inter' THEN round(coalesce(p_amount, 0) * coalesce(p_gst, 0) / 100, 2)
              ELSE 2 * round(coalesce(p_amount, 0) * coalesce(p_gst, 0) / 200, 2) END
$$;

ALTER TABLE public.bill_items      ALTER COLUMN tax DROP EXPRESSION IF EXISTS;
ALTER TABLE public.po_items        ALTER COLUMN tax DROP EXPRESSION IF EXISTS;
ALTER TABLE public.sales_doc_items ALTER COLUMN tax DROP EXPRESSION IF EXISTS;

CREATE OR REPLACE FUNCTION public.tg_bill_item_tax()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  NEW.tax := line_tax(round(NEW.qty * NEW.rate, 2), NEW.gst_percent, (SELECT gst_type FROM bills WHERE id = NEW.bill_id));
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bill_item_tax ON public.bill_items;
CREATE TRIGGER bill_item_tax BEFORE INSERT OR UPDATE OF qty, rate, gst_percent ON public.bill_items
  FOR EACH ROW EXECUTE FUNCTION public.tg_bill_item_tax();

CREATE OR REPLACE FUNCTION public.tg_po_item_tax()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  NEW.tax := line_tax(round(NEW.qty * NEW.rate, 2), NEW.gst_percent, (SELECT gst_type FROM purchase_orders WHERE id = NEW.po_id));
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS po_item_tax ON public.po_items;
CREATE TRIGGER po_item_tax BEFORE INSERT OR UPDATE OF qty, rate, gst_percent ON public.po_items
  FOR EACH ROW EXECUTE FUNCTION public.tg_po_item_tax();

-- sales lines are saved before their document row exists; the document's own trigger (below) corrects them
CREATE OR REPLACE FUNCTION public.tg_sales_item_tax()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  NEW.tax := line_tax(round(NEW.qty * NEW.rate * (100 - NEW.discount_percent) / 100, 2), NEW.gst_percent,
                      (SELECT gst_type FROM sales_docs WHERE id = NEW.doc_id));
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sales_item_tax ON public.sales_doc_items;
CREATE TRIGGER sales_item_tax BEFORE INSERT OR UPDATE OF qty, rate, discount_percent, gst_percent ON public.sales_doc_items
  FOR EACH ROW EXECUTE FUNCTION public.tg_sales_item_tax();

-- document GST type set or changed → its lines follow
CREATE OR REPLACE FUNCTION public.tg_sales_doc_gst()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE tx numeric; prev text := current_setting('app.system', true);
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.gst_type IS NOT DISTINCT FROM NEW.gst_type THEN RETURN NULL; END IF;
  UPDATE sales_doc_items SET tax = line_tax(amount, gst_percent, NEW.gst_type)
   WHERE doc_id = NEW.id AND tax IS DISTINCT FROM line_tax(amount, gst_percent, NEW.gst_type);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT coalesce(sum(tax), 0) INTO tx FROM sales_doc_items WHERE doc_id = NEW.id;
  PERFORM set_config('app.system', 'on', true);
  UPDATE sales_docs SET tax_amount = tx, total = subtotal + tx + coalesce(adjustment, 0) WHERE id = NEW.id;
  PERFORM set_config('app.system', coalesce(prev, 'off'), true);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS sales_doc_gst ON public.sales_docs;
CREATE TRIGGER sales_doc_gst AFTER INSERT OR UPDATE OF gst_type ON public.sales_docs
  FOR EACH ROW EXECUTE FUNCTION public.tg_sales_doc_gst();

CREATE OR REPLACE FUNCTION public.tg_bill_gst_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF OLD.gst_type IS NOT DISTINCT FROM NEW.gst_type THEN RETURN NULL; END IF;
  UPDATE bill_items SET tax = line_tax(amount, gst_percent, NEW.gst_type)
   WHERE bill_id = NEW.id AND tax IS DISTINCT FROM line_tax(amount, gst_percent, NEW.gst_type);
  IF FOUND THEN PERFORM recalc_bill(NEW.id); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS bill_gst_change ON public.bills;
CREATE TRIGGER bill_gst_change AFTER UPDATE OF gst_type ON public.bills FOR EACH ROW EXECUTE FUNCTION public.tg_bill_gst_change();

CREATE OR REPLACE FUNCTION public.tg_po_gst_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF OLD.gst_type IS NOT DISTINCT FROM NEW.gst_type THEN RETURN NULL; END IF;
  UPDATE po_items SET tax = line_tax(amount, gst_percent, NEW.gst_type)
   WHERE po_id = NEW.id AND tax IS DISTINCT FROM line_tax(amount, gst_percent, NEW.gst_type);
  IF FOUND THEN PERFORM recalc_po(NEW.id); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS po_gst_change ON public.purchase_orders;
CREATE TRIGGER po_gst_change AFTER UPDATE OF gst_type ON public.purchase_orders FOR EACH ROW EXECUTE FUNCTION public.tg_po_gst_change();

-- =====================================================================================
-- 2. Round-off on purchase orders (same rule as bills: to the whole rupee, or typed, at most ₹10)
--    Existing POs keep their totals (round-off off); new POs round off by default.
-- =====================================================================================
ALTER TABLE public.purchase_orders ADD COLUMN IF NOT EXISTS round_off numeric(10,2) NOT NULL DEFAULT 0;
ALTER TABLE public.purchase_orders ADD COLUMN IF NOT EXISTS round_off_auto boolean NOT NULL DEFAULT false;
ALTER TABLE public.purchase_orders ALTER COLUMN round_off_auto SET DEFAULT true;
DO $$ BEGIN
  ALTER TABLE public.purchase_orders ADD CONSTRAINT po_round_off_chk CHECK (abs(round_off) <= 10);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION public.recalc_po(p_po uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ordered numeric; received numeric; st text; sub numeric; tx numeric; ro numeric; po purchase_orders;
BEGIN
  PERFORM set_config('app.system', 'on', true);
  SELECT coalesce(sum(amount), 0), coalesce(sum(tax), 0) INTO sub, tx FROM po_items WHERE po_id = p_po;
  SELECT * INTO po FROM purchase_orders WHERE id = p_po;
  ro := CASE WHEN po.round_off_auto THEN round(sub + tx) - (sub + tx) ELSE coalesce(po.round_off, 0) END;
  UPDATE purchase_orders SET subtotal = sub, tax_amount = tx, round_off = ro, total = sub + tx + ro WHERE id = p_po;
  SELECT coalesce(sum(qty), 0) INTO ordered FROM po_items WHERE po_id = p_po;
  SELECT coalesce(sum(gi.qty), 0) INTO received FROM grn_items gi JOIN goods_receipts g ON g.id = gi.grn_id
    WHERE g.po_id = p_po AND g.deleted_at IS NULL;
  SELECT status INTO st FROM purchase_orders WHERE id = p_po;
  IF st IN ('issued', 'partial', 'received') THEN
    UPDATE purchase_orders SET status = CASE WHEN received <= 0 THEN 'issued' WHEN received + 0.0005 >= ordered THEN 'received' ELSE 'partial' END
    WHERE id = p_po;
  END IF;
  PERFORM set_config('app.system', 'off', true);
END $$;

-- p_header.round_off: "" / missing = round to the whole rupee; a number = that round-off (at most ₹10 either way)
CREATE OR REPLACE FUNCTION public.save_purchase_order_gst(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; t text := nullif(p_header->>'gst_type', ''); v_auto boolean; v_ro numeric;
BEGIN
  IF t IS NOT NULL AND t NOT IN ('intra', 'inter') THEN RAISE EXCEPTION 'GST type must be intra or inter.'; END IF;
  IF p_header ? 'round_off' THEN
    v_ro := nullif(trim(coalesce(p_header->>'round_off', '')), '')::numeric;
    v_auto := v_ro IS NULL;
    IF abs(coalesce(v_ro, 0)) > 10 THEN RAISE EXCEPTION 'Round off can be at most ₹10 either way.'; END IF;
  END IF;
  IF p_id IS NOT NULL AND t IS NOT NULL THEN
    PERFORM require_fin();
    UPDATE purchase_orders SET gst_type = t WHERE id = p_id AND gst_type <> t;
  END IF;
  IF p_id IS NOT NULL AND v_auto IS NOT NULL THEN
    UPDATE purchase_orders SET round_off_auto = v_auto, round_off = CASE WHEN v_auto THEN round_off ELSE v_ro END
     WHERE id = p_id AND (round_off_auto IS DISTINCT FROM v_auto OR (NOT v_auto AND round_off IS DISTINCT FROM v_ro));
  END IF;
  v_id := save_purchase_order(p_id, p_header, p_items);
  IF p_id IS NULL THEN
    PERFORM set_config('app.system', 'on', true);
    IF t IS NOT NULL THEN UPDATE purchase_orders SET gst_type = t WHERE id = v_id AND gst_type <> t; END IF;
    IF v_auto IS NOT NULL THEN UPDATE purchase_orders SET round_off_auto = v_auto, round_off = coalesce(v_ro, 0) WHERE id = v_id; END IF;
    PERFORM set_config('app.system', 'off', true);
  END IF;
  PERFORM recalc_po(v_id);
  RETURN v_id;
END $$;

-- =====================================================================================
-- 3. Salary carried from attendance: a FULL month (every day marked) = exactly the monthly salary
--    (the old ÷30 rule gave e.g. 833.33 × 30 = ₹24,999.90 instead of ₹25,000). Part months stay as carried.
-- =====================================================================================
CREATE OR REPLACE FUNCTION public.fix_carried_full_months(p_employee uuid)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE k int;
BEGIN
  PERFORM set_config('app.system', 'on', true);
  UPDATE salary_slips s SET monthly_salary = x.rate
    FROM (SELECT z.id, (SELECT er.rate FROM employee_rates er WHERE er.employee_id = z.employee_id
                          AND er.effective_from <= (z.month + interval '1 month - 1 day')::date
                         ORDER BY er.effective_from DESC LIMIT 1) AS rate
            FROM salary_slips z
           WHERE z.source = 'attendance' AND z.deleted_at IS NULL AND z.deductions = 0
             AND z.days_paid >= z.days_in_month AND (p_employee IS NULL OR z.employee_id = p_employee)) x
   WHERE s.id = x.id AND x.rate IS NOT NULL
     AND s.monthly_salary <> x.rate AND abs(s.monthly_salary - x.rate) < 1;   -- only paise differences
  GET DIAGNOSTICS k = ROW_COUNT;
  PERFORM set_config('app.system', 'off', true);
  RETURN k;
END $$;

CREATE OR REPLACE FUNCTION public.attendance_to_salary_slips(p_employee uuid)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE k int;
BEGIN
  PERFORM set_config('app.system', 'on', true);
  INSERT INTO salary_slips (employee_id, month, project_id, monthly_salary, days_in_month, days_paid, source, note)
  SELECT x.employee_id, x.m, x.proj, x.pay,
         extract(day FROM (x.m + interval '1 month - 1 day'))::int, least(x.days, 31), 'attendance',
         'Carried from attendance (before salary slips)'
  FROM (
    SELECT a.employee_id, date_trunc('month', a.work_date)::date AS m,
           sum(round(a.day_value * CASE WHEN e.wage_type = 'monthly' THEN r.rate / s.monthly_divisor ELSE r.rate END, 2)) AS pay,
           sum(a.day_value) AS days,
           coalesce(head_office_project(), (array_agg(a.project_id ORDER BY a.day_value DESC))[1]) AS proj
    FROM attendance a
    JOIN employees e ON e.id = a.employee_id
    CROSS JOIN company_settings s
    JOIN LATERAL (SELECT er.rate FROM employee_rates er WHERE er.employee_id = a.employee_id AND er.effective_from <= a.work_date
                  ORDER BY er.effective_from DESC LIMIT 1) r ON true
    WHERE a.employee_id = p_employee AND a.deleted_at IS NULL
    GROUP BY a.employee_id, 2
  ) x
  WHERE x.pay > 0
    AND NOT EXISTS (SELECT 1 FROM salary_slips z WHERE z.employee_id = x.employee_id AND z.month = x.m AND z.deleted_at IS NULL);
  GET DIAGNOSTICS k = ROW_COUNT;
  PERFORM set_config('app.system', 'off', true);
  PERFORM fix_carried_full_months(p_employee);
  RETURN k;
END $$;

SELECT public.fix_carried_full_months(NULL);

REVOKE ALL ON FUNCTION public.fix_carried_full_months(uuid), public.attendance_to_salary_slips(uuid),
  public.tg_bill_item_tax(), public.tg_po_item_tax(), public.tg_sales_item_tax(), public.tg_sales_doc_gst(),
  public.tg_bill_gst_change(), public.tg_po_gst_change() FROM anon, public, authenticated;
GRANT EXECUTE ON FUNCTION public.line_tax(numeric, numeric, text) TO authenticated;
REVOKE ALL ON FUNCTION public.save_purchase_order_gst(uuid, jsonb, jsonb) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.save_purchase_order_gst(uuid, jsonb, jsonb) TO authenticated;

COMMIT;
