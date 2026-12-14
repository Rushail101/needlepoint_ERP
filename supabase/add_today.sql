-- ═══════════════════════════════════════════════════════════════════════════
-- Needle Point — Today: the morning brief (10 am), evening close (6 pm) and the
-- Today list on the app's Home screen all read from np_today(), so they always agree.
-- Safe to run more than once. Adds functions only (and two settings); no data changes.
-- ═══════════════════════════════════════════════════════════════════════════

-- Everything that needs you, plus the day's and month's numbers.
CREATE OR REPLACE FUNCTION ops.np_today(p_today date DEFAULT NULL)
RETURNS json LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ops, accounts_erp, public AS $$
DECLARE
  d date := coalesce(p_today, (now() AT TIME ZONE 'Asia/Kolkata')::date);
  day_start timestamptz := (coalesce(p_today, (now() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata');
  m0 date := date_trunc('month', coalesce(p_today, (now() AT TIME ZONE 'Asia/Kolkata')::date))::date;
  lm0 date; lm_same date;
  biz uuid; doubles int := 0; out json;
BEGIN
  IF NOT (NOT ops.ops_locked() OR ops.ops_is_admin()
          OR coalesce(current_setting('request.jwt.claims', true)::json->>'role', '') = 'service_role'
          OR current_user IN ('postgres', 'service_role')) THEN
    RAISE EXCEPTION 'Only the admin can see this' USING errcode = 'P0001';
  END IF;
  lm0 := (m0 - interval '1 month')::date;
  lm_same := lm0 + (d - m0);                              -- same day-of-month last month
  SELECT ops_business_id INTO biz FROM accounts_erp.integration_settings WHERE id = 1;

  -- possible doubles: a bank-import entry + your own entry for the same bank money (see FIX_bank_double_entries.sql)
  BEGIN
    SELECT count(*) INTO doubles FROM accounts_erp.journal_entries b
    WHERE b.source = 'bank_import' AND (biz IS NULL OR b.business_id = biz) AND NOT accounts_erp.is_reversed(b.id)
      AND EXISTS (SELECT 1 FROM accounts_erp.journal_entries e
                  WHERE e.business_id = b.business_id AND coalesce(e.source, '') NOT IN ('bank_import', 'reversal')
                    AND e.entry_date BETWEEN b.entry_date - 3 AND b.entry_date + 3
                    AND NOT accounts_erp.is_reversed(e.id) AND NOT accounts_erp.entry_has_bank_row(e.id)
                    AND accounts_erp.bank_move(e.id, e.business_id) <> 0
                    AND abs(accounts_erp.bank_move(e.id, e.business_id) - accounts_erp.bank_move(b.id, b.business_id)) < 0.01);
  EXCEPTION WHEN undefined_function THEN doubles := 0;
  END;

  WITH open_orders AS (
    SELECT p.id, p.name, p.po_number, p.due_date, p.stage, p.status, p.created_at, br.name AS brand,
           (SELECT max(changed_at) FROM ops.stage_history h WHERE h.product_id = p.id) AS stage_since,
           (SELECT coalesce(sum(quantity), 0) FROM ops.product_sizes s WHERE s.product_id = p.id) AS qty,
           (SELECT coalesce(sum(quantity), 0) FROM ops.shipments s WHERE s.product_id = p.id) AS shipped
    FROM ops.products p LEFT JOIN ops.brands br ON br.id = p.brand_id
    WHERE coalesce(p.status, '') NOT IN ('completed', 'on_hold') AND coalesce(p.stage, '') <> 'packed'
      AND NOT coalesce(p.client_request, false)
  ),
  stage_pct AS (SELECT * , CASE stage WHEN 'cutting' THEN 10 WHEN 'printing_embroidery' THEN 30 WHEN 'stitching' THEN 55
                                       WHEN 'qc' THEN 80 WHEN 'packed' THEN 100 ELSE 0 END AS pct FROM open_orders),
  money_due AS (
    SELECT i.id, i.invoice_number, i.status, i.issue_date, i.due_date, i.total, pt.name AS party,
           i.total - coalesce((SELECT sum(amount) FROM accounts_erp.payments pay WHERE pay.invoice_id = i.id), 0) AS due
    FROM accounts_erp.invoices i LEFT JOIN accounts_erp.parties pt ON pt.id = i.party_id
    WHERE i.type = 'sale' AND i.status NOT IN ('paid', 'cancelled', 'draft') AND (biz IS NULL OR i.business_id = biz)
  )
  SELECT json_build_object(
    'date', d,
    'late', (SELECT coalesce(json_agg(x ORDER BY x.due_date), '[]') FROM (SELECT id, name, po_number, brand, due_date, stage, qty, pct, d - due_date AS days_late FROM stage_pct WHERE due_date < d) x),
    'due_week', (SELECT coalesce(json_agg(x ORDER BY x.due_date), '[]') FROM (SELECT id, name, po_number, brand, due_date, stage, qty, pct FROM stage_pct WHERE due_date BETWEEN d AND d + 7) x),
    'stuck', (SELECT coalesce(json_agg(x ORDER BY x.days DESC), '[]') FROM (
               SELECT id, name, po_number, brand, stage, (d - (stage_since AT TIME ZONE 'Asia/Kolkata')::date) AS days FROM stage_pct
               WHERE stage_since IS NOT NULL AND (d - (stage_since AT TIME ZONE 'Asia/Kolkata')::date) >= 4 AND stage IN ('qc', 'stitching', 'printing_embroidery')
               ORDER BY 6 DESC LIMIT 5) x),
    'requests', (SELECT coalesce(json_agg(x), '[]') FROM (SELECT p.id, p.name, br.name AS brand, p.due_date,
                   (SELECT coalesce(sum(quantity), 0) FROM ops.product_sizes s WHERE s.product_id = p.id) AS qty
                 FROM ops.products p LEFT JOIN ops.brands br ON br.id = p.brand_id WHERE coalesce(p.client_request, false)) x),
    'unpaid_proformas', (SELECT coalesce(json_agg(x ORDER BY x.days DESC), '[]') FROM (
               SELECT id, invoice_number, party, due, d - issue_date AS days FROM money_due
               WHERE status = 'proforma' AND due > 0.5 AND issue_date <= d - 7 AND issue_date >= d - 90 ORDER BY d - issue_date DESC LIMIT 5) x),
    'expected_week', (SELECT json_build_object('amount', coalesce(sum(due), 0), 'count', count(*)) FROM money_due
                      WHERE due > 0.5 AND (coalesce(due_date, issue_date + 7) BETWEEN d - 30 AND d + 7)),
    'bank', (SELECT json_build_object(
               'balance', coalesce((SELECT sum(coalesce(opening_balance, 0)) FROM accounts_erp.bank_accounts WHERE biz IS NULL OR business_id = biz), 0)
                        + coalesce((SELECT sum(CASE WHEN t.type = 'credit' THEN t.amount ELSE -t.amount END) FROM accounts_erp.bank_transactions t
                                    JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id WHERE biz IS NULL OR ba.business_id = biz), 0),
               'as_of', (SELECT max(t.txn_date) FROM accounts_erp.bank_transactions t JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id WHERE biz IS NULL OR ba.business_id = biz),
               'to_link', (SELECT count(*) FROM accounts_erp.bank_transactions t JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id
                           WHERE (biz IS NULL OR ba.business_id = biz) AND coalesce(t.pending_link, false) AND NOT coalesce(t.link_dismissed, false)),
               'to_link_amount', (SELECT coalesce(sum(t.amount), 0) FROM accounts_erp.bank_transactions t JOIN accounts_erp.bank_accounts ba ON ba.id = t.bank_account_id
                           WHERE (biz IS NULL OR ba.business_id = biz) AND coalesce(t.pending_link, false) AND NOT coalesce(t.link_dismissed, false)))),
    'doubles', doubles,
    'day', json_build_object(
       'work', (SELECT coalesce(json_object_agg(work_type, q), '{}') FROM (SELECT work_type, sum(quantity) q FROM ops.work_logs WHERE logged_at >= day_start AND logged_at < day_start + interval '1 day' GROUP BY 1) w),
       'rejected', (SELECT coalesce(sum(rejected_qty), 0) FROM ops.work_logs WHERE logged_at >= day_start AND logged_at < day_start + interval '1 day'),
       'dispatched', (SELECT coalesce(sum(quantity), 0) FROM ops.shipments WHERE dispatched_at >= day_start AND dispatched_at < day_start + interval '1 day'),
       'dispatched_orders', (SELECT count(DISTINCT product_id) FROM ops.shipments WHERE dispatched_at >= day_start AND dispatched_at < day_start + interval '1 day'),
       'money_in', (SELECT coalesce(sum(pay.amount), 0) FROM accounts_erp.payments pay JOIN accounts_erp.invoices i ON i.id = pay.invoice_id
                    WHERE pay.payment_date = d AND i.type = 'sale' AND (biz IS NULL OR i.business_id = biz)),
       'money_out', (SELECT coalesce(sum(amount), 0) FROM accounts_erp.expenses WHERE expense_date = d AND (biz IS NULL OR business_id = biz)),
       'expenses', (SELECT count(*) FROM accounts_erp.expenses WHERE expense_date = d AND (biz IS NULL OR business_id = biz)),
       'to_tag', (SELECT coalesce(json_agg(x ORDER BY x.created_at), '[]') FROM (
                    SELECT id, amount, payee, description, created_at, logged_by FROM accounts_erp.expenses
                    WHERE expense_date = d AND category = 'Miscellaneous' AND coalesce(description, '') = '' AND (biz IS NULL OR business_id = biz) LIMIT 8) x)),
    'month', json_build_object(
       'pieces', (SELECT coalesce(sum(quantity), 0) FROM ops.work_logs WHERE work_type = 'stitching' AND logged_at >= (m0::timestamp AT TIME ZONE 'Asia/Kolkata') AND logged_at < day_start + interval '1 day'),
       'pieces_last', (SELECT coalesce(sum(quantity), 0) FROM ops.work_logs WHERE work_type = 'stitching' AND logged_at >= (lm0::timestamp AT TIME ZONE 'Asia/Kolkata') AND logged_at < ((lm_same + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')),
       'shipped_orders', (SELECT count(DISTINCT product_id) FROM ops.shipments WHERE dispatched_at >= (m0::timestamp AT TIME ZONE 'Asia/Kolkata') AND dispatched_at < day_start + interval '1 day'),
       'shipped_orders_last', (SELECT count(DISTINCT product_id) FROM ops.shipments WHERE dispatched_at >= (lm0::timestamp AT TIME ZONE 'Asia/Kolkata') AND dispatched_at < ((lm_same + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')),
       'billed', (SELECT coalesce(sum(total), 0) FROM accounts_erp.invoices WHERE type = 'sale' AND status NOT IN ('proforma', 'cancelled', 'draft') AND issue_date BETWEEN m0 AND d AND (biz IS NULL OR business_id = biz)),
       'billed_last', (SELECT coalesce(sum(total), 0) FROM accounts_erp.invoices WHERE type = 'sale' AND status NOT IN ('proforma', 'cancelled', 'draft') AND issue_date BETWEEN lm0 AND lm_same AND (biz IS NULL OR business_id = biz))),
    'closes', (SELECT value FROM ops.ops_settings WHERE key = 'day_closes')
  ) INTO out;
  RETURN out;
END $$;

-- "Close the day": remembered per date (who closed it); returns the streak of days closed in a row.
CREATE OR REPLACE FUNCTION ops.np_close_day(p_by text, p_day date DEFAULT NULL)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops, public AS $$
DECLARE d date := coalesce(p_day, (now() AT TIME ZONE 'Asia/Kolkata')::date); v jsonb; already text; streak int := 0; x date;
BEGIN
  IF NOT (NOT ops.ops_locked() OR ops.ops_is_admin()
          OR coalesce(current_setting('request.jwt.claims', true)::json->>'role', '') = 'service_role'
          OR current_user IN ('postgres', 'service_role')) THEN
    RAISE EXCEPTION 'Only the admin can close the day' USING errcode = 'P0001';
  END IF;
  SELECT value::jsonb INTO v FROM ops.ops_settings WHERE key = 'day_closes';
  v := coalesce(v, '{}'::jsonb);
  already := v->>d::text;
  IF already IS NULL THEN
    v := v || jsonb_build_object(d::text, coalesce(nullif(p_by, ''), 'someone'));
    -- keep about a year
    v := (SELECT coalesce(jsonb_object_agg(k, val), '{}'::jsonb) FROM jsonb_each(v) e(k, val) WHERE k::date > d - 400);
    INSERT INTO ops.ops_settings (key, value, updated_at) VALUES ('day_closes', v, now())
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();
  END IF;
  x := d;
  WHILE v ? x::text LOOP streak := streak + 1; x := x - 1; END LOOP;
  RETURN json_build_object('streak', streak, 'already_by', already);
END $$;

-- Re-tag an expense's category from the evening close, keeping its journal entry right.
CREATE OR REPLACE FUNCTION accounts_erp.bot_set_expense_category(p_id uuid, p_category text)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = accounts_erp, public AS $$
DECLARE e accounts_erp.expenses; acct_name text; new_acct uuid; jid uuid;
BEGIN
  SELECT * INTO e FROM accounts_erp.expenses WHERE id = p_id;
  IF e.id IS NULL THEN RAISE EXCEPTION 'That expense is gone'; END IF;
  UPDATE accounts_erp.expenses SET category = p_category WHERE id = e.id;
  acct_name := CASE p_category
    WHEN 'Raw Materials' THEN 'Raw Materials' WHEN 'Job work' THEN 'Job Work' WHEN 'Wages & Salaries' THEN 'Wages'
    WHEN 'Rent' THEN 'Rent' WHEN 'Utilities' THEN 'Utilities' WHEN 'Shipping & Freight' THEN 'Shipping'
    WHEN 'Marketing' THEN 'Marketing' WHEN 'Software' THEN 'Software' WHEN 'Travel' THEN 'Travel'
    WHEN 'Equipment' THEN 'Fixed Assets' ELSE 'Miscellaneous' END;
  SELECT id INTO new_acct FROM accounts_erp.accounts WHERE business_id = e.business_id AND name ILIKE '%' || acct_name || '%' ORDER BY code LIMIT 1;
  SELECT id INTO jid FROM accounts_erp.journal_entries WHERE source = 'expense' AND source_id = e.id LIMIT 1;
  IF jid IS NOT NULL AND new_acct IS NOT NULL THEN
    UPDATE accounts_erp.journal_lines SET account_id = new_acct, narration = p_category WHERE journal_id = jid AND type = 'debit';
    UPDATE accounts_erp.journal_entries SET description = p_category || coalesce(' — ' || nullif(e.description, ''), '') WHERE id = jid;
  END IF;
  RETURN json_build_object('id', e.id, 'category', p_category, 'journal_updated', jid IS NOT NULL AND new_acct IS NOT NULL);
END $$;

REVOKE ALL ON FUNCTION accounts_erp.bot_set_expense_category(uuid, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION accounts_erp.bot_set_expense_category(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION ops.np_today(date), ops.np_close_day(text, date) TO anon, authenticated, service_role;
