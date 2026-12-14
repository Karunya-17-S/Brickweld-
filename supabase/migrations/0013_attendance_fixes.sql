-- =====================================================================
-- 0013 — Attendance fixes (14 Dec 2026)
--  · Editing an entry by its id never adds a new row: the entry must still exist for that
--    worker and day, and it cannot be moved onto a site that already has that worker's entry.
--  · Site names (not only codes) in the day-rule messages.
-- Safe to run more than once (all or nothing).
-- =====================================================================
BEGIN;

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
      -- it must still exist and belong to this worker and day (never fall back to adding a row)
      IF NOT EXISTS (SELECT 1 FROM attendance WHERE id = target AND employee_id = v_emp AND work_date = v_date AND deleted_at IS NULL) THEN
        RAISE EXCEPTION 'This entry was changed or removed by someone else. Close the window and open the day again.' USING ERRCODE = 'P0001';
      END IF;
      -- moving it to a site that already has this worker's entry for the day would make two entries there
      IF EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = v_emp AND a.work_date = v_date AND a.project_id = v_proj AND a.deleted_at IS NULL AND a.id <> target) THEN
        RAISE EXCEPTION '% already has an entry at % on %. Edit that entry instead.',
          (SELECT name FROM employees WHERE id = v_emp), (SELECT coalesce(name, code) FROM projects WHERE id = v_proj), to_char(v_date, 'DD Mon');
      END IF;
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
      IF FOUND THEN upd := upd + 1; ELSE skip := skip + 1; END IF;   -- not found = nothing changed
    ELSE
      INSERT INTO attendance(employee_id, project_id, work_date, in_time, out_time, day_value, is_leave, notes)
      VALUES (v_emp, v_proj, v_date, v_in, v_out, dv, v_leave, v_notes);
      ins := ins + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('inserted', ins, 'updated', upd, 'skipped', skip);
END $$;

-- same day rules as before; messages now name the site, not only its code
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
         string_agg(DISTINCT coalesce(nullif(p.name, ''), p.code), ', ')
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

COMMIT;
