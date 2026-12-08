-- =====================================================================
-- 0011 — Sales (Zoho Books style), client request 08 Dec 2026
--   Customers (clients with GST / address / payment terms)
--   Items (services & goods you sell, with HSN/SAC and GST rate)
--   Quotes → Sales orders → Invoices → Payments received (with TDS)
--   Customer credits (advance / excess payment) applied to invoices later
--   Customer balances, project "received" from invoice payments,
--   dashboard receivables, global search, audit + MD alerts.
-- Safe to run more than once (all or nothing).
-- =====================================================================
BEGIN;

-- ---------- 1. company: state, bank details, logo, numbering ----------
ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS state_code        text NOT NULL DEFAULT '33',
  ADD COLUMN IF NOT EXISTS pan               text,
  ADD COLUMN IF NOT EXISTS website           text,
  ADD COLUMN IF NOT EXISTS logo_data         text,
  ADD COLUMN IF NOT EXISTS bank_account_name text,
  ADD COLUMN IF NOT EXISTS bank_name         text,
  ADD COLUMN IF NOT EXISTS bank_account_no   text,
  ADD COLUMN IF NOT EXISTS bank_ifsc         text,
  ADD COLUMN IF NOT EXISTS bank_branch       text,
  ADD COLUMN IF NOT EXISTS upi_id            text,
  ADD COLUMN IF NOT EXISTS invoice_terms     text,
  ADD COLUMN IF NOT EXISTS invoice_notes     text DEFAULT 'Thanks for your business.',
  ADD COLUMN IF NOT EXISTS quote_terms       text,
  ADD COLUMN IF NOT EXISTS inv_prefix        text NOT NULL DEFAULT 'INV-',
  ADD COLUMN IF NOT EXISTS inv_next          int  NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS qt_prefix         text NOT NULL DEFAULT 'QT-',
  ADD COLUMN IF NOT EXISTS qt_next           int  NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS so_prefix         text NOT NULL DEFAULT 'SO-',
  ADD COLUMN IF NOT EXISTS so_next           int  NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS doc_digits        int  NOT NULL DEFAULT 3;
