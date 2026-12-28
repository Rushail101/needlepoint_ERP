// Link proformas / invoices / challans that aren't on any order to this order.
// The database side is supabase/add_keep_docs.sql.
import { supabase } from './supabaseClient.js'
import { orderKeyOf } from './billing.js'

const accounts = () => supabase.schema('accounts_erp')

function check({ data, error }) {
  if (!error) return data
  if (/Could not find the function|PGRST202/i.test(error.message)) throw new Error('The database needs the latest update: run add_keep_docs.sql in Supabase.')
  throw new Error(error.message)
}

export async function loadLinkable(orderKey) {
  const docs = check(await accounts().rpc('linkable_documents', { p_order_key: orderKey }))
  const { data, error } = await supabase.from('products').select('id, name, style_code, brand_id, po_number')
  if (error) throw new Error(error.message)
  return { docs: docs || [], garments: (data || []).filter(p => orderKeyOf(p) === orderKey) }
}

// Best guess of which garment an invoice line is for ("" = none).
export function guessGarment(description, garments) {
  const d = (description || '').toLowerCase()
  const has = v => v && d.includes(String(v).toLowerCase())
  const hit = garments.find(g => has(g.style_code))
    || [...garments].sort((a, b) => b.name.length - a.name.length).find(g => has(g.name))
  return hit?.id || (garments.length === 1 ? garments[0].id : '')
}

export async function linkDocument(orderKey, doc, lines) {
  check(await accounts().rpc('link_order_document', { p_order_key: orderKey, p_kind: doc.kind, p_id: doc.id, p_lines: lines }))
}

export async function unlinkDocument(doc) {
  check(await accounts().rpc('unlink_order_document', { p_kind: doc.kind, p_id: doc.id }))
}
