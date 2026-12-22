-- =====================================================================
-- 0016 — Fixes from the 22 Dec 2026 review
--  1. Office staff (paid a monthly salary) leave the labour wage run: they get monthly salary
--     slips (full salary − deductions) and "Pay salary" (a Salary payment in the cash book).
--     Their earlier attendance-based pay is carried into slips month by month, so the unpaid
--     salary in their balances (₹51,166.66 on 22 Dec) carries over exactly.
--  2. Daily labour: a "days for pay" correction per worker / site / week, on top of attendance
--     (the attendance marks stay as they are). Pay wages can take a deduction.
--  3. A wage payment no longer needs a site (an advance still takes one).
--  4. labour_position(as of a date): what a worker is owed at the end of a week, so both pay
--     routes offer the same amount for the same week.
--  6. CSV import of attendance and expenses: all rows or none, with line-by-line reasons.
--  7. Purchase / contractor bills: a round-off line after tax (default: to the whole rupee) and
--     "close with round-off" for a few paise left open. GST and taxable value never change.
--  8. Project "cost so far" now excludes GST, like the P&L (the GST-inclusive figure is kept
--     for the cash position).
-- Safe to run more than once (all or nothing). Existing bill totals are not changed.
-- =====================================================================

-- new kind of cash-book entry (kept outside the transaction: an enum value is added on its own)
ALTER TYPE public.txn_category ADD VALUE IF NOT EXISTS 'salary_payment';

BEGIN;

-- a salary payment is money out, and needs a staff member, like wages
ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS txn_direction_matches;
ALTER TABLE public.transactions ADD CONSTRAINT txn_direction_matches CHECK (
  (direction = 'in'  AND category::text IN ('client_receipt', 'md_investment', 'other_income', 'transfer_in')) OR
  (direction = 'out' AND category::text IN ('supplier_payment', 'contractor_payment', 'wage_payment', 'labour_advance', 'salary_payment', 'expense', 'md_drawing', 'transfer_out')));
ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS txn_required_links;
ALTER TABLE public.transactions ADD CONSTRAINT txn_required_links CHECK (
  (category::text NOT IN ('supplier_payment', 'contractor_payment') OR party_id IS NOT NULL) AND
  (category::text NOT IN ('wage_payment', 'labour_advance', 'salary_payment') OR employee_id IS NOT NULL) AND
  (category::text <> 'expense'                                OR expense_category_id IS NOT NULL) AND
  (category::text <> 'client_receipt'                         OR party_id IS NOT NULL OR project_id IS NOT NULL));

-- =====================================================================
-- 1. monthly salary slips
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.salary_slips (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id    uuid NOT NULL REFERENCES public.employees(id),
  month          date NOT NULL CHECK (month = date_trunc('month', month)::date),     -- first day of the month
  project_id     uuid REFERENCES public.projects(id),                                -- where the cost goes (head office)
  monthly_salary numeric(12,2) NOT NULL CHECK (monthly_salary >= 0),                 -- the full salary for the month
  days_in_month  int NOT NULL CHECK (days_in_month BETWEEN 28 AND 31),
  days_paid      numeric(4,1) NOT NULL CHECK (days_paid >= 0 AND days_paid <= 31),
  deductions     numeric(12,2) NOT NULL DEFAULT 0 CHECK (deductions >= 0),
  deduction_note text,
  net            numeric(12,2) GENERATED ALWAYS AS (monthly_salary - deductions) STORED,
  source         text NOT NULL DEFAULT 'slip' CHECK (source IN ('slip', 'attendance')),   -- attendance = carried from before
  note           text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  deleted_at timestamptz, deleted_by uuid, delete_reason text,
  CHECK (deductions <= monthly_salary)
);
CREATE UNIQUE INDEX IF NOT EXISTS salary_slips_uq ON public.salary_slips (employee_id, month) WHERE deleted_at IS NULL;
ALTER TABLE public.salary_slips ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN CREATE POLICY fin_read ON public.salary_slips FOR SELECT TO authenticated USING (is_fin()); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT ON public.salary_slips TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.salary_slips FROM authenticated;
REVOKE ALL ON public.salary_slips FROM anon;
DO $$ BEGIN CREATE TRIGGER set_updated BEFORE UPDATE ON public.salary_slips FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated(); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.salary_slips FOR EACH ROW EXECUTE FUNCTION public.tg_audit(); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- the head office project (cost centre for salaries)
CREATE OR REPLACE FUNCTION public.head_office_project()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM projects WHERE kind = 'office' AND deleted_at IS NULL ORDER BY created_at LIMIT 1
$$;

-- turn a worker's attendance-based pay into monthly slips (one per month), using the pay rule
-- the worker had at the time (daily: days × rate; monthly: days × salary ÷ divisor)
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
  RETURN k;
END $$;

-- carry every salaried staff member's attendance pay into slips (runs once: months already carried are skipped)
DO $$ DECLARE e record; BEGIN
  FOR e IN SELECT id FROM public.employees WHERE wage_type = 'monthly' AND deleted_at IS NULL LOOP
    PERFORM public.attendance_to_salary_slips(e.id);
  END LOOP;
END $$;

