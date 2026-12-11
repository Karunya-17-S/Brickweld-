-- =====================================================================
-- 0012 — Signature on quotes, sales orders, invoices and receipts (11 Dec 2026)
--   company_settings: signature image + signatory name / designation.
--   Audit log records "signature changed" instead of the whole image.
-- Safe to run more than once (all or nothing).
-- =====================================================================
BEGIN;

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS signature_data  text,
  ADD COLUMN IF NOT EXISTS signatory_name  text,
  ADD COLUMN IF NOT EXISTS signatory_title text;
DO $$ BEGIN
  ALTER TABLE public.company_settings ADD CONSTRAINT cs_sign_chk CHECK (signature_data IS NULL OR length(signature_data) < 400000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION public.tg_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE o jsonb; n jsonb; act text; rsn text; diff jsonb := '{}'; k text; lbl text; rid uuid;
        r app_role; nm text; verb text;
BEGIN
  IF current_setting('app.system', true) = 'on' THEN RETURN NULL; END IF;
  n := to_jsonb(NEW);
  IF TG_OP = 'INSERT' THEN
    act := 'create';
  ELSE
    o := to_jsonb(OLD);
    IF (o->>'deleted_at') IS NULL AND (n->>'deleted_at') IS NOT NULL THEN act := 'delete'; rsn := n->>'delete_reason';
    ELSIF (o->>'deleted_at') IS NOT NULL AND (n->>'deleted_at') IS NULL THEN act := 'restore';
    ELSIF NOT coalesce((o->>'is_void')::boolean, false) AND coalesce((n->>'is_void')::boolean, false) THEN act := 'void'; rsn := n->>'void_reason';
    ELSIF coalesce((o->>'is_void')::boolean, false) AND NOT coalesce((n->>'is_void')::boolean, false) THEN act := 'unvoid';
    ELSE
      act := 'update';
      FOR k IN SELECT jsonb_object_keys(n) LOOP
        IF k NOT IN ('updated_at', 'updated_by', 'created_at', 'created_by', 'logo_data', 'signature_data') AND (o->k) IS DISTINCT FROM (n->k) THEN
          diff := diff || jsonb_build_object(k, jsonb_build_array(o->k, n->k));
        END IF;
      END LOOP;
      IF (o->'logo_data') IS DISTINCT FROM (n->'logo_data') THEN diff := diff || jsonb_build_object('logo', jsonb_build_array('old logo', 'new logo')); END IF;
      IF (o->'signature_data') IS DISTINCT FROM (n->'signature_data') THEN diff := diff || jsonb_build_object('signature', jsonb_build_array('old signature', 'new signature')); END IF;
      IF diff = '{}'::jsonb THEN RETURN NULL; END IF;
    END IF;
  END IF;

  BEGIN rid := coalesce(n->>'id', n->>'project_id', n->>'employee_id')::uuid; EXCEPTION WHEN others THEN rid := NULL; END;
  IF TG_TABLE_NAME = 'sales_docs' THEN
    lbl := CASE n->>'doc_type' WHEN 'quote' THEN 'Quote ' WHEN 'sales_order' THEN 'Sales order ' ELSE 'Invoice ' END || (n->>'doc_no');
  ELSE
    lbl := coalesce(n->>'txn_no', n->>'po_no', n->>'grn_no', n->>'bill_no', n->>'wo_no', n->>'req_no', n->>'var_no');
  END IF;
  IF lbl IS NULL THEN
    IF TG_TABLE_NAME = 'attendance' THEN
      SELECT e.name || ' · ' || to_char((n->>'work_date')::date, 'DD Mon') INTO lbl FROM employees e WHERE e.id = (n->>'employee_id')::uuid;
    ELSIF TG_TABLE_NAME IN ('project_financials') THEN
      SELECT code || ' ' || name INTO lbl FROM projects WHERE id = rid;
    ELSIF TG_TABLE_NAME IN ('employee_rates', 'employee_private', 'wage_adjustments') THEN
      SELECT name INTO lbl FROM employees WHERE id = (n->>'employee_id')::uuid;
    ELSE
      lbl := trim(coalesce(n->>'code', '') || ' ' || coalesce(n->>'name', n->>'company_name', ''));
    END IF;
  END IF;

  r := my_role();
  SELECT full_name INTO nm FROM profiles WHERE id = auth.uid();

  INSERT INTO audit_log(actor_id, actor_name, actor_role, table_name, record_id, record_label, action, reason, changes, old_data, new_data)
  VALUES (auth.uid(), nm, r::text, TG_TABLE_NAME, rid, lbl, act, rsn,
          CASE WHEN act = 'update' THEN diff END,
          CASE WHEN TG_OP = 'UPDATE' AND TG_TABLE_NAME NOT IN ('employee_private', 'company_settings') THEN o END,
          CASE WHEN TG_TABLE_NAME NOT IN ('employee_private', 'company_settings') THEN n END);

  IF r IN ('accountant', 'supervisor') AND act <> 'create' THEN
    verb := CASE act WHEN 'update' THEN 'edited' WHEN 'delete' THEN 'deleted' WHEN 'void' THEN 'voided'
                     WHEN 'unvoid' THEN 'un-voided' WHEN 'restore' THEN 'restored' END;
    INSERT INTO notifications(recipient_role, title, body, table_name, record_id, actor_name)
    VALUES ('md',
      CASE WHEN TG_TABLE_NAME = 'sales_docs' THEN format('%s %s %s', coalesce(nm, 'Someone'), verb, coalesce(lbl, ''))
           ELSE format('%s %s %s %s', coalesce(nm, 'Someone'), verb, lower(table_label(TG_TABLE_NAME)), coalesce(lbl, '')) END,
      CASE WHEN act = 'update' THEN 'Changed: ' || (SELECT string_agg(replace(x, '_', ' '), ', ') FROM jsonb_object_keys(diff) x)
           ELSE coalesce('Reason: ' || rsn, NULL) END,
      TG_TABLE_NAME, rid, nm);
  END IF;
  RETURN NULL;
END $$;

COMMIT;
