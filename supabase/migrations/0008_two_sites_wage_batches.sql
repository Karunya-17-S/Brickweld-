-- =====================================================================
-- 0008 — client feedback 03 Dec 2026
--  1. A worker can work at two sites on the same day (e.g. 1 + 0.5):
--     one attendance entry per worker, per site, per day. Leave / absent
--     stays a whole-day entry. Wages split by site automatically.
--  2. A team wage payment (batch) can be voided / deleted as one entry.
--  3. Dashboard "present today" counts workers, not entries.
-- Safe to run once on a live database; existing entries are unchanged.
-- =====================================================================

-- ---------- 1. attendance: one entry per worker, per site, per day ----------
DROP INDEX IF EXISTS public.attendance_emp_day_uq;
CREATE UNIQUE INDEX IF NOT EXISTS attendance_emp_day_site_uq
  ON public.attendance (employee_id, work_date, project_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS attendance_emp_day_idx ON public.attendance (employee_id, work_date) WHERE deleted_at IS NULL;

-- Day rules, checked on every save (any screen, any role):
--  · leave / absent (0) must be the only entry that day;
--  · present entries at different sites add up to at most 2 days.
CREATE OR REPLACE FUNCTION public.tg_attendance_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE other_sum numeric; other_zero int; other_present int; other_site text; wname text;
BEGIN
  IF NEW.is_leave THEN NEW.day_value := 0; END IF;
  IF NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Choose a valid project / site for this attendance.';
  END IF;
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;   -- removing an entry needs no day check

  SELECT coalesce(sum(a.day_value), 0), count(*) FILTER (WHERE a.day_value = 0), count(*) FILTER (WHERE a.day_value > 0),
         string_agg(DISTINCT p.code, ', ')
    INTO other_sum, other_zero, other_present, other_site
  FROM attendance a JOIN projects p ON p.id = a.project_id
  WHERE a.employee_id = NEW.employee_id AND a.work_date = NEW.work_date AND a.deleted_at IS NULL
    AND a.id IS DISTINCT FROM NEW.id;

  IF other_zero + other_present = 0 THEN RETURN NEW; END IF;
  SELECT name INTO wname FROM employees WHERE id = NEW.employee_id;
  IF NEW.day_value = 0 THEN
    RAISE EXCEPTION '% is already marked at % on %. Leave / absent is for the whole day — remove the other site entry first.',
      wname, other_site, to_char(NEW.work_date, 'DD Mon');
  END IF;
  IF other_zero > 0 THEN
    RAISE EXCEPTION '% is marked leave / absent at % on %. Change that entry first.', wname, other_site, to_char(NEW.work_date, 'DD Mon');
  END IF;
  IF other_sum + NEW.day_value > 2 THEN
    RAISE EXCEPTION '% already has % day at % on %. Total for one day cannot be more than 2.',
      wname, other_sum, other_site, to_char(NEW.work_date, 'DD Mon');
  END IF;
  RETURN NEW;
END $$;

-- Bulk save used by the grid, the phone view and "Mark all present".
-- Each row: {employee_id, project_id, work_date, in_time, out_time, day_value, is_leave, notes,
--            id?        → edit exactly that entry (may move it to another site),
--            replace_day? → make this the worker's only entry that day (Mark all present with overwrite)}
-- p_overwrite=false → skip a worker who already has ANY entry that day (keeps leave / other site).
-- Without id / replace_day, a present mark at a second site is ADDED (1 + 0.5), and a mark at a
-- site that already has an entry updates it. A present mark over a leave / absent entry replaces it.
CREATE OR REPLACE FUNCTION public.save_attendance(p_rows jsonb, p_overwrite boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r jsonb; dv numeric; ins int := 0; upd int := 0; skip int := 0;
  v_emp uuid; v_date date; v_proj uuid; v_leave boolean; v_in text; v_out text; v_notes text;
  target uuid; n_day int; n_zero int;
BEGIN
  PERFORM require_staff();
  FOR r IN SELECT * FROM jsonb_array_elements(coalesce(p_rows, '[]')) LOOP
    v_emp := (r->>'employee_id')::uuid; v_date := (r->>'work_date')::date; v_proj := (r->>'project_id')::uuid;
    v_leave := coalesce((r->>'is_leave')::boolean, false);
    v_in := nullif(r->>'in_time', ''); v_out := nullif(r->>'out_time', ''); v_notes := nullif(r->>'notes', '');
    dv := CASE WHEN v_leave THEN 0
               WHEN nullif(r->>'day_value', '') IS NOT NULL THEN (r->>'day_value')::numeric
               ELSE calc_day_value(v_in, v_out) END;
    target := NULL;

    -- lock the worker's entries for that day
    PERFORM 1 FROM attendance WHERE employee_id = v_emp AND work_date = v_date AND deleted_at IS NULL FOR UPDATE;
    SELECT count(*), count(*) FILTER (WHERE day_value = 0) INTO n_day, n_zero
      FROM attendance WHERE employee_id = v_emp AND work_date = v_date AND deleted_at IS NULL;

    IF nullif(r->>'id', '') IS NOT NULL THEN
      target := (r->>'id')::uuid;                                   -- edit that exact entry
    ELSE
      IF n_day > 0 AND NOT p_overwrite THEN skip := skip + 1; CONTINUE; END IF;
      IF coalesce((r->>'replace_day')::boolean, false) OR dv = 0 OR (n_zero > 0 AND n_zero = n_day) THEN
        -- whole-day mark: keep one entry (this site's if any), remove the others
        SELECT id INTO target FROM attendance WHERE employee_id = v_emp AND work_date = v_date AND deleted_at IS NULL
          ORDER BY (project_id = v_proj) DESC, created_at LIMIT 1;
        IF target IS NOT NULL AND (coalesce((r->>'replace_day')::boolean, false) OR n_zero = n_day) THEN
          UPDATE attendance SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = 'Replaced by a whole-day mark'
          WHERE employee_id = v_emp AND work_date = v_date AND deleted_at IS NULL AND id <> target;
        END IF;
      ELSE
        SELECT id INTO target FROM attendance WHERE employee_id = v_emp AND work_date = v_date AND project_id = v_proj AND deleted_at IS NULL;
      END IF;
    END IF;

    IF target IS NOT NULL THEN
      UPDATE attendance SET project_id = v_proj, in_time = v_in, out_time = v_out, day_value = dv, is_leave = v_leave, notes = v_notes
      WHERE id = target AND deleted_at IS NULL
        AND (project_id, coalesce(in_time, ''), coalesce(out_time, ''), day_value, is_leave, coalesce(notes, ''))
            IS DISTINCT FROM (v_proj, coalesce(v_in, ''), coalesce(v_out, ''), dv, v_leave, coalesce(v_notes, ''));
      IF FOUND THEN upd := upd + 1; ELSE skip := skip + 1; END IF;
    ELSE
      INSERT INTO attendance(employee_id, project_id, work_date, in_time, out_time, day_value, is_leave, notes)
      VALUES (v_emp, v_proj, v_date, v_in, v_out, dv, v_leave, v_notes);
      ins := ins + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('inserted', ins, 'updated', upd, 'skipped', skip);
END $$;

-- ---------- 2. team wage payment = one batch ----------
-- The cash book shows a batch as one line; these act on the whole batch at once.
CREATE OR REPLACE FUNCTION public.batch_action(p_batch uuid, p_action text, p_reason text DEFAULT NULL)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t record; n int := 0;
BEGIN
  PERFORM require_fin();
  IF p_action NOT IN ('void', 'unvoid', 'delete') THEN RAISE EXCEPTION 'Unknown action.'; END IF;
  IF p_action <> 'unvoid' AND coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Please give a reason.'; END IF;
  FOR t IN SELECT id, is_void FROM transactions
           WHERE batch_id = p_batch AND category IN ('wage_payment', 'labour_advance') AND deleted_at IS NULL LOOP
    IF p_action = 'void' AND NOT t.is_void THEN PERFORM void_record('transactions', t.id, p_reason); n := n + 1;
    ELSIF p_action = 'unvoid' AND t.is_void THEN PERFORM unvoid_record('transactions', t.id); n := n + 1;
    ELSIF p_action = 'delete' THEN PERFORM soft_delete('transactions', t.id, p_reason); n := n + 1;
    END IF;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Nothing to change in this payment.'; END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.batch_action(uuid, text, text) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.batch_action(uuid, text, text) TO authenticated;

-- ---------- 3. dashboards count workers, not entries ----------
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
               'due', coalesce(sum(balance) FILTER (WHERE balance > 0), 0),
               'advance_outstanding', coalesce(-sum(balance) FILTER (WHERE balance < 0), 0),
               'workers_due', count(*) FILTER (WHERE balance > 0)) FROM v_labour_balances),
    'labour_week', (SELECT jsonb_build_object(
               'days', coalesce(sum(day_value), 0), 'earned', coalesce(sum(wage), 0), 'workers', count(DISTINCT employee_id))
               FROM v_wage_lines WHERE work_date BETWEEN wk AND wk + 6),
    'today_attendance', (SELECT jsonb_build_object('present', count(DISTINCT employee_id) FILTER (WHERE day_value > 0), 'leave', count(DISTINCT employee_id) FILTER (WHERE is_leave))
               FROM attendance WHERE work_date = current_date AND deleted_at IS NULL),
    'receivables', (SELECT jsonb_build_object('total', coalesce(sum(receivable) FILTER (WHERE status <> 'completed' OR receivable > 0), 0),
               'contract', coalesce(sum(contract_value), 0), 'received', coalesce(sum(received), 0)) FROM v_project_summary WHERE kind = 'site'),
    'period_totals', (SELECT jsonb_build_object(
               'money_in',  coalesce(sum(amount) FILTER (WHERE direction = 'in'  AND category NOT IN ('transfer_in')), 0),
               'money_out', coalesce(sum(amount) FILTER (WHERE direction = 'out' AND category NOT IN ('transfer_out')), 0),
               'client_receipts', coalesce(sum(amount) FILTER (WHERE category = 'client_receipt'), 0),
               'md_investment', coalesce(sum(amount) FILTER (WHERE category = 'md_investment'), 0),
               'md_drawing', coalesce(sum(amount) FILTER (WHERE category = 'md_drawing'), 0))
               FROM transactions WHERE NOT is_void AND deleted_at IS NULL AND txn_date BETWEEN v_from AND v_to),
    'spend_by_category', coalesce((SELECT jsonb_agg(jsonb_build_object('label', label, 'amount', amt) ORDER BY amt DESC) FROM (
               SELECT CASE category
                        WHEN 'supplier_payment' THEN 'Suppliers' WHEN 'contractor_payment' THEN 'Contractors'
                        WHEN 'wage_payment' THEN 'Wages' WHEN 'labour_advance' THEN 'Labour advances'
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
    -- latest entries: a team wage payment (batch) is ONE line, like in the cash book
    'recent', coalesce((SELECT jsonb_agg(x) FROM (SELECT jsonb_build_object('id', id, 'txn_no', txn_no, 'date', txn_date, 'category', category,
               'direction', direction, 'amount', amount, 'account', account_name,
               'who', who, 'project', project_code, 'is_void', is_void) x
               FROM (
                 SELECT t.id, t.txn_no, t.txn_date, t.created_at, t.category, t.direction, t.amount, t.account_name,
                        coalesce(t.party_name, t.employee_name, t.team_name, t.expense_category, t.description) AS who, t.project_code, t.is_void
                 FROM v_transactions t
                 WHERE t.batch_id IS NULL OR t.category NOT IN ('wage_payment', 'labour_advance')
                    OR (SELECT count(*) FROM transactions b WHERE b.batch_id = t.batch_id AND b.deleted_at IS NULL) = 1
                 UNION ALL
                 SELECT (array_agg(t.id ORDER BY t.txn_no))[1], min(t.txn_no) || ' (+' || (count(*) - 1) || ')',
                        max(t.txn_date), max(t.created_at), min(t.category::text)::txn_category, min(t.direction::text)::txn_direction,
                        coalesce(sum(t.amount) FILTER (WHERE NOT t.is_void), sum(t.amount)), min(t.account_name),
                        CASE WHEN min(t.category::text) = 'wage_payment' THEN 'Wages' ELSE 'Advances' END || ' · ' || count(*) || ' workers'
                          || coalesce(' · ' || min(t.team_name), ''), NULL, bool_and(t.is_void)
                 FROM v_transactions t
                 WHERE t.batch_id IS NOT NULL AND t.category IN ('wage_payment', 'labour_advance')
                 GROUP BY t.batch_id HAVING count(*) > 1
               ) v ORDER BY txn_date DESC, created_at DESC LIMIT 8) z), '[]'),
    'alerts', jsonb_build_object(
               'grn_unbilled', (SELECT count(*) FROM goods_receipts g WHERE g.deleted_at IS NULL
                                 AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.grn_id = g.id AND b.deleted_at IS NULL AND NOT b.is_void)),
               'pending_indents', (SELECT count(*) FROM material_requests WHERE status = 'pending' AND deleted_at IS NULL),
               'open_pos', (SELECT count(*) FROM purchase_orders WHERE status IN ('issued', 'partial') AND deleted_at IS NULL),
               'overdue_bills', (SELECT count(*) FROM v_bill_balances WHERE status = 'overdue'),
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
            'profit', contract_value - total_cost,
            'margin', CASE WHEN contract_value > 0 THEN round((contract_value - total_cost) / contract_value * 100, 1) END,
            'cash_position', received - total_cost + bills_pending) x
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

CREATE OR REPLACE FUNCTION public.get_site_summary()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_staff();
  RETURN jsonb_build_object(
    'today_present', (SELECT count(DISTINCT employee_id) FROM attendance WHERE work_date = current_date AND day_value > 0 AND deleted_at IS NULL),
    'today_leave', (SELECT count(DISTINCT employee_id) FROM attendance WHERE work_date = current_date AND is_leave AND deleted_at IS NULL),
    'active_workers', (SELECT count(*) FROM employees WHERE active AND deleted_at IS NULL),
    'my_pending_indents', (SELECT count(*) FROM material_requests WHERE status = 'pending' AND deleted_at IS NULL AND created_by = auth.uid()),
    'open_pos', (SELECT count(*) FROM purchase_orders WHERE status IN ('issued', 'partial') AND deleted_at IS NULL));
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
