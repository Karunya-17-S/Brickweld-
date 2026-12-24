-- 0019 · an advance no longer asks for a site (24 Dec 2026)
-- The worker's site wages already carry their advances. An advance is quietly tagged with the site the worker
-- last worked at (only for the "advances by site" memo in the P&L); with no attendance yet it is simply saved
-- with no site. Safe to run more than once. Run in the Supabase SQL Editor ("Run without RLS").
BEGIN;
CREATE OR REPLACE FUNCTION public.tg_labour_txn_site()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.category::text <> 'labour_advance' OR NEW.project_id IS NOT NULL THEN RETURN NEW; END IF;
  SELECT a.project_id INTO NEW.project_id FROM attendance a
   WHERE a.employee_id = NEW.employee_id AND a.deleted_at IS NULL AND a.work_date <= NEW.txn_date
   ORDER BY a.work_date DESC, a.day_value DESC LIMIT 1;
  RETURN NEW;   -- no attendance yet → no site (allowed)
END $$;
REVOKE ALL ON FUNCTION public.tg_labour_txn_site() FROM anon, public, authenticated;
COMMIT;
