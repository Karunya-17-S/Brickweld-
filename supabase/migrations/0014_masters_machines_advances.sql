-- =====================================================================
-- 0014 — Fixes from the 16 Dec 2026 review
--  1. Expense categories, job types and materials get deleted_by / delete_reason / updated_at / updated_by
--     (deleting them failed: column "deleted_by" does not exist). Deletes and edits are now in the audit log.
--  2. Machine movement history: every change of "Currently at" is a row in machine_movements.
--  3. Wage payments and labour advances always carry a site (project): if none is given, the worker's
--     latest attendance site on or before the payment date is used; if there is none, saving stops
--     with a clear message. Old entries are not touched.
-- Safe to run more than once (all or nothing).
-- =====================================================================
BEGIN;

-- ---------- 1. small masters: same housekeeping columns as every other master ----------
ALTER TABLE public.expense_categories
  ADD COLUMN IF NOT EXISTS deleted_by uuid, ADD COLUMN IF NOT EXISTS delete_reason text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS updated_by uuid;
ALTER TABLE public.job_types
  ADD COLUMN IF NOT EXISTS deleted_by uuid, ADD COLUMN IF NOT EXISTS delete_reason text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS updated_by uuid;
ALTER TABLE public.materials
  ADD COLUMN IF NOT EXISTS deleted_by uuid, ADD COLUMN IF NOT EXISTS delete_reason text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS updated_by uuid;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['expense_categories', 'job_types', 'materials'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'set_updated' AND tgrelid = ('public.' || t)::regclass) THEN
      EXECUTE format('CREATE TRIGGER set_updated BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated()', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit' AND tgrelid = ('public.' || t)::regclass) THEN
      EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.tg_audit()', t);
    END IF;
  END LOOP;
END $$;

-- ---------- 2. machine movement history ----------
CREATE TABLE IF NOT EXISTS public.machine_movements (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_id uuid NOT NULL REFERENCES public.machines(id) ON DELETE CASCADE,
  project_id uuid REFERENCES public.projects(id),          -- NULL = yard / not assigned
  from_date  date NOT NULL,
  to_date    date,                                           -- NULL = still there
  note       text,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  CONSTRAINT mm_dates_chk CHECK (to_date IS NULL OR to_date >= from_date)
);
CREATE INDEX IF NOT EXISTS machine_movements_machine_idx ON public.machine_movements (machine_id, from_date DESC);
ALTER TABLE public.machine_movements ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY staff_read ON public.machine_movements FOR SELECT TO authenticated USING (is_staff());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT ON public.machine_movements TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.machine_movements FROM authenticated;
REVOKE ALL ON public.machine_movements FROM anon;

-- close the open stay and open a new one (used by the trigger and by move_machine)
CREATE OR REPLACE FUNCTION public.record_machine_move(p_machine uuid, p_project uuid, p_date date, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d date := coalesce(p_date, current_date); last_from date;
BEGIN
  SELECT max(from_date) INTO last_from FROM machine_movements WHERE machine_id = p_machine AND to_date IS NULL;
  IF last_from IS NOT NULL AND d < last_from THEN
    RAISE EXCEPTION 'The move date (%) is before the machine reached its current site (%).', to_char(d, 'DD Mon YYYY'), to_char(last_from, 'DD Mon YYYY');
  END IF;
  UPDATE machine_movements SET to_date = d WHERE machine_id = p_machine AND to_date IS NULL;
  INSERT INTO machine_movements(machine_id, project_id, from_date, note) VALUES (p_machine, p_project, d, nullif(trim(coalesce(p_note, '')), ''));
END $$;

-- any change of machines.project_id is recorded (dated today) unless move_machine already did it with its own date
CREATE OR REPLACE FUNCTION public.tg_machine_move()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF current_setting('app.machine_move', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' OR NEW.project_id IS DISTINCT FROM OLD.project_id THEN
    PERFORM record_machine_move(NEW.id, NEW.project_id, current_date, CASE WHEN TG_OP = 'INSERT' THEN 'Machine added' END);
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  CREATE TRIGGER machine_move AFTER INSERT OR UPDATE OF project_id ON public.machines FOR EACH ROW EXECUTE FUNCTION public.tg_machine_move();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Move a machine with the real date and a note (the form uses this).
CREATE OR REPLACE FUNCTION public.move_machine(p_machine uuid, p_project uuid, p_date date, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  IF NOT EXISTS (SELECT 1 FROM machines WHERE id = p_machine AND deleted_at IS NULL) THEN RAISE EXCEPTION 'Machine not found.'; END IF;
  IF p_date > current_date THEN RAISE EXCEPTION 'The move date cannot be in the future.'; END IF;
  PERFORM record_machine_move(p_machine, p_project, p_date, p_note);
  PERFORM set_config('app.machine_move', 'on', true);
  UPDATE machines SET project_id = p_project WHERE id = p_machine;      -- audited as usual
  PERFORM set_config('app.machine_move', 'off', true);
END $$;

-- where each machine is today = the start of its history (only for machines with no history yet)
INSERT INTO public.machine_movements(machine_id, project_id, from_date, note)
SELECT m.id, m.project_id, m.created_at::date, 'Location when history started'
FROM public.machines m
WHERE m.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.machine_movements x WHERE x.machine_id = m.id);

-- ---------- 3. wage payments / advances always belong to a site ----------
CREATE OR REPLACE FUNCTION public.tg_labour_txn_site()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE wname text;
BEGIN
  IF NEW.category NOT IN ('wage_payment', 'labour_advance') OR NEW.project_id IS NOT NULL THEN RETURN NEW; END IF;
  SELECT a.project_id INTO NEW.project_id FROM attendance a
   WHERE a.employee_id = NEW.employee_id AND a.deleted_at IS NULL AND a.work_date <= NEW.txn_date
   ORDER BY a.work_date DESC, a.day_value DESC LIMIT 1;
  IF NEW.project_id IS NULL THEN
    SELECT name INTO wname FROM employees WHERE id = NEW.employee_id;
    RAISE EXCEPTION 'Choose the site for % — they have no attendance yet to take it from.', coalesce(wname, 'this worker');
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  CREATE TRIGGER labour_txn_site BEFORE INSERT ON public.transactions FOR EACH ROW EXECUTE FUNCTION public.tg_labour_txn_site();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

REVOKE ALL ON FUNCTION public.record_machine_move(uuid, uuid, date, text), public.tg_machine_move(), public.tg_labour_txn_site() FROM anon, public, authenticated;
REVOKE ALL ON FUNCTION public.move_machine(uuid, uuid, date, text) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.move_machine(uuid, uuid, date, text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

COMMIT;
