-- ═══════════════════════════════════════════════════════════════════════════
-- Needle Point — order intake (stage 2): sample → production with the sample fee
-- Safe to run more than once. Adds two columns to orders and updates the function
-- that makes an order's proforma (same as before, plus the sample-fee line).
-- ═══════════════════════════════════════════════════════════════════════════

-- The sample an order was made from, and the sample fee to show as already paid
ALTER TABLE ops.products ADD COLUMN IF NOT EXISTS converted_from    uuid REFERENCES ops.products(id) ON DELETE SET NULL;
ALTER TABLE ops.products ADD COLUMN IF NOT EXISTS sample_fee_adjust numeric;

CREATE OR REPLACE FUNCTION accounts_erp.create_order_proforma(p_order_key text) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE
  biz uuid; b accounts_erp.businesses; br ops.brands; pt accounts_erp.parties;
  existing accounts_erp.invoices; inv_id uuid; num text; fy text; d date; seq int;
  intra boolean; r record; qty numeric; rate numeric; gst numeric; label text; sizes text;
  taxable numeric; tx numeric; sub numeric := 0; c_tot numeric := 0; s_tot numeric := 0; i_tot numeric := 0;
  po text; n_lines int := 0; adj numeric := 0; grand numeric;
BEGIN
  IF NOT accounts_erp.can_bill_orders() THEN RAISE EXCEPTION 'Only the admin or a floor manager can make proformas' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  IF biz IS NULL THEN RAISE EXCEPTION 'The accounts link isn''t set up yet: Accounts → Production Orders → One-time setup' USING errcode = 'P0001'; END IF;
  SELECT * INTO b FROM accounts_erp.businesses WHERE id = biz;

  -- the order's garments
  IF NOT EXISTS (SELECT 1 FROM ops.products p WHERE accounts_erp.ops_order_key(p.brand_id, p.po_number, p.id) = p_order_key) THEN
    RAISE EXCEPTION 'Order not found' USING errcode = 'P0001';
  END IF;

  SELECT * INTO br FROM ops.brands WHERE id = (SELECT brand_id FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key LIMIT 1);
  SELECT * INTO pt FROM accounts_erp.parties WHERE business_id = biz AND brand_id = br.id;
  IF pt.id IS NULL THEN
    RAISE EXCEPTION '% isn''t linked to a client in Accounts yet: link it in Accounts → Parties → Brand links', coalesce(br.name, 'This brand') USING errcode = 'P0001';
  END IF;

  -- already has one? hand that back instead of making a second
  SELECT * INTO existing FROM accounts_erp.invoices
   WHERE ops_order_key = p_order_key AND type = 'sale' AND status = 'proforma' ORDER BY created_at DESC LIMIT 1;
  IF existing.id IS NOT NULL THEN
    RETURN json_build_object('id', existing.id, 'number', existing.invoice_number, 'total', existing.total, 'existing', true);
  END IF;
  IF EXISTS (SELECT 1 FROM accounts_erp.invoices WHERE ops_order_key = p_order_key AND type = 'sale' AND status NOT IN ('cancelled', 'proforma')) THEN
    RAISE EXCEPTION 'This order already has a tax invoice, so no proforma was made' USING errcode = 'P0001';
  END IF;

  -- number: the order's PO when it's a PI number not used yet (orders made
  -- with the suggested PO), otherwise the next PI-<FY>/<nnn>.
  d := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  PERFORM pg_advisory_xact_lock(hashtext('np-proforma-' || biz::text));
  po := nullif(upper(trim(coalesce((SELECT po_number FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key AND nullif(trim(po_number), '') IS NOT NULL LIMIT 1), ''))), '');
  -- the PO is used only when it's a PI number in the main series (1001+),
  -- not taken by another document in either style (PI/… or PI-…)
  IF accounts_erp.pi_parts(po) IS NOT NULL AND (accounts_erp.pi_parts(po))[4]::int > 1000 AND NOT EXISTS (
       SELECT 1 FROM accounts_erp.invoices i WHERE i.business_id = biz AND i.type <> 'purchase'
         AND ((accounts_erp.pi_parts(i.invoice_number))[2:4] = (accounts_erp.pi_parts(po))[2:4]
           OR (accounts_erp.pi_parts(i.proforma_number))[2:4] = (accounts_erp.pi_parts(po))[2:4])) THEN
    num := po;
  ELSE
    num := accounts_erp.next_proforma_number();
  END IF;

  -- CGST+SGST inside your state, IGST otherwise (same test as the accounts app)
  intra := b.state IS NOT NULL AND pt.state IS NOT NULL
       AND regexp_replace(regexp_replace(lower(b.state), '\s+', '', 'g'), '\(.*\)', '')
         = regexp_replace(regexp_replace(lower(pt.state), '\s+', '', 'g'), '\(.*\)', '');
  INSERT INTO accounts_erp.invoices (business_id, party_id, invoice_number, type, status, issue_date, due_date, notes,
                                     discount_percent, discount_amount, subtotal, cgst_amount, sgst_amount, igst_amount, tax_amount, total,
                                     is_interstate, ops_order_key, po_number)
  VALUES (biz, pt.id, num, 'sale', 'proforma', d,
          CASE WHEN coalesce(br.payment_terms_days, 0) > 0 THEN d + br.payment_terms_days END,
          CASE WHEN po IS NOT NULL AND po <> num THEN 'Against PO ' || po ELSE '' END,
          0, 0, 0, 0, 0, 0, 0, 0, NOT intra, p_order_key, po)
  RETURNING id INTO inv_id;

  FOR r IN SELECT * FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key ORDER BY created_at, id LOOP
    IF r.status = 'sampling' THEN
      qty := 1; sizes := 'sample';
    ELSE
      SELECT coalesce(sum(quantity), 0) INTO qty FROM ops.product_sizes WHERE product_id = r.id;
      SELECT string_agg(lbl || ':' || q, ', ' ORDER BY (lbl = 'Mixed'), first) INTO sizes FROM (
        SELECT CASE WHEN upper(coalesce(size_label, 'MIXED')) = 'MIXED' THEN 'Mixed' ELSE size_label END lbl, sum(quantity) q, min(created_at) first
        FROM ops.product_sizes WHERE product_id = r.id GROUP BY 1 HAVING sum(quantity) > 0) s;
      IF sizes LIKE 'Mixed:%' AND position(',' IN sizes) = 0 THEN sizes := ''; END IF;   -- sizes not decided yet: just the quantity
    END IF;
    CONTINUE WHEN qty <= 0;
    rate := coalesce(r.price_per_piece, 0);
    gst := coalesce(r.gst_rate, 5);
    label := r.name || CASE WHEN nullif(r.style_code, '') IS NOT NULL THEN ' (' || r.style_code || ')' ELSE '' END
                    || CASE WHEN coalesce(sizes, '') <> '' THEN ' — ' || sizes ELSE '' END;
    taxable := round(qty * rate, 2);
    tx := round(taxable * gst / 100, 2);
    INSERT INTO accounts_erp.invoice_items (invoice_id, description, hsn_code, quantity, unit_price, discount_percent, tax_percent,
                                            taxable_amount, cgst_amount, sgst_amount, igst_amount, amount, ops_product_id)
    VALUES (inv_id, label, accounts_erp.guess_hsn(r.name), qty, rate, 0, gst, taxable,
            CASE WHEN intra THEN round(tx / 2, 2) ELSE 0 END, CASE WHEN intra THEN tx - round(tx / 2, 2) ELSE 0 END,
            CASE WHEN intra THEN 0 ELSE tx END, taxable + tx, r.id);
    sub := sub + taxable;
    IF intra THEN c_tot := c_tot + round(tx / 2, 2); s_tot := s_tot + tx - round(tx / 2, 2); ELSE i_tot := i_tot + tx; END IF;
    n_lines := n_lines + 1;
  END LOOP;
  IF n_lines = 0 THEN RAISE EXCEPTION 'This order has no quantities yet, so there is nothing to put on a proforma' USING errcode = 'P0001'; END IF;

  UPDATE accounts_erp.invoices SET subtotal = sub, cgst_amount = c_tot, sgst_amount = s_tot, igst_amount = i_tot,
         tax_amount = c_tot + s_tot + i_tot, total = round(sub + c_tot + s_tot + i_tot)
   WHERE id = inv_id;

  -- A production order made from an approved sample: the sample fee the brand already paid is
  -- shown as an amount already paid (the GST figures above are not changed).
  SELECT coalesce(sum(sample_fee_adjust), 0) INTO adj FROM ops.products
   WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key;
  IF adj > 0 THEN
    grand := round(sub + c_tot + s_tot + i_tot);
    UPDATE accounts_erp.invoices
       SET notes = concat_ws(E'\n', nullif(notes, ''),
             'Less: sample fee already paid ₹' || to_char(round(adj), 'FM99,99,99,990')
             || ' → balance payable ₹' || to_char(greatest(grand - round(adj), 0), 'FM99,99,99,990'))
     WHERE id = inv_id;
  END IF;
  RETURN json_build_object('id', inv_id, 'number', num, 'total', round(sub + c_tot + s_tot + i_tot), 'existing', false,
                           'missing_rates', EXISTS (SELECT 1 FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key AND coalesce(price_per_piece, 0) = 0));
END $$;
