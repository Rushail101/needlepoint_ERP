-- ═══════════════════════════════════════════════════════════════════════════
-- Needle Point — Costing (the Costing app, now inside the operations ERP)
-- Safe to run more than once. Adds a table and a setting; changes nothing else.
-- If your old Costing app's tables (schema "costing") are in this same Supabase
-- project, their saved costings are copied in once (section 4). The old tables
-- are left exactly as they are.
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. One row per saved costing
CREATE TABLE IF NOT EXISTS ops.costings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL DEFAULT 'garment',          -- garment | screen_print | embroidery
  name        text NOT NULL,                            -- product description / design name
  brand_id    uuid REFERENCES ops.brands(id)   ON DELETE SET NULL,
  brand_name  text,                                     -- as typed, if the brand isn't in the app
  garment_id  uuid REFERENCES ops.garments(id) ON DELETE SET NULL,   -- catalog style
  product_id  uuid REFERENCES ops.products(id) ON DELETE SET NULL,   -- a specific order
  order_type  text,                                     -- bulk | low (garment costings)
  inputs      jsonb NOT NULL DEFAULT '{}'::jsonb,       -- what was typed in (to reopen and edit)
  breakdown   jsonb NOT NULL DEFAULT '{}'::jsonb,       -- the worked-out lines
  total_cost  numeric NOT NULL DEFAULT 0,               -- per piece (garment, embroidery) or per job (screen print)
  sale_price  numeric NOT NULL DEFAULT 0,
  per_piece   numeric,                                  -- screen print: price per piece; others = sale_price
  notes       text,
  created_by  text,
  legacy_id   text UNIQUE,                              -- old Costing app row, when imported
  created_at  timestamptz DEFAULT now(),
  updated_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_costings_garment ON ops.costings(garment_id);
CREATE INDEX IF NOT EXISTS idx_costings_product ON ops.costings(product_id);
CREATE INDEX IF NOT EXISTS idx_costings_brand   ON ops.costings(brand_id);

-- 2. Only the admin (you / partners) can see or change costings — they show your margins.
--    Works before and after ops_lockdown.sql.
ALTER TABLE ops.costings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS admin_all ON ops.costings;
CREATE POLICY admin_all ON ops.costings FOR ALL
  USING (NOT ops.ops_locked() OR ops.ops_is_admin())
  WITH CHECK (NOT ops.ops_locked() OR ops.ops_is_admin());
GRANT ALL ON ops.costings TO anon, authenticated, service_role;

-- 3. Defaults that the old app had fixed in its code (editable on the Costing page)
INSERT INTO ops.ops_settings (key, value) VALUES ('costing_defaults', '{
  "misc": 60, "packing": 5, "shipping": 10, "working_days": 25,
  "margin_bulk": 30, "margin_low": 35,
  "sp_misc_pct": 10, "sp_profit_pct": 20,
  "emb_misc_pct": 5, "emb_profit_pct": 25
}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- 4. Copy saved costings from the old Costing app (schema "costing"), once
DO $$
BEGIN
  IF to_regclass('costing.costing_history') IS NULL THEN
    RAISE NOTICE 'No old costing.costing_history table in this project; nothing to import.';
    RETURN;
  END IF;
  EXECUTE $q$
    INSERT INTO ops.costings (kind, name, brand_id, brand_name, garment_id, order_type, inputs, breakdown,
                              total_cost, sale_price, per_piece, legacy_id, created_by, created_at, updated_at)
    SELECT 'garment', coalesce(nullif(trim(h.product), ''), 'Untitled'),
           b.id, nullif(trim(h.brand), ''),
           (SELECT g.id FROM ops.garments g WHERE lower(trim(g.name)) = lower(trim(h.product))
                                              AND (b.id IS NULL OR g.brand_id = b.id) ORDER BY g.created_at LIMIT 1),
           CASE WHEN lower(coalesce(h.type, '')) = 'bulk' THEN 'bulk' ELSE 'low' END,
           jsonb_build_object('imported', true),
           jsonb_build_object(
             'fabric', h.fabric_cost, 'zips', h.zips, 'washing', h.washing, 'buttons', h.buttons,
             'eyelets', h.eyelets, 'drawstring', h.drawstring, 'elastic', h.elastic, 'stitching', h.stitching,
             'misc', h.misce, 'embroidery', h.embroidery, 'printing', h.printing,
             'packing', h.packing, 'shipping', h.shipping),
           coalesce(h.total_cost, 0), coalesce(h.sale_price, 0), coalesce(h.sale_price, 0),
           'costing_history:' || h.id, 'Old Costing app', coalesce(h."timestamp", now()), coalesce(h."timestamp", now())
    FROM costing.costing_history h
    LEFT JOIN LATERAL (SELECT id FROM ops.brands br WHERE lower(trim(br.name)) = lower(trim(h.brand)) LIMIT 1) b ON true
    ON CONFLICT (legacy_id) DO NOTHING
  $q$;
END $$;
