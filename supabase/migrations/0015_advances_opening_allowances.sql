-- =====================================================================
-- 0015 — Fixes from the 21 Dec 2026 review
--  1. Transport allowance gets an expense category (default "Transport Allowance"), so it can be
--     listed in Expenses by category. Existing allowances are tagged by their label.
--  2. Advances are tracked on their own: given, recovered (set off against wages) and outstanding,
--     per worker and per site. A recovery is recorded when wages are paid (or on its own).
--     The worker's net balance does not change: it was already "wages − advances".
--  3. Worker opening balance with a date: wages owed from before the app, and/or an advance the
--     worker already held. Both feed the same balance formula and the advance tracking.
-- Safe to run more than once (all or nothing). It changes no existing amounts.
-- (table_label: names for the audit log / MD notifications)
-- =====================================================================
BEGIN;

-- ---------- 1. allowance → expense category ----------
INSERT INTO public.expense_categories (name)
SELECT 'Transport Allowance'
WHERE NOT EXISTS (SELECT 1 FROM public.expense_categories WHERE lower(name) = 'transport allowance' AND deleted_at IS NULL);

ALTER TABLE public.wage_adjustments ADD COLUMN IF NOT EXISTS expense_category_id uuid REFERENCES public.expense_categories(id);

CREATE OR REPLACE FUNCTION public.transport_category()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM expense_categories WHERE lower(name) = 'transport allowance' AND deleted_at IS NULL ORDER BY created_at LIMIT 1
$$;

-- an allowance with no category: transport / bus / petrol / travel → Transport Allowance
CREATE OR REPLACE FUNCTION public.tg_wage_adj_category()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.kind = 'allowance' AND NEW.expense_category_id IS NULL AND NEW.label ~* '(transport|bus|petrol|diesel|travel|conveyance)' THEN
    NEW.expense_category_id := transport_category();
  END IF;
  IF NEW.kind = 'deduction' THEN NEW.expense_category_id := NULL; END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  CREATE TRIGGER wage_adj_category BEFORE INSERT OR UPDATE ON public.wage_adjustments FOR EACH ROW EXECUTE FUNCTION public.tg_wage_adj_category();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

SELECT set_config('app.system', 'on', true);
UPDATE public.wage_adjustments SET expense_category_id = public.transport_category()
 WHERE kind = 'allowance' AND expense_category_id IS NULL AND label ~* '(transport|bus|petrol|diesel|travel|conveyance)';
SELECT set_config('app.system', 'off', true);

