-- 0020 · round-off on purchase orders and bills: any amount the user types (no ₹10 limit) (29 Dec 2026)
-- The total still cannot go below zero, and a bill total cannot go below what is already paid.
-- "Close with round-off" (the shortcut for a few paise left after payment) keeps its ₹10 limit; a bigger
-- difference is typed in the bill's Round off line. Safe to run more than once. Run with "Run without RLS".
BEGIN;
ALTER TABLE public.bills DROP CONSTRAINT IF EXISTS bills_round_off_chk;
ALTER TABLE public.purchase_orders DROP CONSTRAINT IF EXISTS po_round_off_chk;

CREATE OR REPLACE FUNCTION public.set_bill_round_off(p_bill uuid, p_amount numeric, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b bills;
BEGIN
  PERFORM require_fin();
  SELECT * INTO b FROM bills WHERE id = p_bill AND deleted_at IS NULL AND NOT is_void;
  IF b.id IS NULL THEN RAISE EXCEPTION 'Bill not found, or it is void.'; END IF;
  IF p_amount IS NOT NULL AND b.subtotal + b.tax_amount - coalesce(b.retention, 0) - b.other_deductions + p_amount < 0 THEN
    RAISE EXCEPTION 'Round off cannot make the bill total less than zero.'; END IF;
  UPDATE bills SET round_off_auto = (p_amount IS NULL), round_off = coalesce(round(p_amount, 2), round_off), round_off_note = nullif(trim(coalesce(p_note, '')), '')
   WHERE id = p_bill;
  PERFORM recalc_bill(p_bill);
END $$;

CREATE OR REPLACE FUNCTION public.save_bill_gst(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; t text := nullif(p_header->>'gst_type', ''); ro numeric; b bills;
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
    ro := round(nullif(trim(coalesce(p_header->>'round_off', '')), '')::numeric, 2);
    SELECT * INTO b FROM bills WHERE id = v_id;
    IF ro IS NOT NULL AND b.subtotal + b.tax_amount - coalesce(b.retention, 0) - b.other_deductions + ro < 0 THEN
      RAISE EXCEPTION 'Round off cannot make the bill total less than zero.'; END IF;
    PERFORM set_config('app.system', 'on', true);
    UPDATE bills SET round_off_auto = (ro IS NULL), round_off = coalesce(ro, round_off) WHERE id = v_id;
    PERFORM set_config('app.system', 'off', true);
    PERFORM recalc_bill(v_id);
  END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION public.save_purchase_order_gst(p_id uuid, p_header jsonb, p_items jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; t text := nullif(p_header->>'gst_type', ''); v_auto boolean; v_ro numeric; po purchase_orders;
BEGIN
  IF t IS NOT NULL AND t NOT IN ('intra', 'inter') THEN RAISE EXCEPTION 'GST type must be intra or inter.'; END IF;
  IF p_header ? 'round_off' THEN
    v_ro := round(nullif(trim(coalesce(p_header->>'round_off', '')), '')::numeric, 2);
    v_auto := v_ro IS NULL;
  END IF;
  IF p_id IS NOT NULL AND t IS NOT NULL THEN
    PERFORM require_fin();
    UPDATE purchase_orders SET gst_type = t WHERE id = p_id AND gst_type <> t;
  END IF;
  IF p_id IS NOT NULL AND v_auto IS NOT NULL THEN
    UPDATE purchase_orders SET round_off_auto = v_auto, round_off = CASE WHEN v_auto THEN round_off ELSE v_ro END
     WHERE id = p_id AND (round_off_auto IS DISTINCT FROM v_auto OR (NOT v_auto AND round_off IS DISTINCT FROM v_ro));
  END IF;
  v_id := save_purchase_order(p_id, p_header, p_items);
  IF p_id IS NULL THEN
    PERFORM set_config('app.system', 'on', true);
    IF t IS NOT NULL THEN UPDATE purchase_orders SET gst_type = t WHERE id = v_id AND gst_type <> t; END IF;
    IF v_auto IS NOT NULL THEN UPDATE purchase_orders SET round_off_auto = v_auto, round_off = coalesce(v_ro, 0) WHERE id = v_id; END IF;
    PERFORM set_config('app.system', 'off', true);
  END IF;
  PERFORM recalc_po(v_id);
  SELECT * INTO po FROM purchase_orders WHERE id = v_id;
  IF po.total < 0 THEN RAISE EXCEPTION 'Round off cannot make the purchase order total less than zero.'; END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.set_bill_round_off(uuid, numeric, text), public.save_bill_gst(uuid, jsonb, jsonb), public.save_purchase_order_gst(uuid, jsonb, jsonb) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.set_bill_round_off(uuid, numeric, text), public.save_bill_gst(uuid, jsonb, jsonb), public.save_purchase_order_gst(uuid, jsonb, jsonb) TO authenticated;
COMMIT;
