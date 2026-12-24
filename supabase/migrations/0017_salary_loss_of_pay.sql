-- =====================================================================
-- 0017 — Office salary: days paid now drive loss of pay (24 Dec 2026 review)
--  Before: "Days paid" was only noted on the slip; the net was always salary − deductions,
--  so entering 28 of 30 days still gave the full salary.
--  Now:   loss of pay = monthly salary ÷ days in that month × days NOT paid (worked out by the app)
--         net         = monthly salary − loss of pay − other deductions
--  A full month paid still gives exactly the monthly salary (no ÷30 rounding).
--  Slips already saved keep their figures until they are saved again.
-- Safe to run more than once (all or nothing).
-- =====================================================================
BEGIN;

-- deductions (stored) = loss of pay + other deductions, so net = monthly_salary − deductions is unchanged
ALTER TABLE public.salary_slips ADD COLUMN IF NOT EXISTS lop_amount numeric(12,2) NOT NULL DEFAULT 0;
DO $$ BEGIN
  ALTER TABLE public.salary_slips ADD CONSTRAINT salary_lop_chk CHECK (lop_amount >= 0 AND lop_amount <= deductions);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- p_deductions = OTHER deductions only (loss of pay is worked out from days paid)
CREATE OR REPLACE FUNCTION public.save_salary_slip(p_employee uuid, p_month date, p_days_paid numeric, p_deductions numeric, p_deduction_note text, p_note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE e employees; m date := date_trunc('month', p_month)::date; sal numeric; dim int; v_id uuid; dp numeric; lop numeric; oth numeric := coalesce(p_deductions, 0);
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
  dp := coalesce(p_days_paid, dim);
  IF dp < 0 OR dp > dim OR dp * 2 <> round(dp * 2) THEN RAISE EXCEPTION 'Days paid must be between 0 and % (half days allowed).', dim; END IF;
  lop := round(sal * (dim - dp) / dim, 2);
  IF oth < 0 THEN RAISE EXCEPTION 'Deductions cannot be negative.'; END IF;
  IF lop + oth > sal THEN RAISE EXCEPTION 'Loss of pay (%) plus deductions (%) cannot be more than the salary (%).', lop, oth, sal; END IF;
  IF oth > 0 AND coalesce(trim(p_deduction_note), '') = '' THEN RAISE EXCEPTION 'Say what the deduction is for.'; END IF;

  SELECT id INTO v_id FROM salary_slips WHERE employee_id = e.id AND month = m AND deleted_at IS NULL;
  IF v_id IS NULL THEN
    INSERT INTO salary_slips (employee_id, month, project_id, monthly_salary, days_in_month, days_paid, lop_amount, deductions, deduction_note, source, note)
    VALUES (e.id, m, head_office_project(), sal, dim, dp, lop, lop + oth, nullif(trim(p_deduction_note), ''), 'slip', nullif(trim(p_note), ''))
    RETURNING id INTO v_id;
  ELSE
    UPDATE salary_slips SET monthly_salary = sal, days_in_month = dim, days_paid = dp, lop_amount = lop, deductions = lop + oth,
           deduction_note = nullif(trim(p_deduction_note), ''), source = 'slip', note = nullif(trim(p_note), ''),
           project_id = coalesce(project_id, head_office_project())
     WHERE id = v_id;
  END IF;
  RETURN v_id;
END $$;

-- a salary payment counts for the month it pays (not the day it was made), so "owed up to the end of
-- November" is right even when November's salary is paid on 3 December. The month is kept in week_start.
CREATE OR REPLACE FUNCTION public.pay_salary(p_account uuid, p_date date, p_month date, p_mode text, p_reference text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b uuid := gen_random_uuid(); l jsonb; n int := 0; tid uuid; amt numeric; rec numeric; d date := coalesce(p_date, current_date); e employees;
        m date := date_trunc('month', coalesce(p_month, p_date, current_date))::date;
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
      INSERT INTO transactions(txn_date, account_id, direction, category, amount, employee_id, mode, reference, description, batch_id, week_start)
      VALUES (d, p_account, 'out', 'salary_payment'::txn_category, amt, e.id, coalesce(nullif(p_mode, ''), 'cash')::pay_mode, nullif(p_reference, ''),
              'Salary — ' || to_char(m, 'Mon YYYY') || CASE WHEN rec > 0 THEN ' (advance ₹' || rec || ' recovered)' ELSE '' END, b, m)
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

-- salary payments already made: tag the month from their description ("Salary — Nov 2026"), else the payment month
SELECT set_config('app.system', 'on', true);
UPDATE public.transactions t
   SET week_start = coalesce(
         (SELECT to_date(m[1], 'Mon YYYY') FROM regexp_match(t.description, 'Salary — ([A-Z][a-z]{2} [0-9]{4})') AS m),
         date_trunc('month', t.txn_date)::date)
 WHERE t.category::text = 'salary_payment' AND t.week_start IS NULL;
SELECT set_config('app.system', 'off', true);

COMMIT;