-- changing how a person is paid: daily → monthly carries their attendance pay into slips;
-- monthly → daily is refused once slips exist (it would count the same months twice)
CREATE OR REPLACE FUNCTION public.tg_emp_wage_type()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.wage_type IS NOT DISTINCT FROM OLD.wage_type THEN RETURN NEW; END IF;
  IF OLD.wage_type = 'daily' AND NEW.wage_type = 'monthly' THEN
    PERFORM attendance_to_salary_slips(NEW.id);      -- still reads the old (daily) rule from the table
  ELSIF OLD.wage_type = 'monthly' AND NEW.wage_type = 'daily'
        AND EXISTS (SELECT 1 FROM salary_slips WHERE employee_id = NEW.id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION '% has salary slips, so cannot be switched to daily wages. Add a new worker record for the daily-wage role.', NEW.name;
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN CREATE TRIGGER emp_wage_type BEFORE UPDATE OF wage_type ON public.employees FOR EACH ROW EXECUTE FUNCTION public.tg_emp_wage_type(); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- make / change the slip for a month: full monthly salary − deductions
CREATE OR REPLACE FUNCTION public.save_salary_slip(p_employee uuid, p_month date, p_days_paid numeric, p_deductions numeric, p_deduction_note text, p_note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE e employees; m date := date_trunc('month', p_month)::date; sal numeric; dim int; v_id uuid;
BEGIN
  PERFORM require_fin();
  SELECT * INTO e FROM employees WHERE id = p_employee AND deleted_at IS NULL;
  IF e.id IS NULL THEN RAISE EXCEPTION 'Staff member not found.'; END IF;
  IF e.wage_type <> 'monthly' THEN RAISE EXCEPTION '% is paid daily wages, not a monthly salary.', e.name; END IF;
  IF m > date_trunc('month', current_date)::date THEN RAISE EXCEPTION 'A salary slip cannot be made for a future month.'; END IF;
  dim := extract(day FROM (m + interval '1 month - 1 day'))::int;
  SELECT er.rate INTO sal FROM employee_rates er WHERE er.employee_id = e.id AND er.effective_from <= (m + interval '1 month - 1 day')::date
   ORDER BY er.effective_from DESC LIMIT 1;
  IF sal IS NULL THEN RAISE EXCEPTION 'Set the monthly salary for % first (Masters → Workers).', e.name; END IF;
  IF coalesce(p_days_paid, dim) < 0 OR coalesce(p_days_paid, dim) > dim THEN RAISE EXCEPTION 'Days paid must be between 0 and %.', dim; END IF;
  IF coalesce(p_deductions, 0) < 0 THEN RAISE EXCEPTION 'Deductions cannot be negative.'; END IF;
  IF coalesce(p_deductions, 0) > sal THEN RAISE EXCEPTION 'Deductions cannot be more than the salary (%).', sal; END IF;
  IF coalesce(p_deductions, 0) > 0 AND coalesce(trim(p_deduction_note), '') = '' THEN RAISE EXCEPTION 'Say what the deduction is for.'; END IF;

  SELECT id INTO v_id FROM salary_slips WHERE employee_id = e.id AND month = m AND deleted_at IS NULL;
  IF v_id IS NULL THEN
    INSERT INTO salary_slips (employee_id, month, project_id, monthly_salary, days_in_month, days_paid, deductions, deduction_note, source, note)
    VALUES (e.id, m, head_office_project(), sal, dim, coalesce(p_days_paid, dim), coalesce(p_deductions, 0), nullif(trim(p_deduction_note), ''), 'slip', nullif(trim(p_note), ''))
    RETURNING id INTO v_id;
  ELSE
    UPDATE salary_slips SET monthly_salary = sal, days_in_month = dim, days_paid = coalesce(p_days_paid, dim), deductions = coalesce(p_deductions, 0),
           deduction_note = nullif(trim(p_deduction_note), ''), source = 'slip', note = nullif(trim(p_note), ''),
           project_id = coalesce(project_id, head_office_project())
     WHERE id = v_id;
  END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.delete_salary_slip(p_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Give a reason.'; END IF;
  UPDATE salary_slips SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = p_reason WHERE id = p_id AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Salary slip not found.'; END IF;
END $$;

-- pay salary: a Salary payment in the cash book (no site; the slip carries the cost)
CREATE OR REPLACE FUNCTION public.pay_salary(p_account uuid, p_date date, p_month date, p_mode text, p_reference text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid := gen_random_uuid(); l jsonb; n int := 0; tid uuid; amt numeric; rec numeric; d date := coalesce(p_date, current_date); e employees;
BEGIN
  PERFORM require_fin();
  FOR l IN SELECT * FROM jsonb_array_elements(coalesce(p_lines, '[]')) LOOP
    SELECT * INTO e FROM employees WHERE id = (l->>'employee_id')::uuid AND deleted_at IS NULL;
    IF e.id IS NULL THEN RAISE EXCEPTION 'Staff member not found.'; END IF;
    IF e.wage_type <> 'monthly' THEN RAISE EXCEPTION '% is paid daily wages — use Pay wages.', e.name; END IF;
    amt := coalesce(nullif(l->>'amount', '')::numeric, 0);
    rec := coalesce(nullif(l->>'recover', '')::numeric, 0);
    tid := NULL;
    IF amt > 0 THEN
      IF p_account IS NULL THEN RAISE EXCEPTION 'Choose the account the salary is paid from.'; END IF;
      INSERT INTO transactions(txn_date, account_id, direction, category, amount, employee_id, mode, reference, description, batch_id)
      VALUES (d, p_account, 'out', 'salary_payment'::txn_category, amt, e.id, coalesce(nullif(p_mode, ''), 'cash')::pay_mode, nullif(p_reference, ''),
              'Salary' || CASE WHEN p_month IS NOT NULL THEN ' — ' || to_char(p_month, 'Mon YYYY') ELSE '' END
                || CASE WHEN rec > 0 THEN ' (advance ₹' || rec || ' recovered)' ELSE '' END, b)
      RETURNING id INTO tid;
      n := n + 1;
    END IF;
    IF rec > 0 THEN
      PERFORM recover_advance(e.id, rec, d, tid, CASE WHEN tid IS NULL THEN 'Recovered from salary (no cash paid)' END);
      n := n + 1;
    END IF;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Enter an amount for at least one person.'; END IF;
  RETURN b;
END $$;

-- a salary run paid together is voided / deleted together, like a team wage payment
CREATE OR REPLACE FUNCTION public.batch_action(p_batch uuid, p_action text, p_reason text DEFAULT NULL)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t record; n int := 0;
BEGIN
  PERFORM require_fin();
  IF p_action NOT IN ('void', 'unvoid', 'delete') THEN RAISE EXCEPTION 'Unknown action.'; END IF;
  IF p_action <> 'unvoid' AND coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Please give a reason.'; END IF;
  FOR t IN SELECT id, is_void FROM transactions
           WHERE batch_id = p_batch AND category::text IN ('wage_payment', 'labour_advance', 'salary_payment') AND deleted_at IS NULL LOOP
    IF p_action = 'void' AND NOT t.is_void THEN PERFORM void_record('transactions', t.id, p_reason); n := n + 1;
    ELSIF p_action = 'unvoid' AND t.is_void THEN PERFORM unvoid_record('transactions', t.id); n := n + 1;
    ELSIF p_action = 'delete' THEN PERFORM soft_delete('transactions', t.id, p_reason); n := n + 1;
    END IF;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Nothing to change in this payment.'; END IF;
  RETURN n;
END $$;

-- =====================================================================
-- 2. days for pay: a correction on top of attendance, per worker / site / week
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.wage_day_adjustments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.employees(id),
  project_id  uuid NOT NULL REFERENCES public.projects(id),
  week_start  date NOT NULL,
  work_date   date NOT NULL,                                     -- dated at the end of that week (or today)
  days        numeric(3,1) NOT NULL CHECK (days <> 0 AND abs(days) <= 14),
  reason      text NOT NULL CHECK (trim(reason) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  deleted_at timestamptz, deleted_by uuid, delete_reason text
);
CREATE INDEX IF NOT EXISTS wage_day_adj_idx ON public.wage_day_adjustments (employee_id, week_start) WHERE deleted_at IS NULL;
ALTER TABLE public.wage_day_adjustments ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN CREATE POLICY fin_read ON public.wage_day_adjustments FOR SELECT TO authenticated USING (is_fin()); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT ON public.wage_day_adjustments TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.wage_day_adjustments FROM authenticated;
REVOKE ALL ON public.wage_day_adjustments FROM anon;
DO $$ BEGIN CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.wage_day_adjustments FOR EACH ROW EXECUTE FUNCTION public.tg_audit(); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- set the days to pay a worker for one site in one week (attendance stays as marked; the difference is recorded with a reason)
CREATE OR REPLACE FUNCTION public.set_wage_days(p_employee uuid, p_week_start date, p_project uuid, p_days numeric, p_reason text)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE e employees; att numeric; adj numeric; delta numeric; we date := p_week_start + 6;
BEGIN
  PERFORM require_fin();
  SELECT * INTO e FROM employees WHERE id = p_employee AND deleted_at IS NULL;
  IF e.id IS NULL THEN RAISE EXCEPTION 'Worker not found.'; END IF;
  IF e.wage_type = 'monthly' THEN RAISE EXCEPTION '% is paid a monthly salary — use the salary slip.', e.name; END IF;
  IF p_project IS NULL OR NOT EXISTS (SELECT 1 FROM projects WHERE id = p_project AND deleted_at IS NULL) THEN RAISE EXCEPTION 'Choose the site.'; END IF;
  IF p_week_start > current_date THEN RAISE EXCEPTION 'This week has not started yet.'; END IF;
  IF p_days IS NULL OR p_days < 0 OR p_days > 14 OR p_days * 2 <> round(p_days * 2) THEN RAISE EXCEPTION 'Days must be between 0 and 14, in half days.'; END IF;
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Say why the days differ from attendance.'; END IF;
  SELECT coalesce(sum(day_value), 0) INTO att FROM attendance
   WHERE employee_id = e.id AND project_id = p_project AND work_date BETWEEN p_week_start AND we AND deleted_at IS NULL;
  SELECT coalesce(sum(days), 0) INTO adj FROM wage_day_adjustments
   WHERE employee_id = e.id AND project_id = p_project AND week_start = p_week_start AND deleted_at IS NULL;
  delta := p_days - att - adj;
  IF delta <> 0 THEN
    INSERT INTO wage_day_adjustments (employee_id, project_id, week_start, work_date, days, reason)
    VALUES (e.id, p_project, p_week_start, least(we, current_date), delta, trim(p_reason));
  END IF;
  RETURN delta;
END $$;

-- go back to the attendance days for that worker / site / week
CREATE OR REPLACE FUNCTION public.clear_wage_days(p_employee uuid, p_week_start date, p_project uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  UPDATE wage_day_adjustments SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = coalesce(nullif(trim(p_reason), ''), 'Back to attendance days')
   WHERE employee_id = p_employee AND week_start = p_week_start AND project_id = p_project AND deleted_at IS NULL;
END $$;

-- =====================================================================
-- views: wage lines (daily labour only, with day corrections), balances, project summary
-- =====================================================================
DROP VIEW IF EXISTS public.v_wage_lines CASCADE;   -- also drops v_labour_balances and v_project_summary (recreated below)

CREATE VIEW public.v_wage_lines WITH (security_invoker = true) AS
SELECT a.id, a.employee_id, a.project_id, a.work_date, a.day_value, a.is_leave, r.rate, round(r.rate, 2) AS daily_rate,
       round(a.day_value * r.rate, 2) AS wage
FROM attendance a
JOIN employees e ON e.id = a.employee_id
JOIN LATERAL (SELECT er.rate FROM employee_rates er WHERE er.employee_id = a.employee_id AND er.effective_from <= a.work_date ORDER BY er.effective_from DESC LIMIT 1) r ON true
WHERE a.deleted_at IS NULL AND e.wage_type <> 'monthly' AND public.is_fin()
UNION ALL
SELECT d.id, d.employee_id, d.project_id, d.work_date, d.days, false, r.rate, round(r.rate, 2), round(d.days * r.rate, 2)
FROM wage_day_adjustments d
JOIN employees e ON e.id = d.employee_id
JOIN LATERAL (SELECT er.rate FROM employee_rates er WHERE er.employee_id = d.employee_id AND er.effective_from <= d.work_date ORDER BY er.effective_from DESC LIMIT 1) r ON true
WHERE d.deleted_at IS NULL AND e.wage_type <> 'monthly' AND public.is_fin();

CREATE VIEW public.v_labour_balances WITH (security_invoker = true) AS
SELECT e.id AS employee_id, e.code, e.name, e.team_id, tm.name AS team_name, e.staff_type, e.wage_type, e.active,
       (SELECT rate FROM employee_rates er WHERE er.employee_id = e.id AND er.effective_from <= current_date ORDER BY effective_from DESC LIMIT 1) AS current_rate,
       coalesce(w.days, 0) + coalesce(sl.days, 0) AS total_days,
       coalesce(w.earned, 0) + coalesce(sl.net, 0) AS earned,
       coalesce(adj.allow, 0) AS allowances,
       coalesce(adj.ded, 0) AS deductions,
       coalesce(tx.adv, 0) AS advances,
       coalesce(tx.paid, 0) AS paid,
       coalesce(op.opening_balance, 0) - coalesce(op.opening_advance, 0)
         + coalesce(w.earned, 0) + coalesce(sl.net, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) - coalesce(tx.adv, 0) - coalesce(tx.paid, 0) AS balance,
       coalesce(op.opening_balance, 0) AS opening_balance, coalesce(op.opening_advance, 0) AS opening_advance, op.opening_date,
       coalesce(op.opening_advance, 0) + coalesce(tx.adv, 0) AS advance_given,
       coalesce(so.rec, 0) AS advance_recovered,
       coalesce(op.opening_advance, 0) + coalesce(tx.adv, 0) - coalesce(so.rec, 0) AS advance_outstanding,
       coalesce(op.opening_balance, 0) + coalesce(w.earned, 0) + coalesce(sl.net, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0)
         - coalesce(tx.paid, 0) - coalesce(so.rec, 0) AS wages_due
FROM employees e
LEFT JOIN teams tm ON tm.id = e.team_id
LEFT JOIN employee_openings op ON op.employee_id = e.id
LEFT JOIN LATERAL (SELECT sum(day_value) AS days, sum(wage) AS earned FROM v_wage_lines WHERE employee_id = e.id) w ON true
LEFT JOIN LATERAL (SELECT sum(days_paid) AS days, sum(net) AS net FROM salary_slips WHERE employee_id = e.id AND deleted_at IS NULL) sl ON true
LEFT JOIN LATERAL (
  SELECT sum(amount) FILTER (WHERE kind = 'allowance') AS allow, sum(amount) FILTER (WHERE kind = 'deduction') AS ded
  FROM wage_adjustments WHERE employee_id = e.id AND deleted_at IS NULL
) adj ON true
LEFT JOIN LATERAL (
  SELECT sum(amount) FILTER (WHERE category::text = 'labour_advance') AS adv,
         sum(amount) FILTER (WHERE category::text IN ('wage_payment', 'salary_payment')) AS paid
  FROM transactions WHERE employee_id = e.id AND NOT is_void AND deleted_at IS NULL
) tx ON true
LEFT JOIN LATERAL (SELECT sum(amount) AS rec FROM advance_setoffs WHERE employee_id = e.id AND deleted_at IS NULL) so ON true
WHERE e.deleted_at IS NULL AND public.is_fin();

-- what each worker is owed AS AT a date (end of the week being paid). Payments count for the week
-- they were made for; a recovery made with a payment counts with that payment.
CREATE OR REPLACE FUNCTION public.labour_position(p_as_of date)
RETURNS TABLE (employee_id uuid, net numeric, advance_outstanding numeric, wages_due numeric, overpaid numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
BEGIN
  PERFORM require_fin();
  RETURN QUERY
  WITH e AS (SELECT id FROM employees WHERE deleted_at IS NULL),
  op AS (SELECT o.employee_id, o.opening_balance ob, o.opening_advance oa FROM employee_openings o WHERE o.opening_date <= p_as_of),
  w AS (SELECT v.employee_id, sum(v.wage) s FROM v_wage_lines v WHERE v.work_date <= p_as_of GROUP BY 1),
  sl AS (SELECT s.employee_id, sum(s.net) s FROM salary_slips s WHERE s.deleted_at IS NULL AND s.month <= p_as_of GROUP BY 1),
  aj AS (SELECT a.employee_id, sum(CASE WHEN a.kind = 'allowance' THEN a.amount ELSE -a.amount END) s FROM wage_adjustments a
          WHERE a.deleted_at IS NULL AND a.adj_date <= p_as_of GROUP BY 1),
  tx AS (SELECT t.employee_id,
            sum(t.amount) FILTER (WHERE t.category::text = 'labour_advance' AND t.txn_date <= p_as_of) adv,
            sum(t.amount) FILTER (WHERE t.category::text IN ('wage_payment', 'salary_payment') AND coalesce(t.week_start, t.txn_date) <= p_as_of) paid
          FROM transactions t WHERE NOT t.is_void AND t.deleted_at IS NULL AND t.employee_id IS NOT NULL GROUP BY 1),
  so AS (SELECT s.employee_id, sum(s.amount) s FROM advance_setoffs s LEFT JOIN transactions t ON t.id = s.payment_id
          WHERE s.deleted_at IS NULL AND coalesce(t.week_start, t.txn_date, s.setoff_date) <= p_as_of GROUP BY 1),
  r AS (
    SELECT e.id,
      coalesce(op.ob, 0) - coalesce(op.oa, 0) + coalesce(w.s, 0) + coalesce(sl.s, 0) + coalesce(aj.s, 0) - coalesce(tx.adv, 0) - coalesce(tx.paid, 0) AS net,
      coalesce(op.oa, 0) + coalesce(tx.adv, 0) - coalesce(so.s, 0) AS ao
    FROM e LEFT JOIN op ON op.employee_id = e.id LEFT JOIN w ON w.employee_id = e.id LEFT JOIN sl ON sl.employee_id = e.id
    LEFT JOIN aj ON aj.employee_id = e.id LEFT JOIN tx ON tx.employee_id = e.id LEFT JOIN so ON so.employee_id = e.id
  )
  SELECT r.id, r.net, r.ao, r.net + r.ao, greatest(0, -(r.net + r.ao)) FROM r;
END $$;

-- weekly sheet: daily labour only; days = attendance + any "days for pay" correction (shown apart)
DROP FUNCTION IF EXISTS public.get_wage_sheet(date, uuid, uuid);
CREATE FUNCTION public.get_wage_sheet(p_week_start date, p_project uuid DEFAULT NULL, p_team uuid DEFAULT NULL)
RETURNS TABLE (
  employee_id uuid, code text, name text, team_id uuid, team_name text, wage_type text, rate numeric,
  days numeric[], day_projects text[], total_days numeric, earned numeric, allowances numeric, deductions numeric,
  advances numeric, paid numeric, prev_balance numeric, balance numeric, att_days numeric, adj_days numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE we date := p_week_start + 6;
BEGIN
  PERFORM require_fin();
  RETURN QUERY
  WITH emp AS (
    SELECT e.*, CASE WHEN op.opening_date <= we THEN op.opening_balance - op.opening_advance ELSE 0 END AS ob
    FROM employees e LEFT JOIN employee_openings op ON op.employee_id = e.id
    WHERE e.deleted_at IS NULL AND e.wage_type <> 'monthly'
      AND (p_team IS NULL OR e.team_id = p_team)
      AND (
        (p_project IS NULL AND (e.active OR EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.deleted_at IS NULL AND a.work_date BETWEEN p_week_start AND we)))
        OR (p_project IS NOT NULL AND (
              EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.project_id = p_project AND a.deleted_at IS NULL AND a.work_date BETWEEN p_week_start AND we)
           OR EXISTS (SELECT 1 FROM wage_day_adjustments d WHERE d.employee_id = e.id AND d.project_id = p_project AND d.deleted_at IS NULL AND d.week_start = p_week_start)))
      )
  ),
  wl AS (
    SELECT a.employee_id, a.work_date, a.day_value, a.project_id, false AS is_adj,
           round(a.day_value * r.rate, 2) AS wage
    FROM attendance a JOIN emp e ON e.id = a.employee_id
    LEFT JOIN LATERAL (SELECT er.rate FROM employee_rates er WHERE er.employee_id = a.employee_id AND er.effective_from <= a.work_date ORDER BY er.effective_from DESC LIMIT 1) r ON true
    WHERE a.deleted_at IS NULL AND a.work_date <= we
    UNION ALL
    SELECT d.employee_id, d.work_date, d.days, d.project_id, true, round(d.days * r.rate, 2)
    FROM wage_day_adjustments d JOIN emp e ON e.id = d.employee_id
    LEFT JOIN LATERAL (SELECT er.rate FROM employee_rates er WHERE er.employee_id = d.employee_id AND er.effective_from <= d.work_date ORDER BY er.effective_from DESC LIMIT 1) r ON true
    WHERE d.deleted_at IS NULL AND d.work_date <= we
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
      array_agg(coalesce((SELECT sum(w.day_value) FROM wl w WHERE w.employee_id = e.id AND NOT w.is_adj AND w.work_date = p_week_start + g
                          AND (p_project IS NULL OR w.project_id = p_project)), NULL) ORDER BY g) AS days,
      array_agg((SELECT string_agg(DISTINCT p.code, ',') FROM wl w JOIN projects p ON p.id = w.project_id WHERE w.employee_id = e.id AND NOT w.is_adj AND w.work_date = p_week_start + g) ORDER BY g) AS dproj
    FROM emp e CROSS JOIN generate_series(0, 6) g GROUP BY e.id
  ),
  wk AS (
    SELECT w.employee_id,
      sum(w.day_value) FILTER (WHERE NOT w.is_adj) AS att, sum(w.day_value) FILTER (WHERE w.is_adj) AS adjd, sum(w.wage) AS earned
    FROM wl w
    WHERE w.work_date >= p_week_start            -- a correction is always dated inside its own week
      AND (p_project IS NULL OR w.project_id = p_project)
    GROUP BY w.employee_id
  )
  SELECT e.id, e.code, e.name, e.team_id, t.name, e.wage_type,
    (SELECT er.rate FROM employee_rates er WHERE er.employee_id = e.id AND er.effective_from <= we ORDER BY er.effective_from DESC LIMIT 1),
    ag.days, ag.dproj,
    coalesce(k.att, 0) + coalesce(k.adjd, 0),
    coalesce(k.earned, 0),
    coalesce(a.allow_w, 0), coalesce(a.ded_w, 0), coalesce(x.adv_w, 0), coalesce(x.paid_w, 0),
    e.ob + coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id AND wl.work_date < p_week_start), 0) + coalesce(a.net_before, 0) - coalesce(x.out_before, 0),
    e.ob + coalesce((SELECT sum(wage) FROM wl WHERE wl.employee_id = e.id), 0) + coalesce(a.net_before, 0) + coalesce(a.allow_w, 0) - coalesce(a.ded_w, 0)
      - coalesce(x.out_before, 0) - coalesce(x.adv_w, 0) - coalesce(x.paid_w, 0),
    coalesce(k.att, 0), coalesce(k.adjd, 0)
  FROM emp e
  LEFT JOIN teams t ON t.id = e.team_id
  LEFT JOIN adj a ON a.employee_id = e.id
  LEFT JOIN tx x ON x.employee_id = e.id
  LEFT JOIN wk k ON k.employee_id = e.id
  JOIN agg ag ON ag.id = e.id
  ORDER BY t.name NULLS LAST, e.name;
END $$;

-- =====================================================================
-- 3. a wage payment carries no site; an advance still takes the worker's latest site
-- =====================================================================
CREATE OR REPLACE FUNCTION public.tg_labour_txn_site()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE wname text;
BEGIN
  IF NEW.category::text <> 'labour_advance' OR NEW.project_id IS NOT NULL THEN RETURN NEW; END IF;
  SELECT a.project_id INTO NEW.project_id FROM attendance a
   WHERE a.employee_id = NEW.employee_id AND a.deleted_at IS NULL AND a.work_date <= NEW.txn_date
   ORDER BY a.work_date DESC, a.day_value DESC LIMIT 1;
  IF NEW.project_id IS NULL THEN
    SELECT name INTO wname FROM employees WHERE id = NEW.employee_id;
    RAISE EXCEPTION 'Choose the site for this advance to % — they have no attendance yet to take it from.', coalesce(wname, 'this worker');
  END IF;
  RETURN NEW;
END $$;

-- pay_wages: optional site; a line may carry a deduction (saved on the wage sheet) and an advance recovery
CREATE OR REPLACE FUNCTION public.pay_wages(p_account uuid, p_date date, p_week_start date, p_mode text, p_reference text, p_team uuid, p_lines jsonb, p_kind text DEFAULT 'wage_payment')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid := gen_random_uuid(); l jsonb; n int := 0; tid uuid; amt numeric; rec numeric; ded numeric; d date := coalesce(p_date, current_date);
        e employees; ded_date date;
BEGIN
  PERFORM require_fin();
  IF p_kind NOT IN ('wage_payment', 'labour_advance') THEN RAISE EXCEPTION 'Invalid payment kind.'; END IF;
  FOR l IN SELECT * FROM jsonb_array_elements(coalesce(p_lines, '[]')) LOOP
    SELECT * INTO e FROM employees WHERE id = (l->>'employee_id')::uuid AND deleted_at IS NULL;
    IF e.id IS NULL THEN RAISE EXCEPTION 'Worker not found.'; END IF;
    IF p_kind = 'wage_payment' AND e.wage_type = 'monthly' THEN RAISE EXCEPTION '% is paid a monthly salary — use Pay salary.', e.name; END IF;
    amt := coalesce(nullif(l->>'amount', '')::numeric, 0);
    rec := CASE WHEN p_kind = 'wage_payment' THEN coalesce(nullif(l->>'recover', '')::numeric, 0) ELSE 0 END;
    ded := CASE WHEN p_kind = 'wage_payment' THEN coalesce(nullif(l->>'deduction', '')::numeric, 0) ELSE 0 END;
    IF amt < 0 OR rec < 0 OR ded < 0 THEN RAISE EXCEPTION 'Amounts cannot be negative.'; END IF;
    tid := NULL;
    IF ded > 0 THEN
      IF coalesce(trim(l->>'deduction_label'), '') = '' THEN RAISE EXCEPTION 'Say what the deduction for % is for.', e.name; END IF;
      ded_date := CASE WHEN p_week_start IS NOT NULL THEN least(p_week_start + 6, d) ELSE d END;
      INSERT INTO wage_adjustments(employee_id, adj_date, kind, label, amount, project_id)
      VALUES (e.id, ded_date, 'deduction', trim(l->>'deduction_label'), ded, nullif(l->>'project_id', '')::uuid);
      n := n + 1;
    END IF;
    IF amt > 0 THEN
      IF p_account IS NULL THEN RAISE EXCEPTION 'Choose the account the money is paid from.'; END IF;
      INSERT INTO transactions(txn_date, account_id, direction, category, amount, employee_id, team_id, week_start, mode, reference, description, batch_id, project_id)
      VALUES (d, p_account, 'out', p_kind::txn_category, amt, e.id, p_team,
              p_week_start, coalesce(nullif(p_mode, ''), 'cash')::pay_mode, p_reference,
              CASE WHEN p_kind = 'wage_payment' THEN 'Wages' ELSE 'Advance' END || CASE WHEN p_week_start IS NOT NULL THEN ' — week of ' || to_char(p_week_start, 'DD Mon YYYY') ELSE '' END
                || CASE WHEN rec > 0 THEN ' (advance ₹' || rec || ' recovered)' ELSE '' END
                || CASE WHEN ded > 0 THEN ' (deduction ₹' || ded || ')' ELSE '' END,
              b, nullif(l->>'project_id', '')::uuid)
      RETURNING id INTO tid;
      n := n + 1;
    END IF;
    IF rec > 0 THEN
      PERFORM recover_advance(e.id, rec, d, tid, CASE WHEN tid IS NULL THEN 'Recovered from wages (no cash paid)' END);
      n := n + 1;
    END IF;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Enter an amount for at least one worker.'; END IF;
  RETURN b;
END $$;

-- a voided salary payment takes its recovery back too (same rule as wage payments)
CREATE OR REPLACE FUNCTION public.tg_advance_links()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE dead_old boolean := OLD.is_void OR OLD.deleted_at IS NOT NULL; dead_new boolean := NEW.is_void OR NEW.deleted_at IS NOT NULL; r numeric;
BEGIN
  IF dead_old = dead_new THEN RETURN NEW; END IF;
  IF NEW.category::text IN ('wage_payment', 'salary_payment') THEN
    IF dead_new THEN
      UPDATE advance_setoffs SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = 'Wage payment voided'
       WHERE payment_id = NEW.id AND deleted_at IS NULL;
    ELSE
      UPDATE advance_setoffs SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
       WHERE payment_id = NEW.id AND delete_reason = 'Wage payment voided';
    END IF;
  ELSIF NEW.category::text = 'labour_advance' AND dead_new THEN
    SELECT sum(amount) INTO r FROM advance_setoffs WHERE advance_id = NEW.id AND deleted_at IS NULL;
    IF coalesce(r, 0) > 0 THEN
      RAISE EXCEPTION '₹% of advance % is already recovered from wages. Remove those recoveries (or void the wage payments they were made in) first.', r, NEW.txn_no;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- =====================================================================
-- 7. round-off on purchase and contractor bills (after tax; GST untouched)
-- =====================================================================
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS round_off numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS round_off_note text;
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS round_off_auto boolean;
UPDATE public.bills SET round_off_auto = false WHERE round_off_auto IS NULL;     -- bills that exist today keep their totals
ALTER TABLE public.bills ALTER COLUMN round_off_auto SET DEFAULT true;          -- new bills: round to the whole rupee
ALTER TABLE public.bills ALTER COLUMN round_off_auto SET NOT NULL;
DO $$ BEGIN ALTER TABLE public.bills ADD CONSTRAINT bills_round_off_chk CHECK (abs(round_off) <= 10); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- total = sub total + GST − retention − deductions + round off
CREATE OR REPLACE FUNCTION public.recalc_bill(p_bill uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE sub numeric; tx numeric; b bills; paid numeric; pre numeric; ro numeric;
BEGIN
  PERFORM set_config('app.system', 'on', true);
  SELECT coalesce(sum(amount), 0), coalesce(sum(tax), 0) INTO sub, tx FROM bill_items WHERE bill_id = p_bill;
  SELECT * INTO b FROM bills WHERE id = p_bill;
  IF b.bill_type = 'contractor' AND b.work_order_id IS NOT NULL THEN
    SELECT round((sub + tx) * w.retention_percent / 100, 2) INTO b.retention FROM work_orders w WHERE w.id = b.work_order_id;
  END IF;
  pre := sub + tx - coalesce(b.retention, 0) - b.other_deductions;
  IF pre < 0 THEN RAISE EXCEPTION 'Deductions cannot be more than the bill amount.'; END IF;
  ro := CASE WHEN b.round_off_auto THEN round(pre) - pre ELSE b.round_off END;
  IF pre + ro < 0 THEN ro := -pre; END IF;
  SELECT coalesce(sum(pa.amount), 0) INTO paid FROM payment_allocations pa JOIN transactions x ON x.id = pa.transaction_id
   WHERE pa.bill_id = p_bill AND NOT x.is_void AND x.deleted_at IS NULL;
  IF pre + ro < paid - 0.001 THEN
    RAISE EXCEPTION 'Bill total cannot go below the % already paid.', paid;
  END IF;
  UPDATE bills SET subtotal = sub, tax_amount = tx, retention = coalesce(b.retention, 0), round_off = ro, total = pre + ro
   WHERE id = p_bill;
  PERFORM set_config('app.system', 'off', true);
END $$;

-- set the round-off line by hand (NULL = back to "round to the whole rupee"); at most ₹10 either way
CREATE OR REPLACE FUNCTION public.set_bill_round_off(p_bill uuid, p_amount numeric, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  IF p_amount IS NOT NULL AND abs(p_amount) > 10 THEN RAISE EXCEPTION 'Round off can be at most ₹10 either way. A bigger difference is a discount or a deduction, not a round off.'; END IF;
  UPDATE bills SET round_off_auto = (p_amount IS NULL), round_off = coalesce(round(p_amount, 2), round_off), round_off_note = nullif(trim(coalesce(p_note, '')), '')
   WHERE id = p_bill AND deleted_at IS NULL AND NOT is_void;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bill not found, or it is void.'; END IF;
  PERFORM recalc_bill(p_bill);
END $$;

-- clear a few paise left open after payment (bank paid 8,870 against 8,870.77) without voiding the bill
CREATE OR REPLACE FUNCTION public.close_bill_round_off(p_bill uuid, p_reason text)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b bills; paid numeric; bal numeric;
BEGIN
  PERFORM require_fin();
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Give a reason.'; END IF;
  SELECT * INTO b FROM bills WHERE id = p_bill AND deleted_at IS NULL AND NOT is_void;
  IF b.id IS NULL THEN RAISE EXCEPTION 'Bill not found, or it is void.'; END IF;
  SELECT coalesce(sum(pa.amount), 0) INTO paid FROM payment_allocations pa JOIN transactions x ON x.id = pa.transaction_id
   WHERE pa.bill_id = p_bill AND NOT x.is_void AND x.deleted_at IS NULL;
  bal := b.total - paid;
  IF paid <= 0 THEN RAISE EXCEPTION 'Nothing is paid on this bill yet — close with round-off is only for a few paise left after payment.'; END IF;
  IF abs(bal) < 0.005 THEN RAISE EXCEPTION 'This bill has no balance to close.'; END IF;
  IF abs(bal) > 10 OR abs(b.round_off - bal) > 10 THEN RAISE EXCEPTION 'Only a balance of up to ₹10 can be closed with round-off. This bill has ₹% open.', bal; END IF;
  UPDATE bills SET round_off_auto = false, round_off = round_off - bal, round_off_note = 'Closed with round-off: ' || trim(p_reason) WHERE id = p_bill;
  PERFORM recalc_bill(p_bill);
  RETURN bal;
END $$;

-- bill form: "round_off" in the header = set by hand (empty = round to the whole rupee)
CREATE OR REPLACE FUNCTION public.save_bill_gst(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; t text := nullif(p_header->>'gst_type', ''); ro numeric;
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
  IF p_header ? 'round_off' THEN
    ro := nullif(p_header->>'round_off', '')::numeric;
    IF ro IS NOT NULL AND abs(ro) > 10 THEN RAISE EXCEPTION 'Round off can be at most ₹10 either way.'; END IF;
    PERFORM set_config('app.system', 'on', true);
    UPDATE bills SET round_off_auto = (ro IS NULL), round_off = coalesce(ro, round_off) WHERE id = v_id;
    PERFORM set_config('app.system', 'off', true);
    PERFORM recalc_bill(v_id);
  END IF;
  RETURN v_id;
END $$;

-- the bill view gains the GST type and the round-off line (columns added at the end)
CREATE OR REPLACE VIEW public.v_bill_balances WITH (security_invoker = true) AS
SELECT b.id, b.bill_no, b.bill_type, b.party_id, b.project_id, b.vendor_ref, b.bill_date, b.due_date, b.grn_id, b.work_order_id, b.description,
       b.subtotal, b.tax_amount, b.retention, b.other_deductions, b.total, b.is_void, b.void_reason, b.voided_at, b.voided_by,
       b.created_at, b.created_by, b.updated_at, b.updated_by, b.deleted_at, b.deleted_by, b.delete_reason,
       p.name AS party_name, pr.name AS project_name, pr.code AS project_code,
       w.wo_no, g.grn_no,
       coalesce(pd.paid, 0) AS paid,
       CASE WHEN b.is_void THEN 0 ELSE b.total - coalesce(pd.paid, 0) END AS balance,
       CASE
         WHEN b.is_void THEN 'void'
         WHEN b.total - coalesce(pd.paid, 0) <= 0.001 THEN 'paid'
         WHEN b.due_date IS NOT NULL AND b.due_date < current_date THEN 'overdue'
         WHEN coalesce(pd.paid, 0) > 0 THEN 'partial'
         ELSE 'unpaid'
       END AS status,
       b.gst_type, b.round_off, b.round_off_note, b.round_off_auto
FROM bills b
JOIN parties p ON p.id = b.party_id
JOIN projects pr ON pr.id = b.project_id
LEFT JOIN work_orders w ON w.id = b.work_order_id
LEFT JOIN goods_receipts g ON g.id = b.grn_id
LEFT JOIN LATERAL (
  SELECT sum(pa.amount) AS paid FROM payment_allocations pa JOIN transactions t ON t.id = pa.transaction_id
  WHERE pa.bill_id = b.id AND NOT t.is_void AND t.deleted_at IS NULL
) pd ON true
WHERE b.deleted_at IS NULL;

-- =====================================================================
-- 8. project summary on the same basis as the P&L (excluding GST); salaries in head office labour
-- =====================================================================
CREATE VIEW public.v_project_summary WITH (security_invoker = true) AS
SELECT pr.id, pr.code, pr.name, pr.kind, pr.status, pr.progress, pr.start_date, pr.end_date, pr.client_id, c.name AS client_name,
       coalesce(f.contract_value, 0) AS base_contract,
       coalesce(v.approved, 0) AS variations,
       coalesce(f.contract_value, 0) + coalesce(v.approved, 0) AS contract_value,
       coalesce(rc.received, 0) AS received,
       greatest(coalesce(f.contract_value, 0) + coalesce(v.approved, 0) - coalesce(rc.received, 0), 0) AS receivable,
       coalesce(bm.material, 0) AS material_cost,
       coalesce(bm.contractor, 0) AS contractor_cost,
       coalesce(lb.labour, 0) + coalesce(sl.net, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) AS labour_cost,
       coalesce(ex.expenses, 0) - coalesce(ex.gst, 0) AS other_expenses,
       coalesce(bm.material, 0) + coalesce(bm.contractor, 0) + coalesce(lb.labour, 0) + coalesce(sl.net, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0)
         + coalesce(ex.expenses, 0) - coalesce(ex.gst, 0) AS total_cost,
       coalesce(bm.pending, 0) AS bills_pending,
       coalesce(lb.days, 0) AS labour_days,
       coalesce(si.invoiced, 0) AS invoiced,
       coalesce(si.taxable, 0) AS invoiced_taxable,
       coalesce(si.balance, 0) AS invoice_balance,
       coalesce(bm.gst, 0) + coalesce(bm.round_off, 0) + coalesce(ex.gst, 0) AS gst_on_costs,
       -- what the costs come to with GST (cash basis for the cash position)
       coalesce(bm.material, 0) + coalesce(bm.contractor, 0) + coalesce(bm.gst, 0) + coalesce(bm.round_off, 0)
         + coalesce(lb.labour, 0) + coalesce(sl.net, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) + coalesce(ex.expenses, 0) AS total_cost_incl_gst
FROM projects pr
LEFT JOIN parties c ON c.id = pr.client_id
LEFT JOIN project_financials f ON f.project_id = pr.id
LEFT JOIN LATERAL (SELECT sum(amount) AS approved FROM project_variations WHERE project_id = pr.id AND status = 'approved' AND deleted_at IS NULL) v ON true
LEFT JOIN LATERAL (SELECT sum(amount) AS received FROM v_project_receipts WHERE project_id = pr.id) rc ON true
LEFT JOIN LATERAL (
  SELECT sum(subtotal - other_deductions) FILTER (WHERE bill_type = 'supplier') AS material,
         sum(subtotal - other_deductions) FILTER (WHERE bill_type = 'contractor') AS contractor,
         sum(tax_amount) AS gst, sum(round_off) AS round_off,
         sum(balance) AS pending
  FROM v_bill_balances WHERE project_id = pr.id AND NOT is_void
) bm ON true
LEFT JOIN LATERAL (SELECT sum(wage) AS labour, sum(day_value) AS days FROM v_wage_lines WHERE project_id = pr.id) lb ON true
LEFT JOIN LATERAL (SELECT sum(net) AS net FROM salary_slips WHERE project_id = pr.id AND deleted_at IS NULL) sl ON true
LEFT JOIN LATERAL (
  SELECT sum(amount) FILTER (WHERE kind = 'allowance') AS allow, sum(amount) FILTER (WHERE kind = 'deduction') AS ded
  FROM wage_adjustments WHERE project_id = pr.id AND deleted_at IS NULL
) adj ON true
LEFT JOIN LATERAL (
  SELECT sum(t.amount) AS expenses,
         sum((SELECT coalesce(sum(i.tax), 0) FROM expense_items i WHERE i.transaction_id = t.id)) AS gst
  FROM transactions t WHERE t.project_id = pr.id AND t.category = 'expense' AND NOT t.is_void AND t.deleted_at IS NULL
) ex ON true
LEFT JOIN LATERAL (
  SELECT sum(total) AS invoiced, sum(subtotal) AS taxable, sum(balance_due) AS balance
  FROM v_sales_docs WHERE project_id = pr.id AND doc_type = 'invoice' AND NOT is_void AND status <> 'draft'
) si ON true
WHERE pr.deleted_at IS NULL AND public.is_fin();

GRANT SELECT ON public.v_wage_lines, public.v_labour_balances, public.v_project_summary, public.v_bill_balances TO authenticated;
REVOKE ALL ON public.v_wage_lines, public.v_labour_balances, public.v_project_summary FROM anon;

-- dashboard: cost on the P&L basis; cash position with GST; salary payments named; advances from the advance ledger
CREATE OR REPLACE FUNCTION public.get_dashboard(p_from date DEFAULT NULL, p_to date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_from date := coalesce(p_from, date_trunc('month', current_date)::date);
  v_to   date := coalesce(p_to, current_date);
  v_md   boolean := is_md();
  wk     date;
  s      company_settings;
  res    jsonb;
BEGIN
  PERFORM require_fin();
  SELECT * INTO s FROM company_settings WHERE id = 1;
  wk := current_date - ((extract(dow FROM current_date)::int - s.week_start + 7) % 7);

  res := jsonb_build_object(
    'role', CASE WHEN v_md THEN 'md' ELSE 'accountant' END,
    'period', jsonb_build_object('from', v_from, 'to', v_to),
    'week_start', wk,
    'accounts', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'type', type, 'balance', balance) ORDER BY type, name)
                          FROM v_account_balances WHERE active), '[]'),
    'cash', (SELECT jsonb_build_object(
               'bank', coalesce(sum(balance) FILTER (WHERE type = 'bank'), 0),
               'petty', coalesce(sum(balance) FILTER (WHERE type = 'petty_cash'), 0),
               'total', coalesce(sum(balance), 0)) FROM v_account_balances WHERE active),
    'payables', (SELECT jsonb_build_object(
               'supplier', coalesce(sum(payables) FILTER (WHERE type = 'supplier'), 0),
               'contractor', coalesce(sum(payables) FILTER (WHERE type = 'contractor'), 0),
               'overdue', coalesce(sum(overdue), 0),
               'retention', coalesce(sum(retention_held), 0),
               'advances_given', coalesce(sum(unused_credits), 0)) FROM v_party_balances),
    'labour', (SELECT jsonb_build_object(
               'due', coalesce(sum(balance) FILTER (WHERE balance > 0 AND wage_type <> 'monthly'), 0),
               'salary_due', coalesce(sum(balance) FILTER (WHERE balance > 0 AND wage_type = 'monthly'), 0),
               'advance_outstanding', coalesce(sum(advance_outstanding), 0),
               'workers_due', count(*) FILTER (WHERE balance > 0 AND wage_type <> 'monthly')) FROM v_labour_balances),
    'labour_week', (SELECT jsonb_build_object(
               'days', coalesce(sum(day_value), 0), 'earned', coalesce(sum(wage), 0), 'workers', count(DISTINCT employee_id))
               FROM v_wage_lines WHERE work_date BETWEEN wk AND wk + 6),
    'today_attendance', (SELECT jsonb_build_object('present', count(DISTINCT employee_id) FILTER (WHERE day_value > 0), 'leave', count(DISTINCT employee_id) FILTER (WHERE is_leave))
               FROM attendance WHERE work_date = current_date AND deleted_at IS NULL),
    'receivables', (SELECT jsonb_build_object(
               'total', coalesce(sum(receivables), 0),
               'overdue', coalesce(sum(overdue), 0),
               'current', coalesce(sum(receivables) - sum(overdue), 0),
               'unused_credits', coalesce(sum(unused_credits), 0),
               'customers_due', count(*) FILTER (WHERE receivables > 0.001),
               'contract', (SELECT coalesce(sum(contract_value), 0) FROM v_project_summary WHERE kind = 'site'),
               'received', (SELECT coalesce(sum(received), 0) FROM v_project_summary WHERE kind = 'site'))
               FROM v_customer_balances),
    'sales', (SELECT jsonb_build_object(
               'invoiced', coalesce(sum(total), 0), 'taxable', coalesce(sum(subtotal), 0), 'gst', coalesce(sum(tax_amount), 0), 'count', count(*))
               FROM sales_docs WHERE doc_type = 'invoice' AND deleted_at IS NULL AND NOT is_void AND status <> 'draft' AND doc_date BETWEEN v_from AND v_to),
    'top_receivables', coalesce((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object('id', id, 'name', name, 'receivables', receivables, 'overdue', overdue) x
               FROM v_customer_balances WHERE receivables > 0.001 ORDER BY receivables DESC LIMIT 6) z), '[]'),
    'period_totals', (SELECT jsonb_build_object(
               'money_in',  coalesce(sum(amount) FILTER (WHERE direction = 'in'  AND category NOT IN ('transfer_in')), 0),
               'money_out', coalesce(sum(amount) FILTER (WHERE direction = 'out' AND category NOT IN ('transfer_out')), 0),
               'client_receipts', coalesce(sum(amount) FILTER (WHERE category = 'client_receipt'), 0),
               'md_investment', coalesce(sum(amount) FILTER (WHERE category = 'md_investment'), 0),
               'md_drawing', coalesce(sum(amount) FILTER (WHERE category = 'md_drawing'), 0))
               FROM transactions WHERE NOT is_void AND deleted_at IS NULL AND txn_date BETWEEN v_from AND v_to),
    'spend_by_category', coalesce((SELECT jsonb_agg(jsonb_build_object('label', label, 'amount', amt) ORDER BY amt DESC) FROM (
               SELECT CASE category::text
                        WHEN 'supplier_payment' THEN 'Suppliers' WHEN 'contractor_payment' THEN 'Contractors'
                        WHEN 'wage_payment' THEN 'Wages' WHEN 'labour_advance' THEN 'Labour advances' WHEN 'salary_payment' THEN 'Salaries'
                        WHEN 'expense' THEN coalesce((SELECT name FROM expense_categories c WHERE c.id = t.expense_category_id), 'Expenses')
                        WHEN 'md_drawing' THEN 'MD drawings' END AS label, sum(amount) AS amt
               FROM transactions t WHERE direction = 'out' AND category <> 'transfer_out' AND NOT is_void AND deleted_at IS NULL
                 AND txn_date BETWEEN v_from AND v_to GROUP BY 1) z), '[]'),
    'cashflow', coalesce((SELECT jsonb_agg(jsonb_build_object('month', to_char(m, 'Mon YY'), 'in', coalesce(i, 0), 'out', coalesce(o, 0)) ORDER BY m) FROM (
               SELECT gs AS m,
                 (SELECT sum(amount) FROM transactions WHERE direction = 'in' AND category <> 'transfer_in' AND NOT is_void AND deleted_at IS NULL AND date_trunc('month', txn_date) = gs) i,
                 (SELECT sum(amount) FROM transactions WHERE direction = 'out' AND category <> 'transfer_out' AND NOT is_void AND deleted_at IS NULL AND date_trunc('month', txn_date) = gs) o
               FROM generate_series(date_trunc('month', current_date) - interval '5 months', date_trunc('month', current_date), interval '1 month') gs) z), '[]'),
    'top_payables', coalesce((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object('id', id, 'name', name, 'type', type, 'payables', payables, 'overdue', overdue) x
               FROM v_party_balances WHERE payables > 0 ORDER BY payables DESC LIMIT 6) z), '[]'),
    'recent', coalesce((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object('id', id, 'txn_no', txn_no, 'date', txn_date, 'category', category,
               'direction', direction, 'amount', amount, 'account', account_name,
               'who', who, 'project', project_code, 'is_void', is_void) x
               FROM (
                 SELECT t.id, t.txn_no, t.txn_date, t.created_at, t.category, t.direction, t.amount, t.account_name,
                        coalesce(t.party_name, t.employee_name, t.team_name, t.expense_category, t.description) AS who, t.project_code, t.is_void
                 FROM v_transactions t
                 WHERE t.batch_id IS NULL OR t.category::text NOT IN ('wage_payment', 'labour_advance', 'salary_payment')
                    OR (SELECT count(*) FROM transactions b WHERE b.batch_id = t.batch_id AND b.deleted_at IS NULL) = 1
                 UNION ALL
                 SELECT (array_agg(t.id ORDER BY t.txn_no))[1], min(t.txn_no) || ' (+' || (count(*) - 1) || ')',
                        max(t.txn_date), max(t.created_at), min(t.category::text)::txn_category, min(t.direction::text)::txn_direction,
                        coalesce(sum(t.amount) FILTER (WHERE NOT t.is_void), sum(t.amount)), min(t.account_name),
                        CASE min(t.category::text) WHEN 'wage_payment' THEN 'Wages' WHEN 'salary_payment' THEN 'Salaries' ELSE 'Advances' END
                          || ' · ' || count(*) || CASE WHEN min(t.category::text) = 'salary_payment' THEN ' staff' ELSE ' workers' END
                          || coalesce(' · ' || min(t.team_name), ''), NULL, bool_and(t.is_void)
                 FROM v_transactions t
                 WHERE t.batch_id IS NOT NULL AND t.category::text IN ('wage_payment', 'labour_advance', 'salary_payment')
                 GROUP BY t.batch_id HAVING count(*) > 1
               ) v ORDER BY txn_date DESC, created_at DESC LIMIT 8) z), '[]'),
    'alerts', jsonb_build_object(
               'grn_unbilled', (SELECT count(*) FROM goods_receipts g WHERE g.deleted_at IS NULL
                                 AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.grn_id = g.id AND b.deleted_at IS NULL AND NOT b.is_void)),
               'pending_indents', (SELECT count(*) FROM material_requests WHERE status = 'pending' AND deleted_at IS NULL),
               'open_pos', (SELECT count(*) FROM purchase_orders WHERE status IN ('issued', 'partial') AND deleted_at IS NULL),
               'overdue_bills', (SELECT count(*) FROM v_bill_balances WHERE status = 'overdue'),
               'overdue_invoices', (SELECT count(*) FROM v_sales_docs WHERE doc_type = 'invoice' AND display_status = 'overdue'),
               'draft_invoices', (SELECT count(*) FROM sales_docs WHERE doc_type = 'invoice' AND status = 'draft' AND deleted_at IS NULL AND NOT is_void),
               'low_petty', coalesce((SELECT jsonb_agg(jsonb_build_object('name', name, 'balance', balance)) FROM v_account_balances
                                       WHERE type = 'petty_cash' AND active AND balance < s.low_petty_cash_alert), '[]'),
               'cash_mismatch', (SELECT count(*) FROM cash_counts WHERE deleted_at IS NULL AND difference <> 0 AND count_date >= current_date - 30),
               'unread_notifications', (SELECT count(*) FROM notifications WHERE NOT is_read AND (recipient_role = my_role() OR recipient_id = auth.uid())))
  );

  IF v_md THEN
    res := res || jsonb_build_object(
      'projects', coalesce((SELECT jsonb_agg(x ORDER BY (x->>'contract_value')::numeric DESC) FROM (
          SELECT jsonb_build_object('id', id, 'code', code, 'name', name, 'status', status, 'progress', progress, 'client', client_name,
            'contract_value', contract_value, 'received', received, 'receivable', receivable, 'material', material_cost,
            'contractor', contractor_cost, 'labour', labour_cost, 'expenses', other_expenses, 'cost', total_cost,
            'invoiced', invoiced, 'invoice_balance', invoice_balance,
            'profit', contract_value - total_cost,
            'margin', CASE WHEN contract_value > 0 THEN round((contract_value - total_cost) / contract_value * 100, 1) END,
            'cash_position', received - total_cost_incl_gst + bills_pending) x
          FROM v_project_summary WHERE kind = 'site' AND status IN ('active', 'planning', 'on_hold')) z), '[]'),
      'office_cost', (SELECT coalesce(sum(total_cost), 0) FROM v_project_summary WHERE kind = 'office'),
      'company', (SELECT jsonb_build_object(
          'contract_value', coalesce(sum(contract_value), 0), 'cost', coalesce(sum(total_cost), 0),
          'profit', coalesce(sum(contract_value - total_cost), 0)) FROM v_project_summary WHERE kind = 'site' AND status <> 'completed')
    );
  ELSE
    res := res || jsonb_build_object(
      'overdue_bills', coalesce((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object('id', id, 'bill_no', bill_no, 'party', party_name, 'party_id', party_id,
          'due_date', due_date, 'balance', balance, 'bill_type', bill_type) x FROM v_bill_balances
          WHERE status IN ('overdue', 'unpaid', 'partial') ORDER BY due_date NULLS LAST, bill_date LIMIT 8) z), '[]'),
      'workers_due', coalesce((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object('id', employee_id, 'name', name, 'team', team_name, 'balance', balance) x
          FROM v_labour_balances WHERE balance > 0 ORDER BY balance DESC LIMIT 8) z), '[]')
    );
  END IF;
  RETURN res;