DO $$ BEGIN
  ALTER TABLE public.company_settings ADD CONSTRAINT cs_state_chk CHECK (state_code ~ '^\d\d$');
  ALTER TABLE public.company_settings ADD CONSTRAINT cs_digits_chk CHECK (doc_digits BETWEEN 1 AND 8);
  ALTER TABLE public.company_settings ADD CONSTRAINT cs_next_chk CHECK (inv_next > 0 AND qt_next > 0 AND so_next > 0);
  ALTER TABLE public.company_settings ADD CONSTRAINT cs_logo_chk CHECK (logo_data IS NULL OR length(logo_data) < 600000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- the company's state comes from its GSTIN when there is one
UPDATE public.company_settings SET state_code = substr(gstin, 1, 2) WHERE gstin ~ '^\d\d' AND state_code <> substr(gstin, 1, 2);

CREATE OR REPLACE FUNCTION public.company_state()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(CASE WHEN gstin ~ '^\d\d' THEN substr(gstin, 1, 2) END, state_code, '33') FROM company_settings WHERE id = 1
$$;

-- ---------- 2. customers = clients, with Zoho customer fields ----------
ALTER TABLE public.parties
  ADD COLUMN IF NOT EXISTS customer_kind    text NOT NULL DEFAULT 'business',
  ADD COLUMN IF NOT EXISTS gst_treatment    text,
  ADD COLUMN IF NOT EXISTS place_of_supply  text,
  ADD COLUMN IF NOT EXISTS pan              text,
  ADD COLUMN IF NOT EXISTS payment_terms    text NOT NULL DEFAULT 'due_on_receipt',
  ADD COLUMN IF NOT EXISTS shipping_address text;
DO $$ BEGIN
  ALTER TABLE public.parties ADD CONSTRAINT parties_kind_chk CHECK (customer_kind IN ('business', 'individual'));
  ALTER TABLE public.parties ADD CONSTRAINT parties_gst_treat_chk CHECK (gst_treatment IS NULL OR gst_treatment IN ('registered', 'composition', 'unregistered', 'consumer', 'overseas', 'sez'));
  ALTER TABLE public.parties ADD CONSTRAINT parties_pos_chk CHECK (place_of_supply IS NULL OR place_of_supply ~ '^\d\d$');
  ALTER TABLE public.parties ADD CONSTRAINT parties_terms_chk CHECK (payment_terms IN ('due_on_receipt', 'net15', 'net30', 'net45', 'net60', 'eom', 'eonm'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- existing clients: fill place of supply / GST treatment from their GSTIN
UPDATE public.parties SET place_of_supply = substr(gstin, 1, 2) WHERE type = 'client' AND place_of_supply IS NULL AND gstin ~ '^\d\d';
UPDATE public.parties SET gst_treatment = CASE WHEN coalesce(gstin, '') <> '' THEN 'registered' ELSE 'unregistered' END WHERE type = 'client' AND gst_treatment IS NULL;

-- ---------- 3. items you sell ----------
CREATE TABLE IF NOT EXISTS public.sales_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  item_type   text NOT NULL DEFAULT 'service' CHECK (item_type IN ('service', 'goods')),
  unit        text,
  rate        numeric(14,2) NOT NULL DEFAULT 0 CHECK (rate >= 0),
  hsn         text,                       -- HSN (goods) or SAC (services)
  gst_percent numeric(5,2) NOT NULL DEFAULT 18 CHECK (gst_percent BETWEEN 0 AND 28),
  description text,
  active      boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  deleted_at timestamptz, deleted_by uuid, delete_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS sales_items_name_uq ON public.sales_items (lower(name)) WHERE deleted_at IS NULL;

-- ---------- 4. quotes, sales orders, invoices (one table, like Zoho's transactions) ----------
CREATE TABLE IF NOT EXISTS public.sales_docs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_type         text NOT NULL CHECK (doc_type IN ('quote', 'sales_order', 'invoice')),
  doc_no           text NOT NULL,
  doc_date         date NOT NULL DEFAULT current_date,
  customer_id      uuid NOT NULL REFERENCES public.parties(id),
  project_id       uuid REFERENCES public.projects(id),
  reference_no     text,
  subject          text,
  expiry_date      date,          -- quote
  expected_date    date,          -- sales order: expected shipment / completion
  payment_terms    text,          -- invoice
  due_date         date,          -- invoice
  place_of_supply  text NOT NULL CHECK (place_of_supply ~ '^\d\d$'),
  gst_type         text NOT NULL DEFAULT 'intra' CHECK (gst_type IN ('intra', 'inter')),
  customer_gstin   text,
  billing_address  text,
  shipping_address text,
  subtotal         numeric(14,2) NOT NULL DEFAULT 0,
  tax_amount       numeric(14,2) NOT NULL DEFAULT 0,
  adjustment       numeric(14,2) NOT NULL DEFAULT 0,
  adjustment_label text NOT NULL DEFAULT 'Adjustment',
  total            numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  line_items       text,          -- readable list of the lines (shows item changes in the audit log)
  customer_notes   text,
  terms            text,
  status           text NOT NULL DEFAULT 'draft',
  quote_id         uuid REFERENCES public.sales_docs(id),
  sales_order_id   uuid REFERENCES public.sales_docs(id),
  sent_at          timestamptz,
  is_void          boolean NOT NULL DEFAULT false,
  void_reason      text, voided_at timestamptz, voided_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid(),
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid,
  deleted_at timestamptz, deleted_by uuid, delete_reason text,
  CONSTRAINT sales_status_chk CHECK (
    (doc_type = 'quote'       AND status IN ('draft', 'sent', 'accepted', 'declined', 'invoiced')) OR
    (doc_type = 'sales_order' AND status IN ('draft', 'confirmed', 'closed')) OR
    (doc_type = 'invoice'     AND status IN ('draft', 'sent'))),
  CONSTRAINT sales_due_chk CHECK (due_date IS NULL OR due_date >= doc_date),
  CONSTRAINT sales_expiry_chk CHECK (expiry_date IS NULL OR expiry_date >= doc_date)
);
CREATE UNIQUE INDEX IF NOT EXISTS sales_docs_no_uq ON public.sales_docs (doc_type, lower(doc_no)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS sales_docs_customer_idx ON public.sales_docs (customer_id);
CREATE INDEX IF NOT EXISTS sales_docs_project_idx ON public.sales_docs (project_id);
CREATE INDEX IF NOT EXISTS sales_docs_date_idx ON public.sales_docs (doc_type, doc_date DESC);

CREATE TABLE IF NOT EXISTS public.sales_doc_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id           uuid NOT NULL REFERENCES public.sales_docs(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  item_id          uuid REFERENCES public.sales_items(id),
  name             text NOT NULL CHECK (length(trim(name)) > 0),
  description      text,
  hsn              text,
  unit             text,
  qty              numeric(14,3) NOT NULL CHECK (qty > 0),
  rate             numeric(14,2) NOT NULL CHECK (rate >= 0),
  discount_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  gst_percent      numeric(5,2) NOT NULL DEFAULT 0 CHECK (gst_percent BETWEEN 0 AND 28),
  amount           numeric(14,2) GENERATED ALWAYS AS (round(qty * rate * (100 - discount_percent) / 100, 2)) STORED,
  tax              numeric(14,2) GENERATED ALWAYS AS (round(round(qty * rate * (100 - discount_percent) / 100, 2) * gst_percent / 100, 2)) STORED,
  source_item_id   uuid REFERENCES public.sales_doc_items(id) ON DELETE SET NULL,   -- invoice line ← sales order line
  sort_order       int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sales_doc_items_doc_idx ON public.sales_doc_items (doc_id);
CREATE INDEX IF NOT EXISTS sales_doc_items_src_idx ON public.sales_doc_items (source_item_id);

-- ---------- 5. payments received: client_receipt entries in the cash book + what they pay ----------
ALTER TABLE public.transactions ADD COLUMN IF NOT EXISTS tds_amount numeric(14,2) NOT NULL DEFAULT 0;
DO $$ BEGIN
  ALTER TABLE public.transactions ADD CONSTRAINT txn_tds_chk CHECK (tds_amount >= 0 AND (tds_amount = 0 OR category = 'client_receipt'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- a customer payment may cover invoices of several projects, so the project is optional now
ALTER TABLE public.transactions DROP CONSTRAINT IF EXISTS txn_required_links;
ALTER TABLE public.transactions ADD CONSTRAINT txn_required_links CHECK (
  (category NOT IN ('supplier_payment', 'contractor_payment') OR party_id IS NOT NULL) AND
  (category NOT IN ('wage_payment', 'labour_advance')   OR employee_id IS NOT NULL) AND
  (category <> 'expense'                                OR expense_category_id IS NOT NULL) AND
  (category <> 'client_receipt'                         OR party_id IS NOT NULL OR project_id IS NOT NULL));

CREATE TABLE IF NOT EXISTS public.invoice_payments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES public.transactions(id) ON DELETE CASCADE,
  invoice_id     uuid NOT NULL REFERENCES public.sales_docs(id),
  amount         numeric(14,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid DEFAULT auth.uid()
);
CREATE INDEX IF NOT EXISTS invoice_payments_inv_idx ON public.invoice_payments (invoice_id);
CREATE INDEX IF NOT EXISTS invoice_payments_txn_idx ON public.invoice_payments (transaction_id);

-- ---------- 6. triggers: updated_at, audit ----------
DO $$ BEGIN
  CREATE TRIGGER set_updated BEFORE UPDATE ON public.sales_items FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated();
  CREATE TRIGGER set_updated BEFORE UPDATE ON public.sales_docs  FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated();
  CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.sales_items FOR EACH ROW EXECUTE FUNCTION public.tg_audit();
  CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.sales_docs  FOR EACH ROW EXECUTE FUNCTION public.tg_audit();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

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
    ELSE p_table END
$$;

-- audit labels: sales documents read "Invoice INV-001", "Quote QT-004" …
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
        IF k NOT IN ('updated_at', 'updated_by', 'created_at', 'created_by', 'logo_data') AND (o->k) IS DISTINCT FROM (n->k) THEN
          diff := diff || jsonb_build_object(k, jsonb_build_array(o->k, n->k));
        END IF;
      END LOOP;
      IF (o->'logo_data') IS DISTINCT FROM (n->'logo_data') THEN diff := diff || jsonb_build_object('logo', jsonb_build_array('old logo', 'new logo')); END IF;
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

-- one audit line (and MD alert for accountant) when the invoices a payment covers change
CREATE OR REPLACE FUNCTION public.log_payment_change(p_txn uuid, p_old text, p_new text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t transactions; r app_role; nm text;
BEGIN
  IF p_old IS NOT DISTINCT FROM p_new THEN RETURN; END IF;
  SELECT * INTO t FROM transactions WHERE id = p_txn;
  r := my_role(); SELECT full_name INTO nm FROM profiles WHERE id = auth.uid();
  INSERT INTO audit_log(actor_id, actor_name, actor_role, table_name, record_id, record_label, action, changes)
  VALUES (auth.uid(), nm, r::text, 'transactions', t.id, t.txn_no, 'update',
          jsonb_build_object('invoices_paid', jsonb_build_array(coalesce(p_old, '—'), coalesce(p_new, '—'))));
  IF r IN ('accountant', 'supervisor') THEN
    INSERT INTO notifications(recipient_role, title, body, table_name, record_id, actor_name)
    VALUES ('md', format('%s changed payment %s', coalesce(nm, 'Someone'), t.txn_no),
            'Invoices paid: ' || coalesce(p_old, '—') || ' → ' || coalesce(p_new, '—'), 'transactions', t.id, nm);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.payment_alloc_text(p_txn uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT string_agg(d.doc_no || ' ₹' || ip.amount, ', ' ORDER BY d.doc_no)
  FROM invoice_payments ip JOIN sales_docs d ON d.id = ip.invoice_id WHERE ip.transaction_id = p_txn
$$;

-- ---------- 7. money guards ----------
CREATE OR REPLACE FUNCTION public.invoice_paid(p_invoice uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(sum(ip.amount), 0) FROM invoice_payments ip JOIN transactions t ON t.id = ip.transaction_id
  WHERE ip.invoice_id = p_invoice AND NOT t.is_void AND t.deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION public.tg_txn_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ptype party_type; alloc numeric;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM money_accounts WHERE id = NEW.account_id AND deleted_at IS NULL AND active) THEN
    RAISE EXCEPTION 'Choose an active bank or petty cash account.';
  END IF;
  IF NEW.category <> 'client_receipt' THEN NEW.tds_amount := 0; END IF;
  IF NEW.party_id IS NOT NULL THEN
    SELECT type INTO ptype FROM parties WHERE id = NEW.party_id;
    IF NEW.category = 'supplier_payment'   AND ptype <> 'supplier'   THEN RAISE EXCEPTION 'Supplier payment must be to a supplier.'; END IF;
    IF NEW.category = 'contractor_payment' AND ptype <> 'contractor' THEN RAISE EXCEPTION 'Contractor payment must be to a contractor.'; END IF;
    IF NEW.category = 'client_receipt'     AND ptype <> 'client'     THEN RAISE EXCEPTION 'Payment received must be from a customer.'; END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.is_void AND NEW.is_void AND (NEW.amount, NEW.account_id, NEW.category) IS DISTINCT FROM (OLD.amount, OLD.account_id, OLD.category) THEN
      RAISE EXCEPTION 'A voided entry cannot be edited.';
    END IF;
    SELECT coalesce(sum(amount), 0) INTO alloc FROM payment_allocations WHERE transaction_id = NEW.id;
    IF NEW.amount < alloc THEN
      RAISE EXCEPTION 'Amount cannot be less than the % already applied to bills.', alloc;
    END IF;
    IF alloc > 0 AND NEW.party_id IS DISTINCT FROM OLD.party_id THEN
      RAISE EXCEPTION 'This payment is applied to bills; remove those allocations before changing the party.';
    END IF;
    SELECT coalesce(sum(amount), 0) INTO alloc FROM invoice_payments WHERE transaction_id = NEW.id;
    IF NEW.amount + NEW.tds_amount < alloc - 0.001 THEN
      RAISE EXCEPTION 'Amount received + TDS cannot be less than the % already applied to invoices.', alloc;
    END IF;
    IF alloc > 0 AND NEW.party_id IS DISTINCT FROM OLD.party_id THEN
      RAISE EXCEPTION 'This payment is applied to invoices; remove them before changing the customer.';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.tg_invoice_pay_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t transactions; d sales_docs; used_txn numeric; used_inv numeric;
BEGIN
  SELECT * INTO t FROM transactions WHERE id = NEW.transaction_id FOR UPDATE;
  SELECT * INTO d FROM sales_docs WHERE id = NEW.invoice_id FOR UPDATE;
  IF t.id IS NULL OR d.id IS NULL THEN RAISE EXCEPTION 'Payment or invoice not found.'; END IF;
  IF t.is_void OR t.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'Cannot apply a voided/deleted payment.'; END IF;
  IF t.category <> 'client_receipt' THEN RAISE EXCEPTION 'Only payments received can be applied to invoices.'; END IF;
  IF d.doc_type <> 'invoice' THEN RAISE EXCEPTION 'Payments can only be applied to invoices.'; END IF;
  IF d.is_void OR d.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'Invoice % is void or deleted.', d.doc_no; END IF;
  IF t.party_id IS DISTINCT FROM d.customer_id THEN RAISE EXCEPTION 'Invoice % belongs to a different customer.', d.doc_no; END IF;
  SELECT coalesce(sum(amount), 0) INTO used_txn FROM invoice_payments WHERE transaction_id = t.id AND id <> NEW.id;
  SELECT coalesce(sum(ip.amount), 0) INTO used_inv FROM invoice_payments ip JOIN transactions x ON x.id = ip.transaction_id
   WHERE ip.invoice_id = d.id AND ip.id <> NEW.id AND NOT x.is_void AND x.deleted_at IS NULL;
  IF used_txn + NEW.amount > t.amount + t.tds_amount + 0.001 THEN
    RAISE EXCEPTION 'Applied amount (₹%) is more than the payment + TDS (₹%).', used_txn + NEW.amount, t.amount + t.tds_amount;
  END IF;
  IF used_inv + NEW.amount > d.total + 0.001 THEN
    RAISE EXCEPTION 'Invoice % has only ₹% due; you tried to apply ₹%.', d.doc_no, d.total - used_inv, NEW.amount;
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  CREATE TRIGGER invoice_pay_guard BEFORE INSERT OR UPDATE ON public.invoice_payments FOR EACH ROW EXECUTE FUNCTION public.tg_invoice_pay_guard();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- applying / removing a credit later is logged against the payment
CREATE OR REPLACE FUNCTION public.tg_audit_invpay()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE a invoice_payments; t transactions; d sales_docs; txt text;
BEGIN
  IF current_setting('app.system', true) = 'on' THEN RETURN NULL; END IF;
  a := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT * INTO t FROM transactions WHERE id = a.transaction_id;
  SELECT * INTO d FROM sales_docs WHERE id = a.invoice_id;
  IF t.id IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' AND t.created_at = now() THEN RETURN NULL; END IF;   -- part of creating the payment
  txt := CASE WHEN TG_OP = 'DELETE' THEN 'Removed ₹' || a.amount || ' from ' ELSE 'Applied ₹' || a.amount || ' to ' END || coalesce(d.doc_no, 'invoice');
  PERFORM log_payment_change(t.id, NULL, txt);
  RETURN NULL;
END $$;
DO $$ BEGIN
  CREATE TRIGGER audit_invpay AFTER INSERT OR DELETE ON public.invoice_payments FOR EACH ROW EXECUTE FUNCTION public.tg_audit_invpay();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------- 8. numbering (Zoho: prefix + next number, editable) ----------
CREATE OR REPLACE FUNCTION public.next_sales_no(p_type text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s company_settings; pre text; nx int; cand text;
BEGIN
  SELECT * INTO s FROM company_settings WHERE id = 1 FOR UPDATE;
  pre := CASE p_type WHEN 'invoice' THEN s.inv_prefix WHEN 'quote' THEN s.qt_prefix ELSE s.so_prefix END;
  nx  := CASE p_type WHEN 'invoice' THEN s.inv_next   WHEN 'quote' THEN s.qt_next   ELSE s.so_next   END;
  LOOP
    cand := coalesce(pre, '') || lpad(nx::text, s.doc_digits, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM sales_docs WHERE doc_type = p_type AND lower(doc_no) = lower(cand) AND deleted_at IS NULL);
    nx := nx + 1;
  END LOOP;
  PERFORM set_config('app.system', 'on', true);
  IF p_type = 'invoice' THEN UPDATE company_settings SET inv_next = nx + 1 WHERE id = 1;
  ELSIF p_type = 'quote' THEN UPDATE company_settings SET qt_next = nx + 1 WHERE id = 1;
  ELSE UPDATE company_settings SET so_next = nx + 1 WHERE id = 1; END IF;
  PERFORM set_config('app.system', 'off', true);
  RETURN cand;
END $$;

-- What the next number will be (shown in the form; not reserved).
CREATE OR REPLACE FUNCTION public.peek_sales_no(p_type text)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE s company_settings; pre text; nx int; cand text;
BEGIN
  PERFORM require_fin();
  SELECT * INTO s FROM company_settings WHERE id = 1;
  pre := CASE p_type WHEN 'invoice' THEN s.inv_prefix WHEN 'quote' THEN s.qt_prefix ELSE s.so_prefix END;
  nx  := CASE p_type WHEN 'invoice' THEN s.inv_next   WHEN 'quote' THEN s.qt_next   ELSE s.so_next   END;
  LOOP
    cand := coalesce(pre, '') || lpad(nx::text, s.doc_digits, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM sales_docs WHERE doc_type = p_type AND lower(doc_no) = lower(cand) AND deleted_at IS NULL);
    nx := nx + 1;
  END LOOP;
  RETURN cand;
END $$;

-- ---------- 9. status keepers ----------
-- Sales order: closed when every line is fully invoiced; open (confirmed) again if an invoice goes.
CREATE OR REPLACE FUNCTION public.recalc_sales_order(p_so uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE st text; pending numeric; anyinv boolean;
BEGIN
  IF p_so IS NULL THEN RETURN; END IF;
  SELECT status INTO st FROM sales_docs WHERE id = p_so AND doc_type = 'sales_order' AND deleted_at IS NULL AND NOT is_void;
  IF st IS NULL THEN RETURN; END IF;
  SELECT coalesce(sum(greatest(i.qty - coalesce(v.inv, 0), 0)), 0), bool_or(coalesce(v.inv, 0) > 0) INTO pending, anyinv
  FROM sales_doc_items i
  LEFT JOIN LATERAL (SELECT sum(x.qty) AS inv FROM sales_doc_items x JOIN sales_docs d ON d.id = x.doc_id
                     WHERE x.source_item_id = i.id AND d.deleted_at IS NULL AND NOT d.is_void) v ON true
  WHERE i.doc_id = p_so;
  PERFORM set_config('app.system', 'on', true);
  IF pending <= 0.0005 AND anyinv THEN
    UPDATE sales_docs SET status = 'closed' WHERE id = p_so AND status <> 'closed';
  ELSIF st = 'closed' AND pending > 0.0005 THEN
    UPDATE sales_docs SET status = 'confirmed' WHERE id = p_so;
  END IF;
  PERFORM set_config('app.system', 'off', true);
END $$;

-- Quote: "invoiced" while a live invoice exists; back to "accepted" when it goes.
CREATE OR REPLACE FUNCTION public.recalc_quote(p_quote uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_quote IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.system', 'on', true);
  IF EXISTS (SELECT 1 FROM sales_docs WHERE quote_id = p_quote AND doc_type = 'invoice' AND deleted_at IS NULL AND NOT is_void)
     OR EXISTS (SELECT 1 FROM sales_docs so JOIN sales_docs inv ON inv.sales_order_id = so.id
                WHERE so.quote_id = p_quote AND so.deleted_at IS NULL AND NOT so.is_void AND inv.deleted_at IS NULL AND NOT inv.is_void) THEN
    UPDATE sales_docs SET status = 'invoiced' WHERE id = p_quote AND status <> 'invoiced';
  ELSIF EXISTS (SELECT 1 FROM sales_docs WHERE quote_id = p_quote AND deleted_at IS NULL AND NOT is_void) THEN
    UPDATE sales_docs SET status = 'accepted' WHERE id = p_quote AND status NOT IN ('accepted');
  ELSE
    UPDATE sales_docs SET status = 'accepted' WHERE id = p_quote AND status = 'invoiced';
  END IF;
  PERFORM set_config('app.system', 'off', true);
END $$;

-- ---------- 10. save a quote / sales order / invoice ----------
CREATE OR REPLACE FUNCTION public.save_sales_doc(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid := p_id; d sales_docs; t text; it jsonb; k int := 0; v_no text; cust parties;
  sub numeric; tx numeric; adj numeric; tot numeric; paid numeric := 0; lines text; v_status text;
  v_pos text; v_type text; src sales_doc_items; pend numeric; keep uuid[] := '{}'; line_id uuid; inv numeric;
  v_quote uuid; v_so uuid; old_quote uuid; old_so uuid;
BEGIN
  PERFORM require_fin();
  IF jsonb_array_length(coalesce(p_items, '[]')) = 0 THEN RAISE EXCEPTION 'Add at least one item.'; END IF;

  IF v_id IS NOT NULL THEN
    SELECT * INTO d FROM sales_docs WHERE id = v_id AND deleted_at IS NULL FOR UPDATE;
    IF d.id IS NULL THEN RAISE EXCEPTION 'Document not found.'; END IF;
    IF d.is_void THEN RAISE EXCEPTION 'A void document cannot be edited.'; END IF;
    t := d.doc_type; old_quote := d.quote_id; old_so := d.sales_order_id;
    IF t = 'invoice' THEN paid := invoice_paid(v_id); END IF;
  ELSE
    t := p_header->>'doc_type';
    v_id := gen_random_uuid();
  END IF;
  IF t IS NULL OR t NOT IN ('quote', 'sales_order', 'invoice') THEN RAISE EXCEPTION 'Unknown document type.'; END IF;

  SELECT * INTO cust FROM parties WHERE id = nullif(p_header->>'customer_id', '')::uuid AND deleted_at IS NULL;
  IF cust.id IS NULL OR cust.type <> 'client' THEN RAISE EXCEPTION 'Choose a customer.'; END IF;
  IF paid > 0 AND cust.id <> d.customer_id THEN RAISE EXCEPTION 'Payments are recorded on this invoice; the customer cannot change.'; END IF;
  IF nullif(p_header->>'project_id', '') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects WHERE id = (p_header->>'project_id')::uuid AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Choose a valid project.';
  END IF;

  -- number: typed, or the next one
  v_no := nullif(trim(coalesce(p_header->>'doc_no', '')), '');
  IF v_no IS NULL THEN v_no := CASE WHEN p_id IS NULL THEN next_sales_no(t) ELSE d.doc_no END; END IF;
  IF EXISTS (SELECT 1 FROM sales_docs WHERE doc_type = t AND lower(doc_no) = lower(v_no) AND deleted_at IS NULL AND id <> v_id) THEN
    RAISE EXCEPTION '% is already used. Choose another number.', v_no;
  END IF;

  -- status
  v_status := coalesce(nullif(p_header->>'status', ''), CASE WHEN p_id IS NULL THEN 'draft' ELSE d.status END);
  IF t = 'invoice' AND v_status NOT IN ('draft', 'sent') THEN v_status := 'sent'; END IF;
  IF t = 'invoice' AND paid > 0 THEN v_status := 'sent'; END IF;
  IF t = 'quote' AND v_status NOT IN ('draft', 'sent', 'accepted', 'declined', 'invoiced') THEN v_status := 'draft'; END IF;
  IF t = 'quote' AND p_id IS NOT NULL AND d.status = 'invoiced' THEN v_status := 'invoiced'; END IF;
  IF t = 'sales_order' AND v_status NOT IN ('draft', 'confirmed', 'closed') THEN v_status := 'draft'; END IF;

  -- tax: place of supply vs our state
  v_pos := coalesce(nullif(p_header->>'place_of_supply', ''), cust.place_of_supply, company_state());
  IF v_pos !~ '^\d\d$' THEN RAISE EXCEPTION 'Choose the place of supply.'; END IF;
  v_type := CASE WHEN v_pos <> company_state() THEN 'inter' ELSE 'intra' END;

  -- links
  v_quote := CASE WHEN p_id IS NULL THEN nullif(p_header->>'quote_id', '')::uuid ELSE d.quote_id END;
  v_so    := CASE WHEN p_id IS NULL THEN nullif(p_header->>'sales_order_id', '')::uuid ELSE d.sales_order_id END;
  IF v_quote IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sales_docs WHERE id = v_quote AND doc_type = 'quote' AND deleted_at IS NULL) THEN RAISE EXCEPTION 'Quote not found.'; END IF;
  IF v_so IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM sales_docs WHERE id = v_so AND doc_type = 'sales_order' AND deleted_at IS NULL AND NOT is_void) THEN RAISE EXCEPTION 'Sales order not found or void.'; END IF;
    IF t <> 'invoice' THEN v_so := NULL; END IF;
  END IF;

  -- lines: update kept lines (they may be linked), add new ones, remove the rest
  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF coalesce(trim(it->>'name'), '') = '' THEN CONTINUE; END IF;
    IF coalesce((it->>'qty')::numeric, 0) <= 0 THEN RAISE EXCEPTION 'Quantity must be more than 0 for "%".', it->>'name'; END IF;
    k := k + 1;
    line_id := nullif(it->>'id', '')::uuid;
    IF line_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sales_doc_items WHERE id = line_id AND doc_id = v_id) THEN line_id := NULL; END IF;
    -- an invoice line from a sales order cannot bill more than is pending on that order line
    IF t = 'invoice' AND nullif(it->>'source_item_id', '') IS NOT NULL THEN
      SELECT * INTO src FROM sales_doc_items WHERE id = (it->>'source_item_id')::uuid;
      IF src.id IS NULL OR (v_so IS NOT NULL AND src.doc_id <> v_so) THEN RAISE EXCEPTION 'Line "%" is not on the sales order.', it->>'name'; END IF;
      SELECT src.qty - coalesce(sum(x.qty), 0) INTO pend FROM sales_doc_items x JOIN sales_docs dd ON dd.id = x.doc_id
       WHERE x.source_item_id = src.id AND dd.deleted_at IS NULL AND NOT dd.is_void AND dd.id <> v_id;
      IF (it->>'qty')::numeric > pend + 0.0005 THEN
        RAISE EXCEPTION '"%": only % % is still to be invoiced on the sales order.', src.name, round(pend, 3), coalesce(src.unit, '');
      END IF;
    END IF;
    IF t = 'sales_order' AND line_id IS NOT NULL THEN
      SELECT coalesce(sum(x.qty), 0) INTO inv FROM sales_doc_items x JOIN sales_docs dd ON dd.id = x.doc_id
       WHERE x.source_item_id = line_id AND dd.deleted_at IS NULL AND NOT dd.is_void;
      IF (it->>'qty')::numeric < inv - 0.0005 THEN
        RAISE EXCEPTION '"%": % is already invoiced; the quantity cannot go below that.', it->>'name', round(inv, 3);
      END IF;
    END IF;
    IF line_id IS NULL THEN
      INSERT INTO sales_doc_items(doc_id, item_id, name, description, hsn, unit, qty, rate, discount_percent, gst_percent, source_item_id, sort_order)
      VALUES (v_id, nullif(it->>'item_id', '')::uuid, trim(it->>'name'), nullif(it->>'description', ''), nullif(trim(coalesce(it->>'hsn', '')), ''),
              nullif(it->>'unit', ''), (it->>'qty')::numeric, coalesce((it->>'rate')::numeric, 0), coalesce((it->>'discount_percent')::numeric, 0),
              coalesce((it->>'gst_percent')::numeric, 0), CASE WHEN t = 'invoice' THEN nullif(it->>'source_item_id', '')::uuid END, k)
      RETURNING id INTO line_id;
    ELSE
      UPDATE sales_doc_items SET item_id = nullif(it->>'item_id', '')::uuid, name = trim(it->>'name'), description = nullif(it->>'description', ''),
        hsn = nullif(trim(coalesce(it->>'hsn', '')), ''), unit = nullif(it->>'unit', ''), qty = (it->>'qty')::numeric, rate = coalesce((it->>'rate')::numeric, 0),
        discount_percent = coalesce((it->>'discount_percent')::numeric, 0), gst_percent = coalesce((it->>'gst_percent')::numeric, 0),
        source_item_id = CASE WHEN t = 'invoice' THEN nullif(it->>'source_item_id', '')::uuid END, sort_order = k
      WHERE id = line_id;
    END IF;
    keep := keep || line_id;
  END LOOP;
  IF k = 0 THEN RAISE EXCEPTION 'Add at least one item.'; END IF;
  IF t = 'sales_order' AND EXISTS (
      SELECT 1 FROM sales_doc_items i WHERE i.doc_id = v_id AND NOT (i.id = ANY(keep))
        AND EXISTS (SELECT 1 FROM sales_doc_items x JOIN sales_docs dd ON dd.id = x.doc_id WHERE x.source_item_id = i.id AND dd.deleted_at IS NULL AND NOT dd.is_void)) THEN
    RAISE EXCEPTION 'A line that is already invoiced cannot be removed from the sales order.';
  END IF;
  DELETE FROM sales_doc_items WHERE doc_id = v_id AND NOT (id = ANY(keep));

  SELECT coalesce(sum(amount), 0), coalesce(sum(tax), 0),
         string_agg(name || ' · ' || trim(to_char(qty, 'FM999999990.###')) || coalesce(' ' || unit, '') || ' × ' || rate
                    || CASE WHEN discount_percent > 0 THEN ' −' || discount_percent || '%' ELSE '' END || ' @' || gst_percent || '%', '; ' ORDER BY sort_order)
    INTO sub, tx, lines FROM sales_doc_items WHERE doc_id = v_id;
  adj := coalesce(nullif(p_header->>'adjustment', '')::numeric, 0);
  tot := sub + tx + adj;
  IF tot < 0 THEN RAISE EXCEPTION 'The total cannot be below zero.'; END IF;
  IF t = 'invoice' AND tot < paid - 0.001 THEN RAISE EXCEPTION 'Invoice total cannot go below the ₹% already received.', paid; END IF;

  IF p_id IS NULL THEN
    INSERT INTO sales_docs(id, doc_type, doc_no, doc_date, customer_id, project_id, reference_no, subject, expiry_date, expected_date,
      payment_terms, due_date, place_of_supply, gst_type, customer_gstin, billing_address, shipping_address,
      subtotal, tax_amount, adjustment, adjustment_label, total, line_items, customer_notes, terms, status, quote_id, sales_order_id, sent_at)
    VALUES (v_id, t, v_no, coalesce(nullif(p_header->>'doc_date', '')::date, current_date), cust.id, nullif(p_header->>'project_id', '')::uuid,
      nullif(p_header->>'reference_no', ''), nullif(p_header->>'subject', ''),
      CASE WHEN t = 'quote' THEN nullif(p_header->>'expiry_date', '')::date END,
      CASE WHEN t = 'sales_order' THEN nullif(p_header->>'expected_date', '')::date END,
      CASE WHEN t = 'invoice' THEN coalesce(nullif(p_header->>'payment_terms', ''), cust.payment_terms) END,
      CASE WHEN t = 'invoice' THEN coalesce(nullif(p_header->>'due_date', '')::date, nullif(p_header->>'doc_date', '')::date, current_date) END,
      v_pos, v_type, coalesce(nullif(p_header->>'customer_gstin', ''), cust.gstin), nullif(p_header->>'billing_address', ''), nullif(p_header->>'shipping_address', ''),
      sub, tx, adj, coalesce(nullif(p_header->>'adjustment_label', ''), 'Adjustment'), tot, lines,
      nullif(p_header->>'customer_notes', ''), nullif(p_header->>'terms', ''), v_status, v_quote, v_so,
      CASE WHEN v_status IN ('sent', 'confirmed') THEN now() END);
  ELSE
    UPDATE sales_docs SET doc_no = v_no, doc_date = coalesce(nullif(p_header->>'doc_date', '')::date, doc_date), customer_id = cust.id,
      project_id = nullif(p_header->>'project_id', '')::uuid, reference_no = nullif(p_header->>'reference_no', ''), subject = nullif(p_header->>'subject', ''),
      expiry_date = CASE WHEN t = 'quote' THEN nullif(p_header->>'expiry_date', '')::date END,
      expected_date = CASE WHEN t = 'sales_order' THEN nullif(p_header->>'expected_date', '')::date END,
      payment_terms = CASE WHEN t = 'invoice' THEN coalesce(nullif(p_header->>'payment_terms', ''), payment_terms) END,
      due_date = CASE WHEN t = 'invoice' THEN coalesce(nullif(p_header->>'due_date', '')::date, due_date) END,
      place_of_supply = v_pos, gst_type = v_type, customer_gstin = nullif(p_header->>'customer_gstin', ''),
      billing_address = nullif(p_header->>'billing_address', ''), shipping_address = nullif(p_header->>'shipping_address', ''),
      subtotal = sub, tax_amount = tx, adjustment = adj, adjustment_label = coalesce(nullif(p_header->>'adjustment_label', ''), 'Adjustment'),
      total = tot, line_items = lines, customer_notes = nullif(p_header->>'customer_notes', ''), terms = nullif(p_header->>'terms', ''),
      status = v_status, sent_at = CASE WHEN v_status IN ('sent', 'confirmed') THEN coalesce(sent_at, now()) ELSE sent_at END
    WHERE id = v_id;
  END IF;

  -- keep the order / quote statuses right
  IF t = 'invoice' THEN
    IF v_so IS NOT NULL THEN
      PERFORM set_config('app.system', 'on', true);
      UPDATE sales_docs SET status = 'confirmed', sent_at = coalesce(sent_at, now()) WHERE id = v_so AND status = 'draft';
      PERFORM set_config('app.system', 'off', true);
      PERFORM recalc_sales_order(v_so);
      PERFORM recalc_quote((SELECT quote_id FROM sales_docs WHERE id = v_so));
    END IF;
    PERFORM recalc_quote(v_quote);
  ELSIF t = 'sales_order' THEN
    PERFORM recalc_sales_order(v_id);
    PERFORM recalc_quote(v_quote);
  END IF;
  RETURN v_id;
END $$;

-- Mark as sent / accepted / declined / confirmed / closed / back to draft.
CREATE OR REPLACE FUNCTION public.set_sales_status(p_id uuid, p_status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d sales_docs;
BEGIN
  PERFORM require_fin();
  SELECT * INTO d FROM sales_docs WHERE id = p_id AND deleted_at IS NULL FOR UPDATE;
  IF d.id IS NULL THEN RAISE EXCEPTION 'Document not found.'; END IF;
  IF d.is_void THEN RAISE EXCEPTION 'This document is void.'; END IF;
  IF d.doc_type = 'quote' THEN
    IF p_status NOT IN ('draft', 'sent', 'accepted', 'declined') THEN RAISE EXCEPTION 'Invalid status for a quote.'; END IF;
    IF d.status = 'invoiced' THEN RAISE EXCEPTION 'This quote is already invoiced.'; END IF;
  ELSIF d.doc_type = 'sales_order' THEN
    IF p_status NOT IN ('draft', 'confirmed', 'closed') THEN RAISE EXCEPTION 'Invalid status for a sales order.'; END IF;
    IF p_status = 'draft' AND EXISTS (SELECT 1 FROM sales_docs WHERE sales_order_id = p_id AND deleted_at IS NULL AND NOT is_void) THEN
      RAISE EXCEPTION 'This sales order is already invoiced.';
    END IF;
  ELSE
    IF p_status NOT IN ('draft', 'sent') THEN RAISE EXCEPTION 'Invalid status for an invoice.'; END IF;
    IF p_status = 'draft' AND invoice_paid(p_id) > 0 THEN RAISE EXCEPTION 'Payments are recorded on this invoice; it cannot go back to draft.'; END IF;
  END IF;
  UPDATE sales_docs SET status = p_status, sent_at = CASE WHEN p_status IN ('sent', 'confirmed', 'accepted') THEN coalesce(sent_at, now()) ELSE sent_at END
   WHERE id = p_id AND status <> p_status;
  IF d.doc_type = 'sales_order' AND p_status = 'confirmed' THEN PERFORM recalc_sales_order(p_id); END IF;
END $$;

-- ---------- 11. payments received ----------
-- p: {customer_id, txn_date, amount, tds_amount, account_id, mode, reference, description, project_id,
--     allocations: [{invoice_id, amount}]}
CREATE OR REPLACE FUNCTION public.save_customer_payment(p_id uuid, p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := p_id; t transactions; a jsonb; old_txt text; new_txt text; v_proj uuid; projs uuid[];
BEGIN
  PERFORM require_fin();
  IF coalesce((p->>'amount')::numeric, 0) <= 0 THEN RAISE EXCEPTION 'Enter the amount received.'; END IF;
  IF coalesce((p->>'tds_amount')::numeric, 0) < 0 THEN RAISE EXCEPTION 'TDS cannot be negative.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM parties WHERE id = nullif(p->>'customer_id', '')::uuid AND type = 'client' AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Choose a customer.';
  END IF;
  v_proj := nullif(p->>'project_id', '')::uuid;

  IF v_id IS NULL THEN
    INSERT INTO transactions(txn_date, account_id, direction, category, amount, tds_amount, party_id, project_id, mode, reference, description)
    VALUES (coalesce(nullif(p->>'txn_date', '')::date, current_date), (p->>'account_id')::uuid, 'in', 'client_receipt',
            (p->>'amount')::numeric, coalesce((p->>'tds_amount')::numeric, 0), (p->>'customer_id')::uuid, v_proj,
            coalesce(nullif(p->>'mode', ''), 'neft')::pay_mode, nullif(p->>'reference', ''), nullif(p->>'description', ''))
    RETURNING id INTO v_id;
  ELSE
    SELECT * INTO t FROM transactions WHERE id = v_id AND deleted_at IS NULL FOR UPDATE;
    IF t.id IS NULL OR t.category <> 'client_receipt' THEN RAISE EXCEPTION 'Payment not found.'; END IF;
    IF t.is_void THEN RAISE EXCEPTION 'A voided payment cannot be edited.'; END IF;
    old_txt := payment_alloc_text(v_id);
    PERFORM set_config('app.system', 'on', true);
    DELETE FROM invoice_payments WHERE transaction_id = v_id;
    PERFORM set_config('app.system', 'off', true);
    UPDATE transactions SET txn_date = coalesce(nullif(p->>'txn_date', '')::date, txn_date), account_id = (p->>'account_id')::uuid,
      amount = (p->>'amount')::numeric, tds_amount = coalesce((p->>'tds_amount')::numeric, 0), party_id = (p->>'customer_id')::uuid,
      project_id = v_proj, mode = coalesce(nullif(p->>'mode', ''), 'neft')::pay_mode,
      reference = nullif(p->>'reference', ''), description = nullif(p->>'description', '')
    WHERE id = v_id;
  END IF;

  PERFORM set_config('app.system', 'on', true);
  FOR a IN SELECT * FROM jsonb_array_elements(coalesce(p->'allocations', '[]')) LOOP
    IF coalesce((a->>'amount')::numeric, 0) <= 0 THEN CONTINUE; END IF;
    INSERT INTO invoice_payments(transaction_id, invoice_id, amount) VALUES (v_id, (a->>'invoice_id')::uuid, (a->>'amount')::numeric);
    -- recording a payment on a draft invoice sends it (as in Zoho)
    UPDATE sales_docs SET status = 'sent', sent_at = coalesce(sent_at, now()) WHERE id = (a->>'invoice_id')::uuid AND status = 'draft';
  END LOOP;
  -- tag the project when every invoice paid is for the same one
  IF v_proj IS NULL THEN
    SELECT array_agg(DISTINCT d.project_id) INTO projs FROM invoice_payments ip JOIN sales_docs d ON d.id = ip.invoice_id WHERE ip.transaction_id = v_id;
    IF array_length(projs, 1) = 1 AND projs[1] IS NOT NULL THEN UPDATE transactions SET project_id = projs[1] WHERE id = v_id; END IF;
  END IF;
  PERFORM set_config('app.system', 'off', true);

  IF p_id IS NOT NULL THEN
    new_txt := payment_alloc_text(v_id);
    PERFORM log_payment_change(v_id, old_txt, new_txt);
  END IF;
  RETURN v_id;
END $$;

-- Use a customer's unused credit (advance / excess payment) on invoices.
CREATE OR REPLACE FUNCTION public.apply_invoice_credit(p_txn uuid, p_allocations jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE a jsonb; n int := 0;
BEGIN
  PERFORM require_fin();
  FOR a IN SELECT * FROM jsonb_array_elements(coalesce(p_allocations, '[]')) LOOP
    IF coalesce((a->>'amount')::numeric, 0) <= 0 THEN CONTINUE; END IF;
    INSERT INTO invoice_payments(transaction_id, invoice_id, amount) VALUES (p_txn, (a->>'invoice_id')::uuid, (a->>'amount')::numeric);
    PERFORM set_config('app.system', 'on', true);
    UPDATE sales_docs SET status = 'sent', sent_at = coalesce(sent_at, now()) WHERE id = (a->>'invoice_id')::uuid AND status = 'draft';
    PERFORM set_config('app.system', 'off', true);
    n := n + 1;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Enter an amount to apply.'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.remove_invoice_payment(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM require_fin();
  DELETE FROM invoice_payments WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not found.'; END IF;
END $$;

-- ---------- 12. views ----------
-- v_transactions gets tds_amount and invoice allocations (t.* changed, so rebuild it and its dependant)
DROP VIEW IF EXISTS public.v_customer_balances;
DROP VIEW IF EXISTS public.v_party_balances;
DROP VIEW IF EXISTS public.v_transactions;
CREATE VIEW public.v_transactions WITH (security_invoker = true) AS
SELECT t.*, a.name AS account_name, a.type AS account_type,
       pr.name AS project_name, pr.code AS project_code,
       p.name AS party_name, p.type AS party_type,
       e.name AS employee_name, e.code AS employee_code,
       tm.name AS team_name, ec.name AS expense_category,
       coalesce(al.applied, 0) + coalesce(ip.applied, 0) AS applied,
       CASE WHEN t.is_void THEN 0
            WHEN t.category IN ('supplier_payment', 'contractor_payment') THEN t.amount - coalesce(al.applied, 0)
            WHEN t.category = 'client_receipt' THEN t.amount + t.tds_amount - coalesce(ip.applied, 0)
            ELSE 0 END AS unapplied,
       coalesce(pc.full_name, '') AS created_by_name,
       ip.invoices AS invoice_nos
FROM transactions t
JOIN money_accounts a ON a.id = t.account_id
LEFT JOIN projects pr ON pr.id = t.project_id
LEFT JOIN parties p ON p.id = t.party_id
LEFT JOIN employees e ON e.id = t.employee_id
LEFT JOIN teams tm ON tm.id = t.team_id
LEFT JOIN expense_categories ec ON ec.id = t.expense_category_id
LEFT JOIN profiles pc ON pc.id = t.created_by
LEFT JOIN LATERAL (SELECT sum(amount) AS applied FROM payment_allocations WHERE transaction_id = t.id) al ON true
LEFT JOIN LATERAL (SELECT sum(x.amount) AS applied, string_agg(d.doc_no, ', ' ORDER BY d.doc_no) AS invoices
                   FROM invoice_payments x JOIN sales_docs d ON d.id = x.invoice_id WHERE x.transaction_id = t.id) ip ON true
WHERE t.deleted_at IS NULL;

CREATE VIEW public.v_party_balances WITH (security_invoker = true) AS
SELECT p.id, p.type, p.code, p.name, p.contact_person, p.phone, p.email, p.gstin, p.active,
       coalesce(bl.billed, 0)  AS total_billed,
       coalesce(bl.pending, 0) AS payables,
       coalesce(bl.overdue, 0) AS overdue,
       coalesce(bl.retention, 0) AS retention_held,
       coalesce(py.paid, 0)    AS total_paid,
       coalesce(py.unapplied, 0) AS unused_credits,
       py.last_paid
FROM parties p
LEFT JOIN LATERAL (
  SELECT sum(total) AS billed, sum(balance) AS pending, sum(retention) AS retention,
         sum(balance) FILTER (WHERE status = 'overdue') AS overdue
  FROM v_bill_balances WHERE party_id = p.id AND NOT is_void
) bl ON true
LEFT JOIN LATERAL (
  SELECT sum(t.amount) AS paid, sum(t.unapplied) AS unapplied, max(t.txn_date) AS last_paid
  FROM v_transactions t WHERE t.party_id = p.id AND NOT t.is_void AND t.category IN ('supplier_payment', 'contractor_payment')
) py ON true
WHERE p.deleted_at IS NULL AND p.type IN ('supplier', 'contractor');

CREATE OR REPLACE VIEW public.v_sales_docs WITH (security_invoker = true) AS
SELECT d.*,
       c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone,
       pr.code AS project_code, pr.name AS project_name,
       q.doc_no AS quote_no, so.doc_no AS sales_order_no,
       coalesce(pd.paid, 0) AS paid,
       CASE WHEN d.doc_type = 'invoice' AND NOT d.is_void AND d.status <> 'draft' THEN d.total - coalesce(pd.paid, 0) ELSE 0 END AS balance_due,
       CASE
         WHEN d.is_void THEN 'void'
         WHEN d.doc_type = 'invoice' THEN CASE
              WHEN d.status = 'draft' THEN 'draft'
              WHEN d.total - coalesce(pd.paid, 0) <= 0.001 THEN 'paid'
              WHEN d.due_date < current_date THEN 'overdue'
              WHEN coalesce(pd.paid, 0) > 0 THEN 'partially_paid'
              ELSE 'sent' END
         WHEN d.doc_type = 'quote' AND d.status = 'sent' AND d.expiry_date < current_date THEN 'expired'
         ELSE d.status
       END AS display_status,
       CASE WHEN d.doc_type = 'invoice' AND NOT d.is_void AND d.status <> 'draft' AND d.due_date < current_date
                 AND d.total - coalesce(pd.paid, 0) > 0.001 THEN current_date - d.due_date ELSE 0 END AS overdue_days,
       CASE WHEN d.doc_type <> 'sales_order' THEN NULL
            WHEN coalesce(si.invoiced, 0) <= 0 THEN 'not_invoiced'
            WHEN si.pending <= 0.0005 THEN 'invoiced'
            ELSE 'partially_invoiced' END AS invoiced_status,
       CASE WHEN d.doc_type <> 'sales_order' OR coalesce(sp.inv_total, 0) = 0 THEN NULL
            WHEN sp.inv_paid >= sp.inv_total - 0.001 THEN 'paid'
            WHEN sp.inv_paid > 0 THEN 'partially_paid'
            ELSE 'unpaid' END AS payment_status
FROM sales_docs d
JOIN parties c ON c.id = d.customer_id
LEFT JOIN projects pr ON pr.id = d.project_id
LEFT JOIN sales_docs q ON q.id = d.quote_id
LEFT JOIN sales_docs so ON so.id = d.sales_order_id
LEFT JOIN LATERAL (
  SELECT sum(ip.amount) AS paid FROM invoice_payments ip JOIN transactions t ON t.id = ip.transaction_id
  WHERE ip.invoice_id = d.id AND NOT t.is_void AND t.deleted_at IS NULL
) pd ON d.doc_type = 'invoice'
LEFT JOIN LATERAL (
  SELECT sum(least(coalesce(v.inv, 0), i.qty)) AS invoiced, sum(greatest(i.qty - coalesce(v.inv, 0), 0)) AS pending
  FROM sales_doc_items i
  LEFT JOIN LATERAL (SELECT sum(x.qty) AS inv FROM sales_doc_items x JOIN sales_docs dd ON dd.id = x.doc_id
                     WHERE x.source_item_id = i.id AND dd.deleted_at IS NULL AND NOT dd.is_void) v ON true
  WHERE i.doc_id = d.id
) si ON d.doc_type = 'sales_order'
LEFT JOIN LATERAL (
  SELECT sum(inv.total) AS inv_total, sum((SELECT coalesce(sum(ip.amount), 0) FROM invoice_payments ip JOIN transactions t ON t.id = ip.transaction_id
                                           WHERE ip.invoice_id = inv.id AND NOT t.is_void AND t.deleted_at IS NULL)) AS inv_paid
  FROM sales_docs inv WHERE inv.sales_order_id = d.id AND inv.deleted_at IS NULL AND NOT inv.is_void AND inv.status <> 'draft'
) sp ON d.doc_type = 'sales_order'
WHERE d.deleted_at IS NULL;

CREATE OR REPLACE VIEW public.v_invoice_payments WITH (security_invoker = true) AS
SELECT ip.id, ip.transaction_id, ip.invoice_id, ip.amount, ip.created_at,
       t.txn_no, t.txn_date, t.mode, t.reference, t.account_id, a.name AS account_name, t.amount AS payment_amount, t.tds_amount,
       d.doc_no AS invoice_no, d.doc_date AS invoice_date, d.total AS invoice_total, d.customer_id, d.project_id
FROM invoice_payments ip
JOIN transactions t ON t.id = ip.transaction_id
JOIN money_accounts a ON a.id = t.account_id
JOIN sales_docs d ON d.id = ip.invoice_id
WHERE t.deleted_at IS NULL AND NOT t.is_void;

CREATE OR REPLACE VIEW public.v_customer_balances WITH (security_invoker = true) AS
SELECT p.id, p.code, p.name, p.contact_person, p.phone, p.email, p.gstin, p.active, p.place_of_supply, p.payment_terms,
       p.customer_kind, p.gst_treatment, p.address, p.shipping_address, p.pan,
       coalesce(iv.invoiced, 0)  AS total_invoiced,
       coalesce(iv.balance, 0)   AS receivables,
       coalesce(iv.overdue, 0)   AS overdue,
       coalesce(iv.count_open, 0) AS open_invoices,
       coalesce(py.received, 0)  AS total_received,
       coalesce(py.tds, 0)       AS total_tds,
       coalesce(py.unapplied, 0) AS unused_credits,
       py.last_paid
FROM parties p
LEFT JOIN LATERAL (
  SELECT sum(total) AS invoiced, sum(balance_due) AS balance,
         sum(balance_due) FILTER (WHERE display_status = 'overdue') AS overdue,
         count(*) FILTER (WHERE balance_due > 0.001) AS count_open
  FROM v_sales_docs WHERE customer_id = p.id AND doc_type = 'invoice' AND NOT is_void AND status <> 'draft'
) iv ON true
LEFT JOIN LATERAL (
  SELECT sum(t.amount) AS received, sum(t.tds_amount) AS tds, sum(t.unapplied) AS unapplied, max(t.txn_date) AS last_paid
  FROM v_transactions t WHERE t.party_id = p.id AND NOT t.is_void AND t.category = 'client_receipt'
) py ON true
WHERE p.deleted_at IS NULL AND p.type = 'client';

-- Money received per project: what was paid on the project's invoices + advances tagged to the project.
CREATE OR REPLACE VIEW public.v_project_receipts WITH (security_invoker = true) AS
SELECT coalesce(d.project_id, t.project_id) AS project_id, t.id AS transaction_id, t.txn_date, ip.amount, 'invoice'::text AS kind, d.id AS invoice_id
FROM invoice_payments ip
JOIN transactions t ON t.id = ip.transaction_id
JOIN sales_docs d ON d.id = ip.invoice_id
WHERE NOT t.is_void AND t.deleted_at IS NULL AND d.deleted_at IS NULL
UNION ALL
SELECT t.project_id, t.id, t.txn_date, t.amount + t.tds_amount - coalesce(x.applied, 0), 'advance', NULL
FROM transactions t
LEFT JOIN LATERAL (SELECT sum(amount) AS applied FROM invoice_payments WHERE transaction_id = t.id) x ON true
WHERE t.category = 'client_receipt' AND NOT t.is_void AND t.deleted_at IS NULL
  AND t.amount + t.tds_amount - coalesce(x.applied, 0) > 0.001;

CREATE OR REPLACE VIEW public.v_project_summary WITH (security_invoker = true) AS
SELECT pr.id, pr.code, pr.name, pr.kind, pr.status, pr.progress, pr.start_date, pr.end_date, pr.client_id, c.name AS client_name,
       coalesce(f.contract_value, 0) AS base_contract,
       coalesce(v.approved, 0) AS variations,
       coalesce(f.contract_value, 0) + coalesce(v.approved, 0) AS contract_value,
       coalesce(rc.received, 0) AS received,
       greatest(coalesce(f.contract_value, 0) + coalesce(v.approved, 0) - coalesce(rc.received, 0), 0) AS receivable,
       coalesce(bm.material, 0) AS material_cost,
       coalesce(bm.contractor, 0) AS contractor_cost,
       coalesce(lb.labour, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) AS labour_cost,
       coalesce(ex.expenses, 0) AS other_expenses,
       coalesce(bm.material, 0) + coalesce(bm.contractor, 0) + coalesce(lb.labour, 0) + coalesce(adj.allow, 0) - coalesce(adj.ded, 0) + coalesce(ex.expenses, 0) AS total_cost,
       coalesce(bm.pending, 0) AS bills_pending,
       coalesce(lb.days, 0) AS labour_days,
       coalesce(si.invoiced, 0) AS invoiced,
       coalesce(si.taxable, 0) AS invoiced_taxable,
       coalesce(si.balance, 0) AS invoice_balance
FROM projects pr
LEFT JOIN parties c ON c.id = pr.client_id
LEFT JOIN project_financials f ON f.project_id = pr.id
LEFT JOIN LATERAL (SELECT sum(amount) AS approved FROM project_variations WHERE project_id = pr.id AND status = 'approved' AND deleted_at IS NULL) v ON true
LEFT JOIN LATERAL (SELECT sum(amount) AS received FROM v_project_receipts WHERE project_id = pr.id) rc ON true
LEFT JOIN LATERAL (
  SELECT sum(subtotal + tax_amount - other_deductions) FILTER (WHERE bill_type = 'supplier') AS material,
         sum(subtotal + tax_amount - other_deductions) FILTER (WHERE bill_type = 'contractor') AS contractor,
         sum(balance) AS pending
  FROM v_bill_balances WHERE project_id = pr.id AND NOT is_void
) bm ON true
LEFT JOIN LATERAL (SELECT sum(wage) AS labour, sum(day_value) AS days FROM v_wage_lines WHERE project_id = pr.id) lb ON true
LEFT JOIN LATERAL (
  SELECT sum(amount) FILTER (WHERE kind = 'allowance') AS allow, sum(amount) FILTER (WHERE kind = 'deduction') AS ded
  FROM wage_adjustments WHERE project_id = pr.id AND deleted_at IS NULL
) adj ON true
LEFT JOIN LATERAL (SELECT sum(amount) AS expenses FROM transactions WHERE project_id = pr.id AND category = 'expense' AND NOT is_void AND deleted_at IS NULL) ex ON true
LEFT JOIN LATERAL (
  SELECT sum(total) AS invoiced, sum(subtotal) AS taxable, sum(balance_due) AS balance
  FROM v_sales_docs WHERE project_id = pr.id AND doc_type = 'invoice' AND NOT is_void AND status <> 'draft'
) si ON true
WHERE pr.deleted_at IS NULL AND public.is_fin();

-- ---------- 13. security ----------
ALTER TABLE public.sales_items      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_docs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_doc_items  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_payments ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY fin_read   ON public.sales_items FOR SELECT TO authenticated USING (is_fin() AND deleted_at IS NULL);
  CREATE POLICY fin_insert ON public.sales_items FOR INSERT TO authenticated WITH CHECK (is_fin());
  CREATE POLICY fin_update ON public.sales_items FOR UPDATE TO authenticated USING (is_fin() AND deleted_at IS NULL) WITH CHECK (is_fin());
  CREATE POLICY fin_read   ON public.sales_docs FOR SELECT TO authenticated USING (is_fin() AND deleted_at IS NULL);
  CREATE POLICY fin_read   ON public.sales_doc_items FOR SELECT TO authenticated USING (is_fin());
  CREATE POLICY fin_read   ON public.invoice_payments FOR SELECT TO authenticated USING (is_fin());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON public.sales_items TO authenticated;
GRANT SELECT ON public.sales_docs, public.sales_doc_items, public.invoice_payments TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.sales_docs, public.sales_doc_items, public.invoice_payments FROM authenticated;
REVOKE DELETE ON public.sales_items FROM authenticated;
REVOKE ALL ON public.sales_items, public.sales_docs, public.sales_doc_items, public.invoice_payments FROM anon;
GRANT SELECT ON public.v_transactions, public.v_party_balances, public.v_sales_docs, public.v_invoice_payments,
  public.v_customer_balances, public.v_project_receipts, public.v_project_summary TO authenticated;
REVOKE ALL ON public.v_transactions, public.v_party_balances, public.v_sales_docs, public.v_invoice_payments,
  public.v_customer_balances, public.v_project_receipts FROM anon;

-- ---------- 14. void / delete / restore include sales ----------
CREATE OR REPLACE FUNCTION public.void_record(p_table text, p_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t transactions; d sales_docs;
BEGIN
  PERFORM require_fin();
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Give a reason for voiding.'; END IF;
  IF p_table = 'transactions' THEN
    SELECT * INTO t FROM transactions WHERE id = p_id AND deleted_at IS NULL;
    IF t.id IS NULL THEN RAISE EXCEPTION 'Entry not found.'; END IF;
    IF t.is_void THEN RAISE EXCEPTION 'Already void.'; END IF;
    PERFORM set_config('app.system', 'on', true);
    DELETE FROM payment_allocations WHERE transaction_id = p_id;
    DELETE FROM invoice_payments WHERE transaction_id = p_id;
    PERFORM set_config('app.system', 'off', true);
    UPDATE transactions SET is_void = true, void_reason = p_reason, voided_at = now(), voided_by = auth.uid()
     WHERE id = p_id OR (t.batch_id IS NOT NULL AND batch_id = t.batch_id AND category IN ('transfer_in', 'transfer_out') AND t.category IN ('transfer_in', 'transfer_out'));
  ELSIF p_table = 'bills' THEN
    IF EXISTS (SELECT 1 FROM payment_allocations pa JOIN transactions x ON x.id = pa.transaction_id WHERE pa.bill_id = p_id AND NOT x.is_void AND x.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'This bill has payments applied. Remove or void those payments first.';
    END IF;
    UPDATE bills SET is_void = true, void_reason = p_reason, voided_at = now(), voided_by = auth.uid() WHERE id = p_id AND NOT is_void;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bill not found or already void.'; END IF;
  ELSIF p_table = 'sales_docs' THEN
    SELECT * INTO d FROM sales_docs WHERE id = p_id AND deleted_at IS NULL;
    IF d.id IS NULL OR d.is_void THEN RAISE EXCEPTION 'Document not found or already void.'; END IF;
    IF d.doc_type = 'quote' THEN RAISE EXCEPTION 'A quote is not voided — mark it declined or delete it.'; END IF;
    IF d.doc_type = 'invoice' AND invoice_paid(p_id) > 0 THEN
      RAISE EXCEPTION 'Payments are recorded on this invoice. Remove them from the invoice first.';
    END IF;
    IF d.doc_type = 'sales_order' AND EXISTS (SELECT 1 FROM sales_docs WHERE sales_order_id = p_id AND deleted_at IS NULL AND NOT is_void) THEN
      RAISE EXCEPTION 'Invoices are raised from this sales order. Void those invoices first.';
    END IF;
    UPDATE sales_docs SET is_void = true, void_reason = p_reason, voided_at = now(), voided_by = auth.uid() WHERE id = p_id;
    PERFORM recalc_sales_order(d.sales_order_id);
    PERFORM recalc_quote(coalesce(d.quote_id, (SELECT quote_id FROM sales_docs WHERE id = d.sales_order_id)));
  ELSE
    RAISE EXCEPTION 'Only payments/entries, bills, invoices and sales orders can be voided.';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.unvoid_record(p_table text, p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t transactions; d sales_docs; pend numeric;
BEGIN
  PERFORM require_fin();
  IF p_table = 'transactions' THEN
    SELECT * INTO t FROM transactions WHERE id = p_id;
    UPDATE transactions SET is_void = false, void_reason = NULL, voided_at = NULL, voided_by = NULL
     WHERE id = p_id OR (t.batch_id IS NOT NULL AND batch_id = t.batch_id AND category IN ('transfer_in', 'transfer_out') AND t.category IN ('transfer_in', 'transfer_out'));
  ELSIF p_table = 'bills' THEN
    IF EXISTS (SELECT 1 FROM bills b WHERE b.id = p_id AND b.grn_id IS NOT NULL
               AND EXISTS (SELECT 1 FROM bills b2 WHERE b2.grn_id = b.grn_id AND b2.id <> b.id AND NOT b2.is_void AND b2.deleted_at IS NULL)) THEN
      RAISE EXCEPTION 'Another bill already exists for this goods receipt.';
    END IF;
    UPDATE bills SET is_void = false, void_reason = NULL, voided_at = NULL, voided_by = NULL WHERE id = p_id;
  ELSIF p_table = 'sales_docs' THEN
    SELECT * INTO d FROM sales_docs WHERE id = p_id AND deleted_at IS NULL;
    IF d.id IS NULL OR NOT d.is_void THEN RAISE EXCEPTION 'Document not found or not void.'; END IF;
    -- an invoice from a sales order may not bill more than the order still has open
    IF d.sales_order_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM sales_doc_items i JOIN sales_doc_items s ON s.id = i.source_item_id
        WHERE i.doc_id = p_id AND i.qty > s.qty - coalesce((SELECT sum(x.qty) FROM sales_doc_items x JOIN sales_docs dd ON dd.id = x.doc_id
                                                           WHERE x.source_item_id = s.id AND dd.id <> p_id AND dd.deleted_at IS NULL AND NOT dd.is_void), 0) + 0.0005) THEN
      RAISE EXCEPTION 'Those sales order lines were invoiced again meanwhile; this invoice cannot be restored.';
    END IF;
    UPDATE sales_docs SET is_void = false, void_reason = NULL, voided_at = NULL, voided_by = NULL WHERE id = p_id;
    PERFORM recalc_sales_order(d.sales_order_id);
    PERFORM recalc_quote(coalesce(d.quote_id, (SELECT quote_id FROM sales_docs WHERE id = d.sales_order_id)));
  ELSE RAISE EXCEPTION 'Not voidable.'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.soft_delete(p_table text, p_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int; msg text := NULL; v_po uuid; v_bill uuid; d sales_docs;
BEGIN
  IF p_table = 'material_requests' THEN
    PERFORM require_staff();
    IF NOT is_fin() AND NOT EXISTS (SELECT 1 FROM material_requests WHERE id = p_id AND created_by = auth.uid() AND status = 'pending') THEN
      RAISE EXCEPTION 'You can only delete your own pending indents.';
    END IF;
  ELSE
    PERFORM require_fin();
  END IF;
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Give a reason for deleting.'; END IF;
  IF p_table NOT IN ('parties','teams','employees','machines','materials','job_types','expense_categories','projects','project_variations',
                     'money_accounts','transactions','cash_counts','material_requests','purchase_orders','goods_receipts','work_orders',
                     'bills','attendance','wage_adjustments','sales_docs','sales_items') THEN
    RAISE EXCEPTION 'Deleting from % is not allowed.', p_table;
  END IF;

  IF p_table = 'parties' THEN
    SELECT count(*) INTO n FROM (
      SELECT 1 FROM transactions WHERE party_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM bills WHERE party_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM purchase_orders WHERE supplier_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM work_orders WHERE contractor_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM sales_docs WHERE customer_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM projects WHERE client_id = p_id AND deleted_at IS NULL) x;
    IF n > 0 THEN msg := format('it is used in %s record(s). Mark it inactive instead.', n); END IF;
  ELSIF p_table = 'employees' THEN
    SELECT count(*) INTO n FROM (SELECT 1 FROM attendance WHERE employee_id = p_id AND deleted_at IS NULL UNION ALL
                                 SELECT 1 FROM transactions WHERE employee_id = p_id AND deleted_at IS NULL) x;
    IF n > 0 THEN msg := format('this worker has %s attendance/payment record(s). Mark inactive instead.', n); END IF;
  ELSIF p_table = 'teams' THEN
    SELECT count(*) INTO n FROM employees WHERE team_id = p_id AND deleted_at IS NULL;
    IF n > 0 THEN msg := format('%s worker(s) are in this team. Move them first.', n); END IF;
  ELSIF p_table = 'projects' THEN
    SELECT count(*) INTO n FROM (
      SELECT 1 FROM transactions WHERE project_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM bills WHERE project_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM purchase_orders WHERE project_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM work_orders WHERE project_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM attendance WHERE project_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM sales_docs WHERE project_id = p_id AND deleted_at IS NULL UNION ALL
      SELECT 1 FROM material_requests WHERE project_id = p_id AND deleted_at IS NULL) x;
    IF n > 0 THEN msg := format('it has %s linked record(s). Mark it completed instead.', n); END IF;
  ELSIF p_table = 'money_accounts' THEN
    SELECT count(*) INTO n FROM transactions WHERE account_id = p_id AND deleted_at IS NULL;
    IF n > 0 THEN msg := format('it has %s entries. Mark it inactive instead.', n); END IF;
  ELSIF p_table = 'purchase_orders' THEN
    SELECT count(*) INTO n FROM goods_receipts WHERE po_id = p_id AND deleted_at IS NULL;
    IF n > 0 THEN msg := format('%s goods receipt(s) are linked. Delete them first or close the PO.', n); END IF;
  ELSIF p_table = 'material_requests' THEN
    SELECT count(*) INTO n FROM purchase_orders WHERE request_id = p_id AND deleted_at IS NULL;
    IF n > 0 THEN msg := format('%s purchase order(s) were raised from it.', n); END IF;
  ELSIF p_table = 'work_orders' THEN
    SELECT count(*) INTO n FROM bills WHERE work_order_id = p_id AND deleted_at IS NULL AND NOT is_void;
    IF n > 0 THEN msg := format('%s bill(s) are linked. Void them first or mark the WO cancelled.', n); END IF;
  ELSIF p_table = 'bills' THEN
    SELECT count(*) INTO n FROM payment_allocations pa JOIN transactions x ON x.id = pa.transaction_id WHERE pa.bill_id = p_id AND NOT x.is_void AND x.deleted_at IS NULL;
    IF n > 0 THEN msg := format('%s payment(s) are applied to it. Remove them first.', n); END IF;
  ELSIF p_table = 'goods_receipts' THEN
    SELECT b.id INTO v_bill FROM bills b WHERE b.grn_id = p_id AND b.deleted_at IS NULL AND NOT b.is_void LIMIT 1;
    IF v_bill IS NOT NULL AND EXISTS (SELECT 1 FROM payment_allocations pa JOIN transactions x ON x.id = pa.transaction_id WHERE pa.bill_id = v_bill AND NOT x.is_void AND x.deleted_at IS NULL) THEN
      msg := 'its bill has payments applied. Remove them first.';
    END IF;
  ELSIF p_table = 'sales_docs' THEN
    SELECT * INTO d FROM sales_docs WHERE id = p_id AND deleted_at IS NULL;
    IF d.doc_type = 'invoice' AND invoice_paid(p_id) > 0 THEN
      msg := 'payments are recorded on this invoice. Remove them first.';
    ELSIF d.doc_type = 'sales_order' AND EXISTS (SELECT 1 FROM sales_docs WHERE sales_order_id = p_id AND deleted_at IS NULL) THEN
      msg := 'invoices were raised from this sales order. Delete them first.';
    ELSIF d.doc_type = 'quote' AND EXISTS (SELECT 1 FROM sales_docs WHERE quote_id = p_id AND deleted_at IS NULL) THEN
      msg := 'a sales order or invoice was made from this quote. Delete that first.';
    END IF;
  END IF;
  IF msg IS NOT NULL THEN RAISE EXCEPTION 'Cannot delete: %', msg; END IF;

  IF p_table = 'transactions' THEN
    PERFORM set_config('app.system', 'on', true);
    DELETE FROM payment_allocations WHERE transaction_id = p_id;
    DELETE FROM invoice_payments WHERE transaction_id = p_id;
    PERFORM set_config('app.system', 'off', true);
  ELSIF p_table = 'goods_receipts' THEN
    SELECT po_id INTO v_po FROM goods_receipts WHERE id = p_id;
    UPDATE bills SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = 'Goods receipt deleted: ' || p_reason
     WHERE grn_id = p_id AND deleted_at IS NULL;
  END IF;

  EXECUTE format('UPDATE public.%I SET deleted_at = now(), deleted_by = $1, delete_reason = $2 WHERE id = $3 AND deleted_at IS NULL', p_table)
    USING auth.uid(), p_reason, p_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RAISE EXCEPTION 'Record not found or already deleted.'; END IF;
  IF p_table = 'transactions' THEN
    UPDATE transactions t SET deleted_at = now(), deleted_by = auth.uid(), delete_reason = p_reason
    FROM transactions s WHERE s.id = p_id AND s.batch_id IS NOT NULL AND t.batch_id = s.batch_id AND t.id <> s.id
      AND t.category IN ('transfer_in', 'transfer_out') AND t.deleted_at IS NULL;
  END IF;
  IF v_po IS NOT NULL THEN PERFORM recalc_po(v_po); END IF;
  IF p_table = 'sales_docs' THEN
    PERFORM recalc_sales_order(d.sales_order_id);
    PERFORM recalc_quote(coalesce(d.quote_id, (SELECT quote_id FROM sales_docs WHERE id = d.sales_order_id)));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.restore_record(p_table text, p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int; v_po uuid; d sales_docs;
BEGIN
  PERFORM require_fin();
  IF p_table NOT IN ('parties','teams','employees','machines','materials','job_types','expense_categories','projects','project_variations',
                     'money_accounts','transactions','cash_counts','material_requests','purchase_orders','goods_receipts','work_orders',
                     'bills','attendance','wage_adjustments','sales_docs','sales_items') THEN
    RAISE EXCEPTION 'Restoring % is not allowed.', p_table;
  END IF;
  IF p_table = 'sales_docs' THEN
    SELECT * INTO d FROM sales_docs WHERE id = p_id;
    IF d.sales_order_id IS NOT NULL AND NOT d.is_void AND EXISTS (
        SELECT 1 FROM sales_doc_items i JOIN sales_doc_items s ON s.id = i.source_item_id
        WHERE i.doc_id = p_id AND i.qty > s.qty - coalesce((SELECT sum(x.qty) FROM sales_doc_items x JOIN sales_docs dd ON dd.id = x.doc_id
                                                           WHERE x.source_item_id = s.id AND dd.id <> p_id AND dd.deleted_at IS NULL AND NOT dd.is_void), 0) + 0.0005) THEN
      RAISE EXCEPTION 'Those sales order lines were invoiced again meanwhile; this invoice cannot be restored.';
    END IF;
  END IF;
  BEGIN
    EXECUTE format('UPDATE public.%I SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL WHERE id = $1 AND deleted_at IS NOT NULL', p_table) USING p_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Cannot restore: an active record with the same name/number/date already exists.';
  END;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RAISE EXCEPTION 'Record not found or not deleted.'; END IF;
  IF p_table = 'goods_receipts' THEN
    UPDATE bills SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL WHERE grn_id = p_id AND delete_reason LIKE 'Goods receipt deleted:%';
    SELECT po_id INTO v_po FROM goods_receipts WHERE id = p_id;
    IF v_po IS NOT NULL THEN PERFORM recalc_po(v_po); END IF;
  ELSIF p_table = 'transactions' THEN
    UPDATE transactions t SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
    FROM transactions s WHERE s.id = p_id AND s.batch_id IS NOT NULL AND t.batch_id = s.batch_id AND t.category IN ('transfer_in', 'transfer_out');
  ELSIF p_table = 'sales_docs' THEN
    PERFORM recalc_sales_order(d.sales_order_id);
    PERFORM recalc_quote(coalesce(d.quote_id, (SELECT quote_id FROM sales_docs WHERE id = d.sales_order_id)));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.list_deleted()
RETURNS TABLE (table_name text, id uuid, label text, deleted_at timestamptz, deleted_by_name text, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
BEGIN
  PERFORM require_fin();
  RETURN QUERY
  SELECT x.t, x.id, x.label, x.deleted_at, p.full_name, x.reason FROM (
    SELECT 'parties'::text t, id, type::text || ': ' || name label, deleted_at, deleted_by, delete_reason reason FROM parties WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'employees', id, code || ' ' || name, deleted_at, deleted_by, delete_reason FROM employees WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'teams', id, name, deleted_at, deleted_by, delete_reason FROM teams WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'projects', id, code || ' ' || name, deleted_at, deleted_by, delete_reason FROM projects WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'project_variations', id, var_no || ' ' || description, deleted_at, deleted_by, delete_reason FROM project_variations WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'money_accounts', id, name, deleted_at, deleted_by, delete_reason FROM money_accounts WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'transactions', id, txn_no || ' ' || category::text || ' ₹' || amount, deleted_at, deleted_by, delete_reason FROM transactions WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'material_requests', id, req_no, deleted_at, deleted_by, delete_reason FROM material_requests WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'purchase_orders', id, po_no, deleted_at, deleted_by, delete_reason FROM purchase_orders WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'goods_receipts', id, grn_no, deleted_at, deleted_by, delete_reason FROM goods_receipts WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'work_orders', id, wo_no, deleted_at, deleted_by, delete_reason FROM work_orders WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'bills', id, bill_no || ' ₹' || total, deleted_at, deleted_by, delete_reason FROM bills WHERE deleted_at IS NOT NULL AND coalesce(delete_reason, '') NOT LIKE 'Goods receipt deleted:%'
    UNION ALL SELECT 'attendance', a.id, e.name || ' ' || a.work_date, a.deleted_at, a.deleted_by, a.delete_reason FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE a.deleted_at IS NOT NULL
    UNION ALL SELECT 'wage_adjustments', id, label || ' ₹' || amount, deleted_at, deleted_by, delete_reason FROM wage_adjustments WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'machines', id, name, deleted_at, deleted_by, delete_reason FROM machines WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'cash_counts', id, 'Cash count ' || count_date, deleted_at, deleted_by, delete_reason FROM cash_counts WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'sales_docs', id, CASE doc_type WHEN 'quote' THEN 'Quote ' WHEN 'sales_order' THEN 'Sales order ' ELSE 'Invoice ' END || doc_no || ' ₹' || total, deleted_at, deleted_by, delete_reason FROM sales_docs WHERE deleted_at IS NOT NULL
    UNION ALL SELECT 'sales_items', id, 'Item: ' || name, deleted_at, deleted_by, delete_reason FROM sales_items WHERE deleted_at IS NOT NULL
  ) x LEFT JOIN profiles p ON p.id = x.deleted_by
  ORDER BY x.deleted_at DESC;
END $$;

-- ---------- 15. global search finds invoices, quotes, sales orders ----------
CREATE OR REPLACE FUNCTION public.search_all(q text)
RETURNS TABLE (kind text, id uuid, title text, subtitle text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
#variable_conflict use_column
DECLARE pat text := '%' || lower(trim(coalesce(q, ''))) || '%'; fin boolean := is_fin();
BEGIN
  PERFORM require_staff();
  IF length(trim(coalesce(q, ''))) < 2 THEN RETURN; END IF;
  RETURN QUERY
  (SELECT 'project', p.id, p.code || ' · ' || p.name, p.status FROM projects p WHERE p.deleted_at IS NULL AND (lower(p.name) LIKE pat OR lower(p.code) LIKE pat) LIMIT 5)
  UNION ALL
  (SELECT 'employee', e.id, e.name, e.code FROM employees e WHERE e.deleted_at IS NULL AND (lower(e.name) LIKE pat OR lower(e.code) LIKE pat) LIMIT 5)
  UNION ALL
  (SELECT x.type::text, x.id, x.name, coalesce(x.phone, '') FROM parties x WHERE x.deleted_at IS NULL AND (fin OR x.type <> 'client') AND lower(x.name) LIKE pat LIMIT 5)
  UNION ALL
  (SELECT s.doc_type, s.id, s.doc_no, c.name || ' · ₹' || s.total FROM sales_docs s JOIN parties c ON c.id = s.customer_id
    WHERE fin AND s.deleted_at IS NULL AND (lower(s.doc_no) LIKE pat OR lower(coalesce(s.reference_no, '')) LIKE pat OR lower(coalesce(s.subject, '')) LIKE pat) LIMIT 5)
  UNION ALL
  (SELECT 'indent', m.id, m.req_no, m.status FROM material_requests m WHERE m.deleted_at IS NULL AND lower(m.req_no) LIKE pat LIMIT 3)
  UNION ALL
  (SELECT 'grn', g.id, g.grn_no, to_char(g.grn_date, 'DD Mon YYYY') FROM goods_receipts g WHERE g.deleted_at IS NULL AND (lower(g.grn_no) LIKE pat OR lower(coalesce(g.challan_no, '')) LIKE pat) LIMIT 3)
  UNION ALL
  (SELECT 'po', po.id, po.po_no, po.status FROM purchase_orders po WHERE fin AND po.deleted_at IS NULL AND lower(po.po_no) LIKE pat LIMIT 3)
  UNION ALL
  (SELECT 'bill', b.id, b.bill_no, coalesce(b.vendor_ref, '') FROM bills b WHERE fin AND b.deleted_at IS NULL AND (lower(b.bill_no) LIKE pat OR lower(coalesce(b.vendor_ref, '')) LIKE pat) LIMIT 3)
  UNION ALL
  (SELECT 'work_order', w.id, w.wo_no, w.description FROM work_orders w WHERE fin AND w.deleted_at IS NULL AND (lower(w.wo_no) LIKE pat OR lower(w.description) LIKE pat) LIMIT 3)
  UNION ALL
  (SELECT 'transaction', t.id, t.txn_no, t.category::text || ' ₹' || t.amount FROM transactions t WHERE fin AND t.deleted_at IS NULL AND (lower(t.txn_no) LIKE pat OR lower(coalesce(t.reference, '')) LIKE pat) LIMIT 3);
END $$;

-- ---------- 16. dashboard: receivables now come from invoices ----------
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
    -- what customers owe on invoices (Zoho "Total receivables"), plus contract figures for the MD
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

-- ---------- 17. grants for the new functions ----------
REVOKE ALL ON FUNCTION public.next_sales_no(text), public.recalc_sales_order(uuid), public.recalc_quote(uuid),
  public.log_payment_change(uuid, text, text), public.tg_invoice_pay_guard(), public.tg_audit_invpay() FROM anon, public, authenticated;
REVOKE ALL ON FUNCTION public.save_sales_doc(uuid, jsonb, jsonb), public.set_sales_status(uuid, text), public.save_customer_payment(uuid, jsonb),
  public.apply_invoice_credit(uuid, jsonb), public.remove_invoice_payment(uuid), public.peek_sales_no(text),
  public.company_state(), public.invoice_paid(uuid), public.payment_alloc_text(uuid) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.save_sales_doc(uuid, jsonb, jsonb), public.set_sales_status(uuid, text), public.save_customer_payment(uuid, jsonb),
  public.apply_invoice_credit(uuid, jsonb), public.remove_invoice_payment(uuid), public.peek_sales_no(text),
  public.company_state(), public.invoice_paid(uuid), public.payment_alloc_text(uuid) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

COMMIT;
