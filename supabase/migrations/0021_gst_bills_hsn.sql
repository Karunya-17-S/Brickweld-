-- 0021 · GST bills: one source of truth for every GST figure · HSN on purchase lines · bill edits keep their links (2 Jan 2027)
-- v_gst_lines  : every line that carries GST (id = the line's id) (sales invoices = output; supplier / contractor / expense shop bills = input),
--                with CGST / SGST / IGST worked out in the database, so the GST summary, the GST bills tab and the
--                bill lists all add up the same figures to the paisa.
-- v_gst_docs   : one row per bill / invoice (no-GST supplier and contractor bills included, so they can be seen as no-GST).
-- v_bills_gst  : the bill list (v_bill_balances) + its GST columns and the supplier's GSTIN.
-- save_purchase_order / save_bill now keep the HSN typed on each line; an edited bill keeps its goods-receipt links.
-- Safe to run more than once. Run in the Supabase SQL Editor ("Run without RLS").
BEGIN;

-- ---------- CGST / SGST / IGST of one line (halves: CGST rounded, SGST = the rest, so they always add to the tax)
CREATE OR REPLACE FUNCTION public.gst_half(p_tax numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT round(coalesce(p_tax, 0) / 2, 2)
$$;

DROP VIEW IF EXISTS public.v_bills_gst;
DROP VIEW IF EXISTS public.v_gst_docs;
DROP VIEW IF EXISTS public.v_gst_lines;

CREATE VIEW public.v_gst_lines WITH (security_invoker = true) AS
  -- output: sent sales invoices (drafts and void left out)
  SELECT i.id, 'out'::text AS side, 'sales'::text AS source, d.id AS doc_id, d.doc_no, d.doc_date, d.project_id, d.customer_id AS party_id,
         d.gst_type, i.gst_percent, i.amount, i.tax, i.hsn,
         CASE WHEN d.gst_type = 'inter' THEN 0 ELSE gst_half(i.tax) END AS cgst,
         CASE WHEN d.gst_type = 'inter' THEN 0 ELSE i.tax - gst_half(i.tax) END AS sgst,
         CASE WHEN d.gst_type = 'inter' THEN i.tax ELSE 0 END AS igst
  FROM sales_docs d JOIN sales_doc_items i ON i.doc_id = d.id
  WHERE d.doc_type = 'invoice' AND d.status <> 'draft' AND NOT d.is_void AND d.deleted_at IS NULL AND i.gst_percent <> 0 AND is_fin()
  UNION ALL
  -- input: supplier and contractor bills
  SELECT i.id, 'in', b.bill_type::text, b.id, b.bill_no, b.bill_date, b.project_id, b.party_id,
         coalesce(b.gst_type, 'intra'), i.gst_percent, i.amount, i.tax, i.hsn,
         CASE WHEN b.gst_type = 'inter' THEN 0 ELSE gst_half(i.tax) END,
         CASE WHEN b.gst_type = 'inter' THEN 0 ELSE i.tax - gst_half(i.tax) END,
         CASE WHEN b.gst_type = 'inter' THEN i.tax ELSE 0 END
  FROM bills b JOIN bill_items i ON i.bill_id = b.id
  WHERE NOT b.is_void AND b.deleted_at IS NULL AND i.gst_percent <> 0 AND is_fin()
  UNION ALL
  -- input: expense shop bills
  SELECT i.id, 'in', 'expense', t.id, t.txn_no, t.txn_date, t.project_id, t.party_id,
         coalesce(eb.gst_type, 'intra'), i.gst_percent, i.amount, i.tax, i.hsn,
         CASE WHEN eb.gst_type = 'inter' THEN 0 ELSE gst_half(i.tax) END,
         CASE WHEN eb.gst_type = 'inter' THEN 0 ELSE i.tax - gst_half(i.tax) END,
         CASE WHEN eb.gst_type = 'inter' THEN i.tax ELSE 0 END
  FROM transactions t JOIN expense_items i ON i.transaction_id = t.id LEFT JOIN expense_bills eb ON eb.transaction_id = t.id
  WHERE t.category::text = 'expense' AND NOT t.is_void AND t.deleted_at IS NULL AND i.gst_percent <> 0 AND is_fin();

CREATE VIEW public.v_gst_docs WITH (security_invoker = true) AS
  -- supplier and contractor bills: all of them (a bill with no GST is listed, marked no-GST)
  SELECT 'in'::text AS side, b.bill_type::text AS source, b.id, b.bill_no AS doc_no, b.bill_date AS doc_date, b.vendor_ref,
         b.party_id, p.name AS party_name, nullif(trim(p.gstin), '') AS gstin, b.project_id, b.project_code, b.gst_type,
         NULL::text AS place_of_supply,
         coalesce(l.taxable, 0) AS taxable, coalesce(l.non_gst, 0) AS non_gst,
         coalesce(l.cgst, 0) AS cgst, coalesce(l.sgst, 0) AS sgst, coalesce(l.igst, 0) AS igst, coalesce(l.gst, 0) AS gst,
         coalesce(l.rates, '{}') AS rates, b.round_off, b.retention, b.total, b.paid, b.balance, b.status::text AS status, l.lines_no_hsn
  FROM v_bill_balances b
  LEFT JOIN parties p ON p.id = b.party_id
  LEFT JOIN LATERAL (
    SELECT sum(i.amount) FILTER (WHERE i.gst_percent <> 0) AS taxable, sum(i.amount) FILTER (WHERE i.gst_percent = 0) AS non_gst,
           sum(CASE WHEN b.gst_type = 'inter' THEN 0 ELSE gst_half(i.tax) END) FILTER (WHERE i.gst_percent <> 0) AS cgst,
           sum(CASE WHEN b.gst_type = 'inter' THEN 0 ELSE i.tax - gst_half(i.tax) END) FILTER (WHERE i.gst_percent <> 0) AS sgst,
           sum(CASE WHEN b.gst_type = 'inter' THEN i.tax ELSE 0 END) FILTER (WHERE i.gst_percent <> 0) AS igst,
           sum(i.tax) FILTER (WHERE i.gst_percent <> 0) AS gst,
           array_agg(DISTINCT i.gst_percent ORDER BY i.gst_percent) FILTER (WHERE i.gst_percent <> 0) AS rates,
           count(*) FILTER (WHERE i.gst_percent <> 0 AND coalesce(i.hsn, '') = '') AS lines_no_hsn
    FROM bill_items i WHERE i.bill_id = b.id) l ON true
  WHERE NOT b.is_void AND is_fin()
  UNION ALL
  -- expense shop bills that carry GST
  SELECT 'in', 'expense', t.id, t.txn_no, t.txn_date, t.reference, t.party_id, coalesce(nullif(eb.vendor_name, ''), p.name),
         nullif(trim(coalesce(eb.vendor_gstin, p.gstin)), ''), t.project_id, pr.code, coalesce(eb.gst_type, 'intra'), NULL,
         l.taxable, coalesce(l.non_gst, 0), l.cgst, l.sgst, l.igst, l.gst, l.rates, 0, 0, t.amount, t.amount, 0, 'paid', l.lines_no_hsn
  FROM transactions t
  LEFT JOIN expense_bills eb ON eb.transaction_id = t.id
  LEFT JOIN parties p ON p.id = t.party_id
  LEFT JOIN projects pr ON pr.id = t.project_id
  JOIN LATERAL (
    SELECT sum(i.amount) FILTER (WHERE i.gst_percent <> 0) AS taxable, sum(i.amount) FILTER (WHERE i.gst_percent = 0) AS non_gst,
           sum(CASE WHEN eb.gst_type = 'inter' THEN 0 ELSE gst_half(i.tax) END) FILTER (WHERE i.gst_percent <> 0) AS cgst,
           sum(CASE WHEN eb.gst_type = 'inter' THEN 0 ELSE i.tax - gst_half(i.tax) END) FILTER (WHERE i.gst_percent <> 0) AS sgst,
           sum(CASE WHEN eb.gst_type = 'inter' THEN i.tax ELSE 0 END) FILTER (WHERE i.gst_percent <> 0) AS igst,
           sum(i.tax) FILTER (WHERE i.gst_percent <> 0) AS gst,
           array_agg(DISTINCT i.gst_percent ORDER BY i.gst_percent) FILTER (WHERE i.gst_percent <> 0) AS rates,
           count(*) FILTER (WHERE i.gst_percent <> 0 AND coalesce(i.hsn, '') = '') AS lines_no_hsn
    FROM expense_items i WHERE i.transaction_id = t.id) l ON l.gst IS NOT NULL
  WHERE t.category::text = 'expense' AND NOT t.is_void AND t.deleted_at IS NULL AND is_fin()
  UNION ALL
  -- sales invoices (sent)
  SELECT 'out', 'sales', d.id, d.doc_no, d.doc_date, d.reference_no, d.customer_id, p.name, nullif(trim(coalesce(d.customer_gstin, p.gstin)), ''),
         d.project_id, pr.code, d.gst_type, d.place_of_supply,
         coalesce(l.taxable, 0), coalesce(l.non_gst, 0), coalesce(l.cgst, 0), coalesce(l.sgst, 0), coalesce(l.igst, 0), coalesce(l.gst, 0),
         coalesce(l.rates, '{}'), d.adjustment, 0, d.total, NULL, NULL, d.status::text, l.lines_no_hsn
  FROM sales_docs d
  LEFT JOIN parties p ON p.id = d.customer_id
  LEFT JOIN projects pr ON pr.id = d.project_id
  LEFT JOIN LATERAL (
    SELECT sum(i.amount) FILTER (WHERE i.gst_percent <> 0) AS taxable, sum(i.amount) FILTER (WHERE i.gst_percent = 0) AS non_gst,
           sum(CASE WHEN d.gst_type = 'inter' THEN 0 ELSE gst_half(i.tax) END) FILTER (WHERE i.gst_percent <> 0) AS cgst,
           sum(CASE WHEN d.gst_type = 'inter' THEN 0 ELSE i.tax - gst_half(i.tax) END) FILTER (WHERE i.gst_percent <> 0) AS sgst,
           sum(CASE WHEN d.gst_type = 'inter' THEN i.tax ELSE 0 END) FILTER (WHERE i.gst_percent <> 0) AS igst,
           sum(i.tax) FILTER (WHERE i.gst_percent <> 0) AS gst,
           array_agg(DISTINCT i.gst_percent ORDER BY i.gst_percent) FILTER (WHERE i.gst_percent <> 0) AS rates,
           count(*) FILTER (WHERE i.gst_percent <> 0 AND coalesce(i.hsn, '') = '') AS lines_no_hsn
    FROM sales_doc_items i WHERE i.doc_id = d.id) l ON true
  WHERE d.doc_type = 'invoice' AND d.status <> 'draft' AND NOT d.is_void AND d.deleted_at IS NULL AND is_fin();

-- the bill list with its GST columns (same figures as v_gst_docs)
CREATE VIEW public.v_bills_gst WITH (security_invoker = true) AS
  SELECT b.*, g.gstin, g.taxable, g.non_gst, g.cgst, g.sgst, g.igst, g.gst, g.rates, g.lines_no_hsn,
         (SELECT count(*) FROM bills x WHERE x.party_id = b.party_id AND x.id <> b.id AND NOT x.is_void AND x.deleted_at IS NULL
            AND coalesce(trim(b.vendor_ref), '') <> '' AND lower(trim(x.vendor_ref)) = lower(trim(b.vendor_ref))) AS dup_vendor_ref
  FROM v_bill_balances b
  LEFT JOIN v_gst_docs g ON g.id = b.id AND g.side = 'in' AND g.source = b.bill_type::text;

GRANT SELECT ON public.v_gst_lines, public.v_gst_docs, public.v_bills_gst TO authenticated;
REVOKE ALL ON public.v_gst_lines, public.v_gst_docs, public.v_bills_gst FROM anon;

-- ---------- HSN typed on a PO line is kept; blank takes it from the Materials list (as before)
CREATE OR REPLACE FUNCTION public.save_purchase_order(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := p_id; it jsonb; n int := 0;
BEGIN
  PERFORM require_fin();
  IF jsonb_array_length(coalesce(p_items, '[]')) = 0 THEN RAISE EXCEPTION 'Add at least one item.'; END IF;
  IF v_id IS NULL THEN
    INSERT INTO purchase_orders(project_id, supplier_id, request_id, po_date, expected_date, terms, notes, status)
    VALUES ((p_header->>'project_id')::uuid, (p_header->>'supplier_id')::uuid, nullif(p_header->>'request_id', '')::uuid,
            coalesce((p_header->>'po_date')::date, current_date), nullif(p_header->>'expected_date', '')::date,
            p_header->>'terms', p_header->>'notes', coalesce(nullif(p_header->>'status', ''), 'issued'))
    RETURNING id INTO v_id;
  ELSE
    IF EXISTS (SELECT 1 FROM goods_receipts WHERE po_id = v_id AND deleted_at IS NULL)
       AND (SELECT supplier_id FROM purchase_orders WHERE id = v_id) <> (p_header->>'supplier_id')::uuid THEN
      RAISE EXCEPTION 'Goods were already received on this PO; supplier cannot change.';
    END IF;
    UPDATE purchase_orders SET project_id = (p_header->>'project_id')::uuid, supplier_id = (p_header->>'supplier_id')::uuid,
      po_date = coalesce((p_header->>'po_date')::date, po_date), expected_date = nullif(p_header->>'expected_date', '')::date,
      terms = p_header->>'terms', notes = p_header->>'notes'
    WHERE id = v_id AND deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Purchase order not found.'; END IF;
    DELETE FROM po_items i WHERE i.po_id = v_id AND NOT EXISTS (SELECT 1 FROM grn_items gi WHERE gi.po_item_id = i.id);
  END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    n := n + 1;
    IF nullif(it->>'id', '') IS NOT NULL AND EXISTS (SELECT 1 FROM po_items WHERE id = (it->>'id')::uuid AND po_id = v_id) THEN
      UPDATE po_items SET material_name = it->>'material_name', unit = coalesce(it->>'unit', 'nos'), qty = (it->>'qty')::numeric,
        rate = (it->>'rate')::numeric, gst_percent = coalesce((it->>'gst_percent')::numeric, 0), sort_order = n,
        hsn = coalesce(nullif(trim(coalesce(it->>'hsn', '')), ''), hsn_for(it->>'material_name'))
      WHERE id = (it->>'id')::uuid;
    ELSE
      INSERT INTO po_items(po_id, material_name, unit, qty, rate, gst_percent, sort_order, hsn)
      VALUES (v_id, it->>'material_name', coalesce(it->>'unit', 'nos'), (it->>'qty')::numeric, (it->>'rate')::numeric,
              coalesce((it->>'gst_percent')::numeric, 0), n, nullif(trim(coalesce(it->>'hsn', '')), ''));
    END IF;
  END LOOP;
  PERFORM recalc_po(v_id);
  IF (p_header->>'request_id') IS NOT NULL AND p_header->>'request_id' <> '' THEN
    UPDATE material_requests SET status = 'ordered' WHERE id = (p_header->>'request_id')::uuid AND status IN ('pending', 'approved');
  END IF;
  RETURN v_id;
END $$;

-- ---------- bill save: keeps the HSN typed on each line and the goods-receipt link of each line when a bill is edited.
--            GST of every line is worked out again from qty × rate × GST% (trigger bill_item_tax), so an edit can
--            never leave an old GST figure behind.
CREATE OR REPLACE FUNCTION public.save_bill(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid := p_id; it jsonb; w work_orders; n int := 0; btype bill_type := (p_header->>'bill_type')::bill_type;
        v_party uuid := (p_header->>'party_id')::uuid; v_proj uuid := (p_header->>'project_id')::uuid; billed numeric; v_grn_item uuid;
BEGIN
  PERFORM require_fin();
  IF jsonb_array_length(coalesce(p_items, '[]')) = 0 THEN RAISE EXCEPTION 'Add at least one line.'; END IF;
  IF nullif(p_header->>'work_order_id', '') IS NOT NULL THEN
    SELECT * INTO w FROM work_orders WHERE id = (p_header->>'work_order_id')::uuid AND deleted_at IS NULL;
    IF w.id IS NULL THEN RAISE EXCEPTION 'Work order not found.'; END IF;
    IF w.status = 'cancelled' THEN RAISE EXCEPTION 'Work order % is cancelled.', w.wo_no; END IF;
    v_party := w.contractor_id; v_proj := w.project_id; btype := 'contractor';
  END IF;
  IF btype = 'contractor' AND w.id IS NULL THEN RAISE EXCEPTION 'A contractor bill must be against a work order.'; END IF;
  IF v_id IS NULL THEN
    INSERT INTO bills(bill_type, party_id, project_id, work_order_id, bill_date, due_date, vendor_ref, description, other_deductions)
    VALUES (btype, v_party, v_proj, w.id, coalesce((p_header->>'bill_date')::date, current_date), nullif(p_header->>'due_date', '')::date,
            p_header->>'vendor_ref', p_header->>'description', coalesce((p_header->>'other_deductions')::numeric, 0))
    RETURNING id INTO v_id;
  ELSE
    IF EXISTS (SELECT 1 FROM bills WHERE id = v_id AND (is_void OR deleted_at IS NOT NULL)) THEN RAISE EXCEPTION 'This bill is void or deleted.'; END IF;
    UPDATE bills SET bill_date = coalesce((p_header->>'bill_date')::date, bill_date), due_date = nullif(p_header->>'due_date', '')::date,
      vendor_ref = p_header->>'vendor_ref', description = p_header->>'description',
      other_deductions = coalesce((p_header->>'other_deductions')::numeric, 0),
      party_id = CASE WHEN EXISTS (SELECT 1 FROM payment_allocations WHERE bill_id = v_id) THEN party_id ELSE v_party END,
      project_id = v_proj
    WHERE id = v_id;
    DELETE FROM bill_items WHERE bill_id = v_id;
  END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    n := n + 1;
    v_grn_item := nullif(it->>'grn_item_id', '')::uuid;
    -- a goods-receipt link is kept only if that receipt line belongs to this bill's goods receipt
    IF v_grn_item IS NOT NULL AND NOT EXISTS (SELECT 1 FROM grn_items gi JOIN bills b ON b.grn_id = gi.grn_id WHERE gi.id = v_grn_item AND b.id = v_id) THEN
      v_grn_item := NULL;
    END IF;
    INSERT INTO bill_items(bill_id, description, unit, qty, rate, gst_percent, sort_order, hsn, grn_item_id)
    VALUES (v_id, it->>'description', it->>'unit', (it->>'qty')::numeric, (it->>'rate')::numeric, coalesce((it->>'gst_percent')::numeric, 0), n,
            nullif(trim(coalesce(it->>'hsn', '')), ''), v_grn_item);
  END LOOP;
  PERFORM recalc_bill(v_id);
  IF w.id IS NOT NULL THEN
    SELECT coalesce(sum(subtotal + tax_amount), 0) INTO billed FROM bills WHERE work_order_id = w.id AND NOT is_void AND deleted_at IS NULL;
    IF billed > w.amount * 1.10 THEN
      RAISE EXCEPTION 'Total billed (%) is more than 110%% of work order % value (%). Raise the WO value first.', billed, w.wo_no, w.amount;
    END IF;
  END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.save_purchase_order(uuid, jsonb, jsonb), public.save_bill(uuid, jsonb, jsonb) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.save_purchase_order(uuid, jsonb, jsonb), public.save_bill(uuid, jsonb, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gst_half(numeric) TO authenticated;
COMMIT;