END $$;

-- =====================================================================
-- 6. CSV import — every row is checked; if any row is wrong nothing is saved
-- =====================================================================
CREATE OR REPLACE FUNCTION public.find_project(p_text text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE k int; v uuid;
BEGIN
  IF coalesce(trim(p_text), '') = '' THEN RETURN NULL; END IF;
  SELECT count(*), min(id::text)::uuid INTO k, v FROM projects WHERE deleted_at IS NULL AND lower(code) = lower(trim(p_text));
  IF k = 1 THEN RETURN v; END IF;
  SELECT count(*), min(id::text)::uuid INTO k, v FROM projects WHERE deleted_at IS NULL AND lower(name) = lower(trim(p_text));
  IF k = 1 THEN RETURN v; END IF;
  IF k > 1 THEN RAISE EXCEPTION 'more than one site is called "%" — use its code', trim(p_text); END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.import_attendance(p_rows jsonb, p_check_only boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r jsonb; ln text; errs text[] := '{}'; e employees; proj uuid; d date; dv numeric; st text; k int := 0; days numeric := 0;
        seen text[] := '{}'; key text; workers uuid[] := '{}';
BEGIN
  PERFORM require_staff();
  IF jsonb_array_length(coalesce(p_rows, '[]')) = 0 THEN RAISE EXCEPTION 'The file has no rows.'; END IF;
  IF jsonb_array_length(p_rows) > 5000 THEN RAISE EXCEPTION 'At most 5,000 rows in one import.'; END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    ln := 'Line ' || coalesce(r->>'line', '?') || ': ';
    BEGIN
      SELECT * INTO e FROM employees WHERE deleted_at IS NULL AND lower(code) = lower(trim(coalesce(r->>'worker_code', '')));
      IF e.id IS NULL THEN RAISE EXCEPTION 'worker code "%" is not in Masters → Workers', coalesce(r->>'worker_code', ''); END IF;
      BEGIN d := (r->>'date')::date; EXCEPTION WHEN others THEN RAISE EXCEPTION 'date "%" is not YYYY-MM-DD', coalesce(r->>'date', ''); END;
      IF d IS NULL OR (r->>'date') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION 'date "%" is not YYYY-MM-DD', coalesce(r->>'date', ''); END IF;
      IF d > current_date THEN RAISE EXCEPTION 'date % is in the future', d; END IF;
      proj := find_project(r->>'site');
      IF proj IS NULL THEN RAISE EXCEPTION 'site "%" is not in Projects', coalesce(r->>'site', ''); END IF;
      st := lower(trim(coalesce(r->>'status', '')));
      IF st IN ('l', 'leave') THEN st := 'leave'; ELSIF st IN ('a', 'absent') THEN st := 'absent'; ELSIF st IN ('', 'p', 'present') THEN st := 'present';
      ELSE RAISE EXCEPTION 'status "%" must be empty, leave or absent', r->>'status'; END IF;
      IF st = 'present' THEN
        BEGIN dv := nullif(trim(coalesce(r->>'day_value', '')), '')::numeric; EXCEPTION WHEN others THEN RAISE EXCEPTION 'day value "%" must be 0.5, 1 or 1.5', r->>'day_value'; END;
        IF dv IS NULL OR dv NOT IN (0.5, 1, 1.5) THEN RAISE EXCEPTION 'day value "%" must be 0.5, 1 or 1.5', coalesce(r->>'day_value', ''); END IF;
      ELSE dv := 0; END IF;
      key := e.id || '|' || d || '|' || proj;
      IF key = ANY(seen) THEN RAISE EXCEPTION '% on % at this site appears twice in the file', e.code, to_char(d, 'DD Mon YYYY'); END IF;
      seen := seen || key;
      IF EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.work_date = d AND a.project_id = proj AND a.deleted_at IS NULL) THEN
        RAISE EXCEPTION '% is already marked at this site on % — remove that entry first or leave this row out', e.code, to_char(d, 'DD Mon YYYY');
      END IF;
      -- the same day rules as marking by hand (leave/absent is for the whole day, at most 2 days in one day)
      INSERT INTO attendance (employee_id, project_id, work_date, day_value, is_leave, notes)
      VALUES (e.id, proj, d, dv, st = 'leave', 'Imported');
      k := k + 1; days := days + dv;
      IF NOT e.id = ANY(workers) THEN workers := workers || e.id; END IF;
    EXCEPTION WHEN others THEN
      errs := errs || (ln || SQLERRM);
    END;
  END LOOP;
  IF array_length(errs, 1) > 0 THEN
    RAISE EXCEPTION 'Nothing was imported. Fix these % line(s) and import again:%', array_length(errs, 1), E'\n' || array_to_string(errs[1:60], E'\n')
      || CASE WHEN array_length(errs, 1) > 60 THEN E'\n…and ' || (array_length(errs, 1) - 60) || ' more' ELSE '' END;
  END IF;
  IF p_check_only THEN RAISE EXCEPTION 'CHECK_OK:%:%:%', k, days, coalesce(array_length(workers, 1), 0); END IF;
  RETURN jsonb_build_object('rows', k, 'days', days, 'workers', coalesce(array_length(workers, 1), 0));
END $$;

CREATE OR REPLACE FUNCTION public.import_expenses(p_rows jsonb, p_check_only boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r jsonb; ln text; errs text[] := '{}'; k int := 0; tot numeric := 0; d date; cat uuid; proj uuid; acc uuid; md text; amt numeric; g numeric;
        gst text; ven text; bno text; key text; seen text[] := '{}'; cg text; v_id uuid;
BEGIN
  PERFORM require_fin();
  IF jsonb_array_length(coalesce(p_rows, '[]')) = 0 THEN RAISE EXCEPTION 'The file has no rows.'; END IF;
  IF jsonb_array_length(p_rows) > 2000 THEN RAISE EXCEPTION 'At most 2,000 rows in one import.'; END IF;
  SELECT upper(gstin) INTO cg FROM company_settings WHERE id = 1;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    ln := 'Line ' || coalesce(r->>'line', '?') || ': ';
    BEGIN
      IF coalesce(r->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$' THEN RAISE EXCEPTION 'date "%" is not YYYY-MM-DD', coalesce(r->>'date', ''); END IF;
      BEGIN d := (r->>'date')::date; EXCEPTION WHEN others THEN RAISE EXCEPTION 'date "%" is not a real date', r->>'date'; END;
      IF d > current_date THEN RAISE EXCEPTION 'date % is in the future', d; END IF;
      SELECT id INTO cat FROM expense_categories WHERE deleted_at IS NULL AND lower(name) = lower(trim(coalesce(r->>'category', ''))) LIMIT 1;
      IF cat IS NULL THEN RAISE EXCEPTION 'category "%" is not in Masters → Expense categories', coalesce(r->>'category', ''); END IF;
      proj := NULL;
      IF coalesce(trim(r->>'project'), '') <> '' THEN
        proj := find_project(r->>'project');
        IF proj IS NULL THEN RAISE EXCEPTION 'project "%" is not in Projects (leave it empty for company overhead)', r->>'project'; END IF;
      END IF;
      SELECT id INTO acc FROM money_accounts WHERE deleted_at IS NULL AND active AND lower(name) = lower(trim(coalesce(r->>'account', ''))) LIMIT 1;
      IF acc IS NULL THEN RAISE EXCEPTION 'paid-from account "%" is not in Masters → Accounts', coalesce(r->>'account', ''); END IF;
      md := lower(trim(coalesce(r->>'mode', '')));
      IF md = '' THEN md := 'cash'; END IF;
      IF md NOT IN ('cash', 'upi', 'neft', 'imps', 'rtgs', 'cheque', 'card', 'other') THEN RAISE EXCEPTION 'mode "%" must be cash, upi, neft, imps, rtgs, cheque, card or other', r->>'mode'; END IF;
      BEGIN amt := replace(trim(coalesce(r->>'amount', '')), ',', '')::numeric; EXCEPTION WHEN others THEN RAISE EXCEPTION 'amount "%" is not a number', r->>'amount'; END;
      IF amt IS NULL OR amt <= 0 THEN RAISE EXCEPTION 'amount must be more than zero'; END IF;
      IF round(amt, 2) <> amt THEN RAISE EXCEPTION 'amount % has more than 2 decimals', amt; END IF;
      BEGIN g := coalesce(nullif(trim(replace(coalesce(r->>'gst_rate', ''), '%', '')), ''), '0')::numeric; EXCEPTION WHEN others THEN RAISE EXCEPTION 'GST rate "%" is not a number', r->>'gst_rate'; END;
      IF g NOT IN (0, 5, 12, 18, 28) THEN RAISE EXCEPTION 'GST rate % must be 0, 5, 12, 18 or 28', g; END IF;
      gst := nullif(upper(trim(coalesce(r->>'gstin', ''))), '');
      IF gst IS NOT NULL AND gst !~ '^[0-9]{2}[A-Z0-9]{13}$' THEN RAISE EXCEPTION 'GSTIN "%" is not 15 characters', gst; END IF;
      IF g > 0 AND gst IS NULL THEN RAISE EXCEPTION 'GST % percent needs the vendor GSTIN (or set GST rate 0)', g; END IF;
      ven := nullif(trim(coalesce(r->>'vendor', '')), ''); bno := nullif(trim(coalesce(r->>'bill_no', '')), '');
      IF bno IS NOT NULL THEN
        key := lower(coalesce(ven, '')) || '|' || lower(bno);
        IF key = ANY(seen) THEN RAISE EXCEPTION 'bill no "%" from "%" appears twice in the file', bno, coalesce(ven, ''); END IF;
        seen := seen || key;
        IF EXISTS (SELECT 1 FROM transactions t LEFT JOIN expense_bills eb ON eb.transaction_id = t.id
                    WHERE t.category = 'expense' AND NOT t.is_void AND t.deleted_at IS NULL AND lower(t.reference) = lower(bno)
                      AND lower(coalesce(eb.vendor_name, '')) = lower(coalesce(ven, ''))) THEN
          RAISE EXCEPTION 'bill no "%" from "%" is already recorded', bno, coalesce(ven, '');
        END IF;
      END IF;
      v_id := save_expense(NULL,
        jsonb_build_object('txn_date', d, 'account_id', acc, 'expense_category_id', cat, 'project_id', proj, 'mode', md, 'reference', bno,
                           'description', nullif(trim(coalesce(r->>'note', '')), ''), 'vendor_name', ven, 'vendor_gstin', gst,
                           'gst_type', CASE WHEN gst IS NOT NULL AND cg IS NOT NULL AND left(gst, 2) <> left(cg, 2) THEN 'inter' ELSE 'intra' END),
        jsonb_build_array(jsonb_build_object('description', coalesce(nullif(trim(coalesce(r->>'note', '')), ''), (SELECT name FROM expense_categories WHERE id = cat)),
                                             'qty', 1, 'rate', amt, 'gst_percent', g)));
      k := k + 1; tot := tot + amt + round(amt * g / 100, 2);
    EXCEPTION WHEN others THEN
      errs := errs || (ln || SQLERRM);
    END;
  END LOOP;
  IF array_length(errs, 1) > 0 THEN
    RAISE EXCEPTION 'Nothing was imported. Fix these % line(s) and import again:%', array_length(errs, 1), E'\n' || array_to_string(errs[1:60], E'\n')
      || CASE WHEN array_length(errs, 1) > 60 THEN E'\n…and ' || (array_length(errs, 1) - 60) || ' more' ELSE '' END;
  END IF;
  IF p_check_only THEN RAISE EXCEPTION 'CHECK_OK:%:%', k, tot; END IF;
  RETURN jsonb_build_object('rows', k, 'total', tot);
END $$;

-- names for the audit log / MD notifications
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
    WHEN 'salary_slips' THEN 'Salary slip' WHEN 'wage_day_adjustments' THEN 'Days for pay'
    ELSE p_table END
$$;

REVOKE ALL ON FUNCTION public.attendance_to_salary_slips(uuid), public.tg_emp_wage_type(), public.head_office_project(), public.find_project(text)
  FROM anon, public, authenticated;
REVOKE ALL ON FUNCTION public.save_salary_slip(uuid, date, numeric, numeric, text, text), public.delete_salary_slip(uuid, text),
  public.pay_salary(uuid, date, date, text, text, jsonb), public.set_wage_days(uuid, date, uuid, numeric, text), public.clear_wage_days(uuid, date, uuid, text),
  public.labour_position(date), public.get_wage_sheet(date, uuid, uuid), public.set_bill_round_off(uuid, numeric, text), public.close_bill_round_off(uuid, text),
  public.import_attendance(jsonb, boolean), public.import_expenses(jsonb, boolean) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.save_salary_slip(uuid, date, numeric, numeric, text, text), public.delete_salary_slip(uuid, text),
  public.pay_salary(uuid, date, date, text, text, jsonb), public.set_wage_days(uuid, date, uuid, numeric, text), public.clear_wage_days(uuid, date, uuid, text),
  public.labour_position(date), public.get_wage_sheet(date, uuid, uuid), public.set_bill_round_off(uuid, numeric, text), public.close_bill_round_off(uuid, text),
  public.import_attendance(jsonb, boolean), public.import_expenses(jsonb, boolean) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

COMMIT;
