-- =====================================================================
-- 0010 — client feedback 07 Dec 2026 (evening)
--  Indent status follows its purchase orders:
--    pending → approved → ordered → partial (part received) → received
--  closed = closed by hand (no more needed); rejected = refused.
--  Updated automatically whenever a linked PO is created, received,
--  cancelled or deleted. Safe to run more than once.
-- =====================================================================

ALTER TABLE public.material_requests DROP CONSTRAINT IF EXISTS material_requests_status_check;
ALTER TABLE public.material_requests ADD CONSTRAINT material_requests_status_check
  CHECK (status IN ('pending', 'approved', 'ordered', 'partial', 'received', 'closed', 'rejected'));

-- Work out an indent's status from its POs (cancelled / deleted POs don't count).
-- A closed or rejected indent is left as it is.
CREATE OR REPLACE FUNCTION public.recalc_request(p_req uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n_po int; n_done int; n_some int; cur text; nxt text; prev_sys text;
BEGIN
  IF p_req IS NULL THEN RETURN; END IF;
  SELECT status INTO cur FROM material_requests WHERE id = p_req AND deleted_at IS NULL;
  IF cur IS NULL OR cur IN ('closed', 'rejected') THEN RETURN; END IF;
  SELECT count(*), count(*) FILTER (WHERE status IN ('received', 'closed')), count(*) FILTER (WHERE status IN ('partial', 'received', 'closed'))
    INTO n_po, n_done, n_some
  FROM purchase_orders WHERE request_id = p_req AND deleted_at IS NULL AND status <> 'cancelled';
  nxt := CASE
    WHEN n_po = 0 THEN CASE WHEN cur IN ('ordered', 'partial', 'received') THEN 'approved' ELSE cur END
    WHEN n_done = n_po THEN 'received'
    WHEN n_some > 0 THEN 'partial'
    ELSE 'ordered' END;
  IF nxt IS DISTINCT FROM cur THEN
    prev_sys := current_setting('app.system', true);
    PERFORM set_config('app.system', 'on', true);          -- automatic step, not a user edit
    UPDATE material_requests SET status = nxt WHERE id = p_req;
    PERFORM set_config('app.system', coalesce(prev_sys, 'off'), true);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.tg_po_request_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN PERFORM recalc_request(NEW.request_id); END IF;
  IF TG_OP <> 'INSERT' AND OLD.request_id IS DISTINCT FROM NEW.request_id THEN PERFORM recalc_request(OLD.request_id); END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS po_request_status ON public.purchase_orders;
CREATE TRIGGER po_request_status AFTER INSERT OR UPDATE OF status, deleted_at, request_id ON public.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION public.tg_po_request_status();

-- Manual changes: approve / reject / close (no more needed) / reopen (status worked out again).
CREATE OR REPLACE FUNCTION public.set_request_status(p_id uuid, p_status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  IF p_status NOT IN ('pending', 'approved', 'rejected', 'closed', 'reopen') THEN RAISE EXCEPTION 'Invalid status.'; END IF;
  IF p_status = 'reopen' THEN
    UPDATE material_requests SET status = 'approved' WHERE id = p_id AND deleted_at IS NULL AND status IN ('closed', 'rejected');
    PERFORM recalc_request(p_id);
  ELSE
    UPDATE material_requests SET status = p_status WHERE id = p_id AND deleted_at IS NULL;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.recalc_request(uuid) FROM anon, authenticated, public;
REVOKE EXECUTE ON FUNCTION public.tg_po_request_status() FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION public.set_request_status(uuid, text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- Bring every existing indent up to date (e.g. "Ordered" ones whose goods have arrived).
SELECT public.recalc_request(id) FROM public.material_requests WHERE deleted_at IS NULL AND status IN ('approved', 'ordered', 'partial', 'received');
