// Deleting an order (or some garments of it). The database checks Accounts
// first: an invoiced/challaned order or a proforma with an advance is refused;
// a plain proforma is marked cancelled (number kept) after you confirm.
import { supabase } from './supabaseClient.js'
import { normRole } from './permissions.js'
import { sendTelegramMessage } from './telegram.js'

export const canDeleteOrders = user => normRole(user?.role) === 'admin'

// products: [{ id, name, po_number, style_code }], brandName for the alert.
// Returns the result, or null if you backed out.
export async function deleteOrder(products, { brandName = '', whole = true } = {}) {
  const ids = products.map(p => p.id)
  const what = products.length === 1 ? `"${products[0].name}"` : `this order (${products.length} garments)`
  if (!confirm(`Delete ${what}?\n\nThis removes ${products.length === 1 ? 'its' : 'their'} sizes, photos, work logs, dispatches and samples. It can't be undone.`)) return null

  let { data, error } = await supabase.rpc('ops_delete_order', { p_product_ids: ids, p_cancel_proformas: false })
  if (error) throw new Error(friendly(error))
  if (data?.needs_confirm) {
    const list = data.proformas.join(', ')
    if (!confirm(`This order has proforma ${list} in Accounts.\n\nDelete the order and mark the proforma cancelled? Its number is kept, the same as Cancel in Accounts.`)) return null
    ;({ data, error } = await supabase.rpc('ops_delete_order', { p_product_ids: ids, p_cancel_proformas: true }))
    if (error) throw new Error(friendly(error))
  }

  const po = products.find(p => p.po_number)?.po_number
  sendTelegramMessage([
    `🗑️ <b>${whole && products.length > 1 ? 'ORDER' : 'GARMENT'} DELETED</b>`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `<b>Brand:</b> ${brandName || '—'}`,
    `<b>PO Number:</b> ${po || 'N/A'}`,
    ...products.map(p => `• ${p.name}${p.style_code ? ` (${p.style_code})` : ''}`),
    ...(data?.cancelled?.length ? [`<b>Proforma cancelled:</b> ${data.cancelled.join(', ')}`] : []),
  ].join('\n'))
  return data
}

// Delete whole orders and leave every accounts document (proforma, invoice,
// challan) exactly as it is, just un-linked so it can be linked again later.
export async function deleteOrdersKeepDocs(products) {
  const list = products.slice(0, 8).map(p => `• ${p.name}${p.po_number ? ` (${p.po_number})` : ''}`).join('\n')
  const more = products.length > 8 ? `\n…and ${products.length - 8} more` : ''
  if (!confirm(`Delete ${products.length} garment${products.length === 1 ? '' : 's'}?\n\n${list}${more}\n\nProformas, invoices, challans and payments in Accounts are NOT touched.\n\nSizes, photos, work logs, dispatches and samples of these garments are removed. It can't be undone.`)) return null

  const { data, error } = await supabase.rpc('ops_delete_orders_keep_docs', { p_product_ids: products.map(p => p.id) })
  if (error) throw new Error(friendly(error, 'add_keep_docs.sql'))

  sendTelegramMessage([
    `🗑️ <b>${products.length} GARMENT(S) DELETED</b> (accounts documents kept)`,
    `━━━━━━━━━━━━━━━━━━━━`,
    ...products.slice(0, 30).map(p => `• ${p.name}${p.po_number ? ` (${p.po_number})` : ''}`),
    ...(data?.kept?.length ? [`<b>Kept in Accounts:</b> ${data.kept.join(', ')}`] : []),
  ].join('\n'))
  return data
}

function friendly(error, file = 'UPDATE_orders.sql (or the latest INVOICE_ERP_COMPLETE.sql)') {
  const m = error?.message || String(error)
  if (/Could not find the function|PGRST202/i.test(m)) return 'The database needs the latest update: run ' + file + ' in Supabase.'
  return m.replace(/^ERROR:\s*/, '')
}
