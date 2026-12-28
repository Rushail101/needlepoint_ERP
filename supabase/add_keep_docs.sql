-- Delete orders WITHOUT touching their proformas / invoices / challans, and
-- link those documents to another order later.
-- Run once in the Supabase SQL editor, after INVOICE_ERP_COMPLETE.sql. Safe to run again.

-- 1. Delete garments; every accounts document stays exactly as it is (number,
--    status, amounts, payments). It is only un-linked from the order, so it can
--    be linked to another one.
CREATE OR REPLACE FUNCTION ops.ops_delete_orders_keep_docs(p_product_ids uuid[]) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops, accounts_erp AS $$
DECLARE keys text[]; whole text[]; kept text[]; n int;
BEGIN
  IF NOT (coalesce(ops.ops_role() = 'admin', false) OR ops.ops_is_owner()) THEN
    RAISE EXCEPTION 'Only the admin can delete orders' USING errcode = 'P0001';
  END IF;
  SELECT array_agg(DISTINCT accounts_erp.ops_order_key(brand_id, po_number, id)) INTO keys FROM ops.products WHERE id = ANY(p_product_ids);
  IF keys IS NULL THEN RAISE EXCEPTION 'Order not found' USING errcode = 'P0001'; END IF;
  -- orders that disappear completely (documents of a partly deleted order stay linked)
  SELECT coalesce(array_agg(kk), '{}') INTO whole FROM unnest(keys) kk
   WHERE NOT EXISTS (SELECT 1 FROM ops.products p WHERE accounts_erp.ops_order_key(p.brand_id, p.po_number, p.id) = kk AND NOT (p.id = ANY(p_product_ids)));

  SELECT coalesce(array_agg(num ORDER BY num), '{}') INTO kept FROM (
    SELECT invoice_number AS num FROM accounts_erp.invoices WHERE ops_order_key = ANY(whole)
    UNION ALL SELECT challan_number FROM accounts_erp.delivery_challans WHERE ops_order_key = ANY(whole)) d;
  UPDATE accounts_erp.invoices          SET ops_order_key = NULL WHERE ops_order_key = ANY(whole);
  UPDATE accounts_erp.delivery_challans SET ops_order_key = NULL WHERE ops_order_key = ANY(whole);

  DELETE FROM ops.products WHERE id = ANY(p_product_ids);   -- invoice lines just lose their garment link
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN json_build_object('deleted', n, 'kept', kept);
END $$;

-- 2. Documents of this order's brand that aren't linked to any order.
CREATE OR REPLACE FUNCTION accounts_erp.linkable_documents(p_order_key text) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; brand uuid; pt uuid;
BEGIN
  IF NOT accounts_erp.can_bill_orders() THEN RAISE EXCEPTION 'Only the admin or a floor manager can link documents' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  SELECT brand_id INTO brand FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key LIMIT 1;
  SELECT id INTO pt FROM accounts_erp.parties WHERE business_id = biz AND brand_id = brand;
  IF pt IS NULL THEN RAISE EXCEPTION 'This brand isn''t linked to a client in Accounts yet: Accounts → Parties → Brand links' USING errcode = 'P0001'; END IF;
  RETURN coalesce((SELECT json_agg(d ORDER BY d.date DESC, d.number DESC) FROM (
    SELECT i.id, 'invoice' AS kind, i.invoice_number AS number, i.issue_date AS date, i.status, i.total, i.po_number,
           coalesce((SELECT json_agg(json_build_object('id', it.id, 'description', it.description, 'quantity', it.quantity) ORDER BY it.id)
                     FROM accounts_erp.invoice_items it WHERE it.invoice_id = i.id), '[]'::json) AS items
      FROM accounts_erp.invoices i
     WHERE i.party_id = pt AND i.type = 'sale' AND i.status <> 'cancelled' AND i.ops_order_key IS NULL
    UNION ALL
    SELECT c.id, 'challan', c.challan_number, c.challan_date, c.status, c.total, NULL, '[]'::json
      FROM accounts_erp.delivery_challans c
     WHERE c.party_id = pt AND c.status <> 'cancelled' AND c.ops_order_key IS NULL
  ) d), '[]'::json);
END $$;

-- 3. Link one document. p_lines = {"<invoice line id>": "<garment id>"} so the
--    accounts app knows which pieces are already invoiced.
CREATE OR REPLACE FUNCTION accounts_erp.link_order_document(p_order_key text, p_kind text, p_id uuid, p_lines jsonb DEFAULT '{}') RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
DECLARE biz uuid; brand uuid; pt uuid; done int;
BEGIN
  IF NOT accounts_erp.can_bill_orders() THEN RAISE EXCEPTION 'Only the admin or a floor manager can link documents' USING errcode = 'P0001'; END IF;
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;
  SELECT brand_id INTO brand FROM ops.products WHERE accounts_erp.ops_order_key(brand_id, po_number, id) = p_order_key LIMIT 1;
  SELECT id INTO pt FROM accounts_erp.parties WHERE business_id = biz AND brand_id = brand;
  IF p_kind = 'challan' THEN
    UPDATE accounts_erp.delivery_challans SET ops_order_key = p_order_key WHERE id = p_id AND party_id = pt AND ops_order_key IS NULL;
  ELSE
    UPDATE accounts_erp.invoices SET ops_order_key = p_order_key WHERE id = p_id AND party_id = pt AND type = 'sale' AND ops_order_key IS NULL;
  END IF;
  GET DIAGNOSTICS done = ROW_COUNT;
  IF done = 0 THEN RAISE EXCEPTION 'That document can''t be linked: it belongs to another client or is already linked' USING errcode = 'P0001'; END IF;
  IF p_kind <> 'challan' THEN
    UPDATE accounts_erp.invoice_items it SET ops_product_id = p.id
      FROM jsonb_each_text(coalesce(p_lines, '{}')) m, ops.products p
     WHERE it.invoice_id = p_id AND it.id::text = m.key AND p.id::text = m.value
       AND accounts_erp.ops_order_key(p.brand_id, p.po_number, p.id) = p_order_key;
  END IF;
END $$;

-- 4. Undo a wrong link. The document itself is not changed.
CREATE OR REPLACE FUNCTION accounts_erp.unlink_order_document(p_kind text, p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, ops AS $$
BEGIN
  IF NOT accounts_erp.can_bill_orders() THEN RAISE EXCEPTION 'Only the admin or a floor manager can unlink documents' USING errcode = 'P0001'; END IF;
  IF p_kind = 'challan' THEN
    UPDATE accounts_erp.delivery_challans SET ops_order_key = NULL WHERE id = p_id;
  ELSE
    UPDATE accounts_erp.invoices SET ops_order_key = NULL WHERE id = p_id;
    UPDATE accounts_erp.invoice_items SET ops_product_id = NULL WHERE invoice_id = p_id;
  END IF;
END $$;

GRANT EXECUTE ON FUNCTION ops.ops_delete_orders_keep_docs(uuid[]), accounts_erp.linkable_documents(text),
  accounts_erp.link_order_document(text, text, uuid, jsonb), accounts_erp.unlink_order_document(text, uuid) TO anon, authenticated;
NOTIFY pgrst, 'reload schema';
