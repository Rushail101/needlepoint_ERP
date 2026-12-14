-- ═══════════════════════════════════════════════════════════════════════════
-- Needle Point — orders a brand places from its portal wait for you to accept
-- Safe to run more than once. Adds one column; existing orders are unchanged.
-- ═══════════════════════════════════════════════════════════════════════════
ALTER TABLE ops.products ADD COLUMN IF NOT EXISTS client_request boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_products_client_request ON ops.products(client_request) WHERE client_request;