-- ---------- 3 (first, the views below use it). worker opening balance ----------
-- Kept in its own table so only MD / Accountant can see it (workers' names are visible to supervisors).
CREATE TABLE IF NOT EXISTS public.employee_openings (
  employee_id     uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  opening_balance numeric(12,2) NOT NULL DEFAULT 0 CHECK (opening_balance >= 0),   -- wages owed to the worker from before the app
  opening_advance numeric(12,2) NOT NULL DEFAULT 0 CHECK (opening_advance >= 0),   -- advance the worker already held
  opening_date    date NOT NULL,                                                    -- the date these figures were true on
  note            text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
ALTER TABLE public.employee_openings ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN CREATE POLICY fin_read   ON public.employee_openings FOR SELECT TO authenticated USING (is_fin()); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE POLICY fin_insert ON public.employee_openings FOR INSERT TO authenticated WITH CHECK (is_fin()); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE POLICY fin_update ON public.employee_openings FOR UPDATE TO authenticated USING (is_fin()) WITH CHECK (is_fin()); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON public.employee_openings TO authenticated;
REVOKE DELETE ON public.employee_openings FROM authenticated;
REVOKE ALL ON public.employee_openings FROM anon;
DO $$ BEGIN
  CREATE TRIGGER set_updated BEFORE UPDATE ON public.employee_openings FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.employee_openings FOR EACH ROW EXECUTE FUNCTION public.tg_audit();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------- 2. advance recoveries ----------
CREATE TABLE IF NOT EXISTS public.advance_setoffs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id    uuid NOT NULL REFERENCES public.employees(id),
  advance_source text NOT NULL CHECK (advance_source IN ('txn', 'opening')),
  advance_id     uuid NOT NULL,                       -- transactions.id, or employees.id for the opening advance
  project_id     uuid REFERENCES public.projects(id), -- the site of the advance being recovered
  setoff_date    date NOT NULL,
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  payment_id     uuid REFERENCES public.transactions(id),   -- the wage payment it was recovered in (NULL = recovered on its own)
  note           text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  deleted_at timestamptz, deleted_by uuid, delete_reason text
);
CREATE INDEX IF NOT EXISTS advance_setoffs_emp_idx ON public.advance_setoffs (employee_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS advance_setoffs_adv_idx ON public.advance_setoffs (advance_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS advance_setoffs_pay_idx ON public.advance_setoffs (payment_id);
ALTER TABLE public.advance_setoffs ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY fin_read ON public.advance_setoffs FOR SELECT TO authenticated USING (is_fin());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT ON public.advance_setoffs TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.advance_setoffs FROM authenticated;
REVOKE ALL ON public.advance_setoffs FROM anon;
DO $$ BEGIN
  CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.advance_setoffs FOR EACH ROW EXECUTE FUNCTION public.tg_audit();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- every advance (cash advances + opening advances) with what is recovered and outstanding (accounts roles only)
CREATE OR REPLACE FUNCTION public.advance_lines(p_employee uuid DEFAULT NULL)
RETURNS TABLE (advance_source text, advance_id uuid, employee_id uuid, project_id uuid, adv_date date, ref text, amount numeric, recovered numeric, outstanding numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH adv AS (
    SELECT 'txn'::text src, t.id, t.employee_id, t.project_id, t.txn_date d, t.txn_no ref, t.amount, t.created_at ca
      FROM transactions t
     WHERE t.category = 'labour_advance' AND NOT t.is_void AND t.deleted_at IS NULL AND (p_employee IS NULL OR t.employee_id = p_employee)
    UNION ALL
    SELECT 'opening', o.employee_id, o.employee_id, NULL::uuid, o.opening_date, 'Opening advance', o.opening_advance, o.created_at
      FROM employee_openings o JOIN employees e ON e.id = o.employee_id
     WHERE o.opening_advance > 0 AND e.deleted_at IS NULL AND (p_employee IS NULL OR o.employee_id = p_employee)
  ), rec AS (
    SELECT s.advance_id, sum(s.amount) r FROM advance_setoffs s WHERE s.deleted_at IS NULL AND (p_employee IS NULL OR s.employee_id = p_employee) GROUP BY s.advance_id
  )
  SELECT a.src, a.id, a.employee_id, a.project_id, a.d, a.ref, a.amount, coalesce(r.r, 0), a.amount - coalesce(r.r, 0)
    FROM adv a LEFT JOIN rec r ON r.advance_id = a.id
   WHERE is_fin()
   ORDER BY a.employee_id, a.d, a.ca
$$;

CREATE OR REPLACE VIEW public.v_advances WITH (security_invoker = true) AS
SELECT l.advance_source, l.advance_id, l.employee_id, e.code AS employee_code, e.name AS employee_name, e.team_id,
       l.project_id, p.code AS project_code, p.name AS project_name, l.adv_date, l.ref, l.amount, l.recovered, l.outstanding
FROM public.advance_lines(NULL) l
JOIN public.employees e ON e.id = l.employee_id
LEFT JOIN public.projects p ON p.id = l.project_id
WHERE public.is_fin();
GRANT SELECT ON public.v_advances TO authenticated;

CREATE OR REPLACE VIEW public.v_advance_setoffs WITH (security_invoker = true) AS
SELECT s.id, s.employee_id, e.code AS employee_code, e.name AS employee_name, s.advance_source, s.advance_id, s.project_id,
       p.code AS project_code, p.name AS project_name, s.setoff_date, s.amount, s.payment_id, t.txn_no AS payment_no, s.note, s.created_at
FROM public.advance_setoffs s
JOIN public.employees e ON e.id = s.employee_id
LEFT JOIN public.projects p ON p.id = s.project_id
LEFT JOIN public.transactions t ON t.id = s.payment_id
WHERE s.deleted_at IS NULL AND public.is_fin();
GRANT SELECT ON public.v_advance_setoffs TO authenticated;

-- set off p_amount against the worker's oldest outstanding advances (dated on or before p_date)
CREATE OR REPLACE FUNCTION public.recover_advance(p_employee uuid, p_amount numeric, p_date date, p_payment uuid, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE left_ numeric := round(coalesce(p_amount, 0), 2); a record; take numeric; avail numeric; wname text;
BEGIN
  IF left_ <= 0 THEN RETURN; END IF;
  SELECT coalesce(sum(outstanding), 0) INTO avail FROM advance_lines(p_employee) WHERE outstanding > 0 AND adv_date <= p_date;
  IF left_ > avail + 0.001 THEN
    SELECT name INTO wname FROM employees WHERE id = p_employee;
    RAISE EXCEPTION 'Recovery ₹% is more than the advance % still has to repay on that date (₹%).', left_, coalesce(wname, 'the worker'), avail;
  END IF;
  FOR a IN SELECT * FROM advance_lines(p_employee) WHERE outstanding > 0 AND adv_date <= p_date LOOP
    EXIT WHEN left_ <= 0;
    take := least(left_, a.outstanding);
    INSERT INTO advance_setoffs(employee_id, advance_source, advance_id, project_id, setoff_date, amount, payment_id, note)
    VALUES (p_employee, a.advance_source, a.advance_id, a.project_id, p_date, take, p_payment, nullif(trim(coalesce(p_note, '')), ''));
    left_ := left_ - take;
  END LOOP;
END $$;

-- recover an advance without paying cash (e.g. wages were already paid net of it, or it was settled earlier)
CREATE OR REPLACE FUNCTION public.record_advance_setoff(p_employee uuid, p_amount numeric, p_date date, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  IF coalesce(p_amount, 0) <= 0 THEN RAISE EXCEPTION 'Enter the amount recovered.'; END IF;
  IF p_date IS NULL OR p_date > current_date THEN RAISE EXCEPTION 'The recovery date cannot be empty or in the future.'; END IF;
  PERFORM recover_advance(p_employee, p_amount, p_date, NULL, p_note);
END $$;

-- undo a recovery entered by mistake (all rows recorded together)
CREATE OR REPLACE FUNCTION public.remove_advance_setoff(p_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s advance_setoffs;
BEGIN
  PERFORM require_fin();
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Give a reason.'; END IF;
  SELECT * INTO s FROM advance_setoffs WHERE id = p_id AND deleted_at IS NULL;
  IF s.id IS NULL THEN RAISE EXCEPTION 'Recovery not found.'; END IF;
  IF s.payment_id IS NOT NULL THEN RAISE EXCEPTION 'This recovery was made with wage payment %. Void that payment instead.', (SELECT txn_no FROM transactions WHERE id = s.payment_id); END IF;
  UPDATE advance_setoffs SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = p_reason
   WHERE deleted_at IS NULL AND payment_id IS NULL AND employee_id = s.employee_id AND setoff_date = s.setoff_date AND created_at = s.created_at;
END $$;

-- a voided wage payment takes its recoveries with it (and brings them back if un-voided);
-- an advance that has recoveries cannot be voided until they are removed
CREATE OR REPLACE FUNCTION public.tg_advance_links()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE dead_old boolean := OLD.is_void OR OLD.deleted_at IS NOT NULL; dead_new boolean := NEW.is_void OR NEW.deleted_at IS NOT NULL; r numeric;
BEGIN
  IF dead_old = dead_new THEN RETURN NEW; END IF;
  IF NEW.category = 'wage_payment' THEN
    IF dead_new THEN
      UPDATE advance_setoffs SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = 'Wage payment voided'
       WHERE payment_id = NEW.id AND deleted_at IS NULL;
    ELSE
      UPDATE advance_setoffs SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
       WHERE payment_id = NEW.id AND delete_reason = 'Wage payment voided';
    END IF;
  ELSIF NEW.category = 'labour_advance' AND dead_new THEN
    SELECT sum(amount) INTO r FROM advance_setoffs WHERE advance_id = NEW.id AND deleted_at IS NULL;
    IF coalesce(r, 0) > 0 THEN
      RAISE EXCEPTION '₹% of advance % is already recovered from wages. Remove those recoveries (or void the wage payments they were made in) first.', r, NEW.txn_no;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  CREATE TRIGGER advance_links AFTER UPDATE OF is_void, deleted_at ON public.transactions FOR EACH ROW EXECUTE FUNCTION public.tg_advance_links();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- opening advance cannot drop below what is already recovered from it
CREATE OR REPLACE FUNCTION public.tg_emp_opening_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r numeric; d date;
BEGIN
  SELECT coalesce(sum(amount), 0), min(setoff_date) INTO r, d FROM advance_setoffs WHERE advance_id = NEW.employee_id AND advance_source = 'opening' AND deleted_at IS NULL;
  IF NEW.opening_advance < r THEN
    RAISE EXCEPTION '₹% of the opening advance is already recovered, so it cannot be less than that.', r;
  END IF;
  IF d IS NOT NULL AND NEW.opening_date > d THEN
    RAISE EXCEPTION 'The opening date cannot be after the first recovery from the opening advance (%).', to_char(d, 'DD Mon YYYY');
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  CREATE TRIGGER emp_opening_guard BEFORE UPDATE ON public.employee_openings FOR EACH ROW EXECUTE FUNCTION public.tg_emp_opening_guard();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- pay_wages: each line may carry "recover" = advance set off in this payment (wage payments only).
-- A line with only a recovery (no cash) is allowed.
CREATE OR REPLACE FUNCTION public.pay_wages(p_account uuid, p_date date, p_week_start date, p_mode text, p_reference text, p_team uuid, p_lines jsonb, p_kind text DEFAULT 'wage_payment')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid := gen_random_uuid(); l jsonb; n int := 0; tid uuid; amt numeric; rec numeric; d date := coalesce(p_date, current_date);
BEGIN
  PERFORM require_fin();
  IF p_kind NOT IN ('wage_payment', 'labour_advance') THEN RAISE EXCEPTION 'Invalid payment kind.'; END IF;
  FOR l IN SELECT * FROM jsonb_array_elements(coalesce(p_lines, '[]')) LOOP
    amt := coalesce(nullif(l->>'amount', '')::numeric, 0);
    rec := CASE WHEN p_kind = 'wage_payment' THEN coalesce(nullif(l->>'recover', '')::numeric, 0) ELSE 0 END;
    tid := NULL;
    IF amt > 0 THEN
      IF p_account IS NULL THEN RAISE EXCEPTION 'Choose the account the money is paid from.'; END IF;
      INSERT INTO transactions(txn_date, account_id, direction, category, amount, employee_id, team_id, week_start, mode, reference, description, batch_id, project_id)
      VALUES (d, p_account, 'out', p_kind::txn_category, amt, (l->>'employee_id')::uuid, p_team,
              p_week_start, coalesce(nullif(p_mode, ''), 'cash')::pay_mode, p_reference,
              CASE WHEN p_kind = 'wage_payment' THEN 'Wages' ELSE 'Advance' END || CASE WHEN p_week_start IS NOT NULL THEN ' — week of ' || to_char(p_week_start, 'DD Mon YYYY') ELSE '' END
                || CASE WHEN rec > 0 THEN ' (advance ₹' || rec || ' recovered)' ELSE '' END,
              b, nullif(l->>'project_id', '')::uuid)
      RETURNING id INTO tid;
      n := n + 1;
    END IF;
    IF rec > 0 THEN
      PERFORM recover_advance((l->>'employee_id')::uuid, rec, d, tid, CASE WHEN tid IS NULL THEN 'Recovered from wages (no cash paid)' END);
      n := n + 1;
    END IF;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Enter an amount for at least one worker.'; END IF;
  RETURN b;
END $$;

-- ---------- balances: opening balance in, advance tracking alongside (net balance unchanged) ----------
CREATE OR REPLACE VIEW public.v_labour_balances WITH (security_invoker = true) AS
SELECT e.id AS employee_id, e.code, e.name, e.team_id, tm.name AS team_name, e.staff_type, e.wage_type, e.active,
       (SELECT rate FROM employee_rates er WHERE er.employee_id = e.id AND er.effective_from <= current_date ORDER BY effective_from DESC LIMIT 1) AS current_rate,
       coalesce(w.days, 0) AS total_days,
       coalesce(w.earned, 0) AS earned,
       coalesce(adj.allow, 0) AS allowances,
       coalesce(adj.ded, 0) AS deductions,
       coalesce(tx.adv, 0) AS advances,
       coalesce(tx.paid, 0) AS paid,
       coalesce(op.opening_balance, 0) - coalesce(op.opening_advance, 0)
         + coalesce(w.earned, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) - coalesce(tx.adv, 0) - coalesce(tx.paid, 0) AS balance,
       coalesce(op.opening_balance, 0) AS opening_balance, coalesce(op.opening_advance, 0) AS opening_advance, op.opening_date,
       coalesce(op.opening_advance, 0) + coalesce(tx.adv, 0) AS advance_given,
       coalesce(so.rec, 0) AS advance_recovered,
       coalesce(op.opening_advance, 0) + coalesce(tx.adv, 0) - coalesce(so.rec, 0) AS advance_outstanding,
       -- wages still owed before taking any advance back = net balance + advance outstanding
       coalesce(op.opening_balance, 0) + coalesce(w.earned, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) - coalesce(tx.paid, 0) - coalesce(so.rec, 0) AS wages_due
FROM employees e
LEFT JOIN teams tm ON tm.id = e.team_id
LEFT JOIN employee_openings op ON op.employee_id = e.id
LEFT JOIN LATERAL (SELECT sum(day_value) AS days, sum(wage) AS earned FROM v_wage_lines WHERE employee_id = e.id) w ON true
LEFT JOIN LATERAL (
  SELECT sum(amount) FILTER (WHERE kind = 'allowance') AS allow, sum(amount) FILTER (WHERE kind = 'deduction') AS ded
  FROM wage_adjustments WHERE employee_id = e.id AND deleted_at IS NULL
) adj ON true
LEFT JOIN LATERAL (
  SELECT sum(amount) FILTER (WHERE category = 'labour_advance') AS adv, sum(amount) FILTER (WHERE category = 'wage_payment') AS paid
  FROM transactions WHERE employee_id = e.id AND NOT is_void AND deleted_at IS NULL
) tx ON true
LEFT JOIN LATERAL (SELECT sum(amount) AS rec FROM advance_setoffs WHERE employee_id = e.id AND deleted_at IS NULL) so ON true
WHERE e.deleted_at IS NULL AND public.is_fin();

-- weekly sheet: the opening balance is part of "previous balance" from its date on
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
    SELECT e.*, CASE WHEN op.opening_date <= we THEN op.opening_balance - op.opening_advance ELSE 0 END AS ob
    FROM employees e LEFT JOIN employee_openings op ON op.employee_id = e.id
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
    coalesce((SELECT sum(day_value) FROM wl WHERE wl.employee_id = e.id AND wl.work_date >= p_week_start AND (p_project IS NULL OR wl.project_id = p_project)), 0),
    coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id AND wl.work_date >= p_week_start AND (p_project IS NULL OR wl.project_id = p_project)), 0),
    coalesce(a.allow_w, 0), coalesce(a.ded_w, 0), coalesce(x.adv_w, 0), coalesce(x.paid_w, 0),
    e.ob + coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id AND wl.work_date < p_week_start), 0) + coalesce(a.net_before, 0) - coalesce(x.out_before, 0),
    e.ob + coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id), 0) + coalesce(a.net_before, 0) + coalesce(a.allow_w, 0) - coalesce(a.ded_w, 0)
      - coalesce(x.out_before, 0) - coalesce(x.adv_w, 0) - coalesce(x.paid_w, 0)
  FROM emp e
  LEFT JOIN teams t ON t.id = e.team_id
  LEFT JOIN adj a ON a.employee_id = e.id
  LEFT JOIN tx x ON x.employee_id = e.id
  JOIN agg ag ON ag.id = e.id
  ORDER BY t.name NULLS LAST, e.name;
END $$;

CREATE OR REPLACE FUNCTION public.table_label(p_table text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_table
    WHEN 'parties' THEN 'Party' WHEN 'teams' THEN 'Team' WHEN 'employees' THEN 'Worker' WHEN 'employee_rates' THEN 'Wage rate'
    WHEN 'machines' THEN 'Machine' WHEN 'projects' THEN 'Project' WHEN 'project_financials' THEN 'Contract value'
    WHEN 'project_variations' THEN 'Variation' WHEN 'money_accounts' THEN 'Account' WHEN 'transactions' THEN 'Entry'
    WHEN 'cash_counts' THEN 'Cash count' WHEN 'material_requests' THEN 'Indent' WHEN 'purchase_orders' THEN 'Purchase order'
    WHEN 'goods_receipts' THEN 'Goods receipt' WHEN 'work_orders' THEN 'Work order' WHEN 'bills' THEN 'Bill'
    WHEN 'attendance' THEN 'Attendance' WHEN 'wage_adjustments' THEN 'Wage adjustment' WHEN 'company_settings' THEN 'Settings'
    WHEN 'employee_private' THEN 'Worker private details' WHEN 'payment_allocations' THEN 'Payment allocation'
    WHEN 'sales_docs' THEN 'Sales document' WHEN 'sales_items' THEN 'Sales item' WHEN 'invoice_payments' THEN 'Invoice payment'
    WHEN 'expense_categories' THEN 'Expense category' WHEN 'job_types' THEN 'Job type' WHEN 'materials' THEN 'Material'
    WHEN 'advance_setoffs' THEN 'Advance recovery' WHEN 'employee_openings' THEN 'Worker opening balance'
    ELSE p_table END
$$;

REVOKE ALL ON FUNCTION public.advance_lines(uuid) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.advance_lines(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.recover_advance(uuid, numeric, date, uuid, text), public.tg_advance_links(),
  public.tg_emp_opening_guard(), public.tg_wage_adj_category(), public.transport_category() FROM anon, public, authenticated;
REVOKE ALL ON FUNCTION public.record_advance_setoff(uuid, numeric, date, text), public.remove_advance_setoff(uuid, text) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.record_advance_setoff(uuid, numeric, date, text), public.remove_advance_setoff(uuid, text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT SELECT ON public.v_labour_balances TO authenticated;

COMMIT;
