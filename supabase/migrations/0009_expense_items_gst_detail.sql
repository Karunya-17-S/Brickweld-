-- =====================================================================
-- 0009 — client feedback 07 Dec 2026
--  1. Expense with several items (one bill, one cash-book entry): expense_items.
--  2. GST detail: HSN on materials → PO / bill lines; supplier bill no. editable;
--     expense GST (shop GSTIN, rate per item) for the GST summary.
--  3. Wage sheet with a site filter shows that site's days and earnings only.
-- Safe to run once on a live database; existing amounts are unchanged.
-- =====================================================================

-- ---------- 1. HSN codes: kept on the material, filled into PO and bill lines ----------
ALTER TABLE public.materials  ADD COLUMN IF NOT EXISTS hsn text;
ALTER TABLE public.po_items   ADD COLUMN IF NOT EXISTS hsn text;
ALTER TABLE public.bill_items ADD COLUMN IF NOT EXISTS hsn text;

CREATE OR REPLACE FUNCTION public.hsn_for(p_name text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT hsn FROM materials WHERE lower(trim(name)) = lower(trim(p_name)) AND deleted_at IS NULL AND coalesce(hsn, '') <> '' LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.tg_po_item_hsn()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF coalesce(NEW.hsn, '') = '' THEN NEW.hsn := hsn_for(NEW.material_name); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS po_item_hsn ON public.po_items;
CREATE TRIGGER po_item_hsn BEFORE INSERT ON public.po_items FOR EACH ROW EXECUTE FUNCTION public.tg_po_item_hsn();

CREATE OR REPLACE FUNCTION public.tg_bill_item_hsn()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF coalesce(NEW.hsn, '') = '' THEN
    NEW.hsn := coalesce(
      (SELECT pi.hsn FROM grn_items gi JOIN po_items pi ON pi.id = gi.po_item_id WHERE gi.id = NEW.grn_item_id),
      hsn_for(NEW.description));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bill_item_hsn ON public.bill_items;
CREATE TRIGGER bill_item_hsn BEFORE INSERT ON public.bill_items FOR EACH ROW EXECUTE FUNCTION public.tg_bill_item_hsn();

-- When an HSN is added to a material later, fill it into lines that have none yet.
CREATE OR REPLACE FUNCTION public.tg_material_hsn_fill()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF coalesce(NEW.hsn, '') <> '' AND NEW.hsn IS DISTINCT FROM OLD.hsn THEN
    UPDATE po_items   SET hsn = NEW.hsn WHERE coalesce(hsn, '') = '' AND lower(trim(material_name)) = lower(trim(NEW.name));
    UPDATE bill_items SET hsn = NEW.hsn WHERE coalesce(hsn, '') = '' AND lower(trim(description))   = lower(trim(NEW.name));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS material_hsn_fill ON public.materials;
CREATE TRIGGER material_hsn_fill AFTER UPDATE OF hsn ON public.materials FOR EACH ROW EXECUTE FUNCTION public.tg_material_hsn_fill();

-- Supplier's own bill / invoice number on a bill (bills made from a GRN can't be edited line-by-line).
CREATE OR REPLACE FUNCTION public.set_bill_vendor_ref(p_id uuid, p_ref text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  UPDATE bills SET vendor_ref = nullif(trim(p_ref), '') WHERE id = p_id AND deleted_at IS NULL
    AND vendor_ref IS DISTINCT FROM nullif(trim(p_ref), '');
END $$;

-- ---------- 2. expense with several items ----------
CREATE TABLE IF NOT EXISTS public.expense_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES public.transactions(id) ON DELETE CASCADE,
  description    text NOT NULL CHECK (trim(description) <> ''),
  hsn            text,
  unit           text,
  qty            numeric(14,3) NOT NULL DEFAULT 1 CHECK (qty > 0),
  rate           numeric(14,2) NOT NULL CHECK (rate >= 0),
  gst_percent    numeric(5,2)  NOT NULL DEFAULT 0 CHECK (gst_percent BETWEEN 0 AND 28),
  amount         numeric(14,2) GENERATED ALWAYS AS (round(qty * rate, 2)) STORED,
  tax            numeric(14,2) GENERATED ALWAYS AS (round(round(qty * rate, 2) * gst_percent / 100, 2)) STORED,
  sort_order     int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS expense_items_txn_idx ON public.expense_items (transaction_id);

-- the shop on the bill (for GST): name, GSTIN, intra/inter state
CREATE TABLE IF NOT EXISTS public.expense_bills (
  transaction_id uuid PRIMARY KEY REFERENCES public.transactions(id) ON DELETE CASCADE,
  vendor_name    text,
  vendor_gstin   text,
  gst_type       text NOT NULL DEFAULT 'intra' CHECK (gst_type IN ('intra', 'inter'))
);

ALTER TABLE public.expense_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_bills ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fin_read ON public.expense_items;
DROP POLICY IF EXISTS fin_read ON public.expense_bills;
CREATE POLICY fin_read ON public.expense_items FOR SELECT TO authenticated USING (is_fin());
CREATE POLICY fin_read ON public.expense_bills FOR SELECT TO authenticated USING (is_fin());
REVOKE ALL ON public.expense_items, public.expense_bills FROM anon, authenticated;
GRANT SELECT ON public.expense_items, public.expense_bills TO authenticated;
GRANT ALL ON public.expense_items, public.expense_bills TO service_role;

-- Save an expense (new or edit). p_items = [{description, hsn?, unit?, qty, rate, gst_percent?}, …]
-- The bill total (items + GST) becomes the ONE cash-book entry. Editing replaces the items.
CREATE OR REPLACE FUNCTION public.save_expense(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; v_total numeric; v_desc text; n_items int; it jsonb; k int := 0;
BEGIN
  PERFORM require_fin();
  SELECT count(*) INTO n_items FROM jsonb_array_elements(coalesce(p_items, '[]')) x
   WHERE coalesce(trim(x->>'description'), '') <> '' AND coalesce((x->>'qty')::numeric, 0) > 0;
  IF n_items = 0 THEN RAISE EXCEPTION 'Add at least one item with a name and quantity.'; END IF;
  IF nullif(p_header->>'account_id', '') IS NULL THEN RAISE EXCEPTION 'Choose the account the money was paid from.'; END IF;
  IF nullif(p_header->>'expense_category_id', '') IS NULL THEN RAISE EXCEPTION 'Choose a category.'; END IF;

  SELECT sum(a + round(a * g / 100, 2)) INTO v_total FROM (
    SELECT round((x->>'qty')::numeric * coalesce((x->>'rate')::numeric, 0), 2) AS a, coalesce((x->>'gst_percent')::numeric, 0) AS g
    FROM jsonb_array_elements(p_items) x
    WHERE coalesce(trim(x->>'description'), '') <> '' AND coalesce((x->>'qty')::numeric, 0) > 0) s;
  IF coalesce(v_total, 0) <= 0 THEN RAISE EXCEPTION 'The bill total must be more than zero.'; END IF;

  -- description shown in the cash book: what the user typed, else the item names
  v_desc := nullif(trim(p_header->>'description'), '');
  IF v_desc IS NULL THEN
    SELECT string_agg(trim(x->>'description'), ', ') INTO v_desc
    FROM (SELECT x FROM jsonb_array_elements(p_items) x WHERE coalesce(trim(x->>'description'), '') <> '' LIMIT 4) q;
    IF n_items > 4 THEN v_desc := v_desc || ' +' || (n_items - 4) || ' more'; END IF;
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO transactions (txn_date, account_id, direction, category, amount, project_id, expense_category_id, mode, reference, description)
    VALUES (coalesce((p_header->>'txn_date')::date, current_date), (p_header->>'account_id')::uuid, 'out', 'expense', v_total,
            nullif(p_header->>'project_id', '')::uuid, (p_header->>'expense_category_id')::uuid,
            coalesce(nullif(p_header->>'mode', ''), 'cash')::pay_mode, nullif(trim(p_header->>'reference'), ''), v_desc)
    RETURNING id INTO v_id;
  ELSE
    UPDATE transactions SET txn_date = (p_header->>'txn_date')::date, account_id = (p_header->>'account_id')::uuid, amount = v_total,
           project_id = nullif(p_header->>'project_id', '')::uuid, expense_category_id = (p_header->>'expense_category_id')::uuid,
           mode = coalesce(nullif(p_header->>'mode', ''), 'cash')::pay_mode, reference = nullif(trim(p_header->>'reference'), ''), description = v_desc
    WHERE id = p_id AND category = 'expense' AND deleted_at IS NULL AND NOT is_void
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN RAISE EXCEPTION 'This expense can no longer be edited (it was voided or deleted).'; END IF;
    DELETE FROM expense_items WHERE transaction_id = v_id;
  END IF;

  FOR it IN SELECT x FROM jsonb_array_elements(p_items) x
            WHERE coalesce(trim(x->>'description'), '') <> '' AND coalesce((x->>'qty')::numeric, 0) > 0 LOOP
    k := k + 1;
    INSERT INTO expense_items (transaction_id, description, hsn, unit, qty, rate, gst_percent, sort_order)
    VALUES (v_id, trim(it->>'description'), coalesce(nullif(trim(it->>'hsn'), ''), hsn_for(it->>'description')), nullif(trim(it->>'unit'), ''),
            (it->>'qty')::numeric, coalesce((it->>'rate')::numeric, 0), coalesce((it->>'gst_percent')::numeric, 0), k);
  END LOOP;

  INSERT INTO expense_bills (transaction_id, vendor_name, vendor_gstin, gst_type)
  VALUES (v_id, nullif(trim(p_header->>'vendor_name'), ''), nullif(upper(trim(p_header->>'vendor_gstin')), ''),
          CASE WHEN p_header->>'gst_type' = 'inter' THEN 'inter' ELSE 'intra' END)
  ON CONFLICT (transaction_id) DO UPDATE SET vendor_name = EXCLUDED.vendor_name, vendor_gstin = EXCLUDED.vendor_gstin, gst_type = EXCLUDED.gst_type;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.save_expense(uuid, jsonb, jsonb), public.set_bill_vendor_ref(uuid, text), public.hsn_for(text) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.save_expense(uuid, jsonb, jsonb), public.set_bill_vendor_ref(uuid, text), public.hsn_for(text) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.tg_po_item_hsn(), public.tg_bill_item_hsn(), public.tg_material_hsn_fill() FROM authenticated, anon, public;

-- ---------- 3. wage sheet: site share when filtered by a site ----------
CREATE OR REPLACE FUNCTION public.get_wage_sheet(p_week_start date, p_project uuid DEFAULT NULL, p_team uuid DEFAULT NULL)
RETURNS TABLE (
  employee_id uuid, code text, name text, team_id uuid, team_name text, wage_type text, rate numeric,
  days numeric[], day_projects text[], total_days numeric, earned numeric, allowances numeric, deductions numeric,
  advances numeric, paid numeric, prev_balance numeric, balance numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE we date := p_week_start + 6;
BEGIN
  PERFORM require_fin();
  RETURN QUERY
  WITH emp AS (
    SELECT e.* FROM employees e
    WHERE e.deleted_at IS NULL
      AND (p_team IS NULL OR e.team_id = p_team)
      AND (
        (p_project IS NULL AND (e.active OR EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.deleted_at IS NULL AND a.work_date BETWEEN p_week_start AND we)))
        OR (p_project IS NOT NULL AND EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.project_id = p_project AND a.deleted_at IS NULL AND a.work_date BETWEEN p_week_start AND we))
      )
  ),
  wl AS (
    SELECT a.employee_id, a.work_date, a.day_value, a.project_id,
           round(a.day_value * CASE WHEN e.wage_type = 'monthly' THEN r.rate / s.monthly_divisor ELSE r.rate END, 2) AS wage
    FROM attendance a JOIN emp e ON e.id = a.employee_id CROSS JOIN company_settings s
    LEFT JOIN LATERAL (SELECT er.rate FROM employee_rates er WHERE er.employee_id = a.employee_id AND er.effective_from <= a.work_date ORDER BY er.effective_from DESC LIMIT 1) r ON true
    WHERE a.deleted_at IS NULL AND a.work_date <= we
  ),
  adj AS (
    SELECT w.employee_id,
      sum(w.amount) FILTER (WHERE w.kind = 'allowance' AND w.adj_date BETWEEN p_week_start AND we) AS allow_w,
      sum(w.amount) FILTER (WHERE w.kind = 'deduction' AND w.adj_date BETWEEN p_week_start AND we) AS ded_w,
      sum(CASE WHEN w.kind = 'allowance' THEN w.amount ELSE -w.amount END) FILTER (WHERE w.adj_date < p_week_start) AS net_before
    FROM wage_adjustments w WHERE w.deleted_at IS NULL AND w.employee_id IN (SELECT id FROM emp) GROUP BY w.employee_id
  ),
  tx AS (
    SELECT t.employee_id,
      sum(t.amount) FILTER (WHERE t.category = 'labour_advance' AND t.txn_date BETWEEN p_week_start AND we) AS adv_w,
      sum(t.amount) FILTER (WHERE t.category = 'wage_payment' AND coalesce(t.week_start, t.txn_date) BETWEEN p_week_start AND we) AS paid_w,
      sum(t.amount) FILTER (WHERE (t.category = 'labour_advance' AND t.txn_date < p_week_start)
                              OR (t.category = 'wage_payment' AND coalesce(t.week_start, t.txn_date) < p_week_start)) AS out_before
    FROM transactions t WHERE NOT t.is_void AND t.deleted_at IS NULL AND t.employee_id IN (SELECT id FROM emp) GROUP BY t.employee_id
  ),
  agg AS (
    SELECT e.id,
      array_agg(coalesce((SELECT sum(w.day_value) FROM wl w WHERE w.employee_id = e.id AND w.work_date = p_week_start + g
                          AND (p_project IS NULL OR w.project_id = p_project)), NULL) ORDER BY g) AS days,
      array_agg((SELECT string_agg(DISTINCT p.code, ',') FROM wl w JOIN projects p ON p.id = w.project_id WHERE w.employee_id = e.id AND w.work_date = p_week_start + g) ORDER BY g) AS dproj
    FROM emp e CROSS JOIN generate_series(0, 6) g GROUP BY e.id
  )
  SELECT e.id, e.code, e.name, e.team_id, t.name, e.wage_type,
    (SELECT er.rate FROM employee_rates er WHERE er.employee_id = e.id AND er.effective_from <= we ORDER BY er.effective_from DESC LIMIT 1),
    ag.days, ag.dproj,
    -- with a site filter: that site's days and earnings only (balances below stay for the whole worker)
    coalesce((SELECT sum(day_value) FROM wl WHERE wl.employee_id = e.id AND wl.work_date >= p_week_start AND (p_project IS NULL OR wl.project_id = p_project)), 0),
    coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id AND wl.work_date >= p_week_start AND (p_project IS NULL OR wl.project_id = p_project)), 0),
    coalesce(a.allow_w, 0), coalesce(a.ded_w, 0), coalesce(x.adv_w, 0), coalesce(x.paid_w, 0),
    coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id AND wl.work_date < p_week_start), 0) + coalesce(a.net_before, 0) - coalesce(x.out_before, 0),
    coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id), 0) + coalesce(a.net_before, 0) + coalesce(a.allow_w, 0) - coalesce(a.ded_w, 0)
      - coalesce(x.out_before, 0) - coalesce(x.adv_w, 0) - coalesce(x.paid_w, 0)
  FROM emp e
  LEFT JOIN teams t ON t.id = e.team_id
  LEFT JOIN adj a ON a.employee_id = e.id
  LEFT JOIN tx x ON x.employee_id = e.id
  JOIN agg ag ON ag.id = e.id
  ORDER BY t.name NULLS LAST, e.name;
END $$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
