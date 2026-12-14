import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase, must } from '../supabaseClient.js'
import { toast } from './Toast'
import { useAuth } from './PinGate.jsx'
import { orderKeyOf } from '../billing.js'
import { canMakeProforma, createOrderProforma, printOrderDocument } from '../proforma.js'

// Orders a brand placed from its portal (products.client_request). Nothing is final until you
// Accept: then it's a normal order and, if you choose, its proforma is made.
// Shown at the top of Orders and on Home; renders nothing when there are none.

const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN')
const fmtDay = d => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''

export default function BrandRequests({ compact = false, onChange }) {
  const { user } = useAuth()
  const [groups, setGroups] = useState([])
  const [busy, setBusy] = useState('')
  const mayProforma = canMakeProforma(user)

  const load = async () => {
    const { data, error } = await supabase.from('products')
      .select('id, name, brand_id, po_number, price_per_piece, gst_rate, due_date, created_at, cover_photo_url, brands(name), product_sizes(size_label, quantity)')
      .eq('client_request', true).order('created_at', { ascending: false })
    if (error) { setGroups([]); return }   // column not added yet: nothing to show
    const by = new Map()
    for (const p of data || []) {
      const k = orderKeyOf(p)
      if (!by.has(k)) by.set(k, { key: k, brand: p.brands?.name || 'Brand', po: p.po_number, due: p.due_date, at: p.created_at, items: [] })
      by.get(k).items.push(p)
    }
    setGroups([...by.values()])
  }
  useEffect(() => { load() }, [])

  if (!groups.length) return null
  const qty = p => (p.product_sizes || []).reduce((s, x) => s + (Number(x.quantity) || 0), 0)
  const sizes = p => (p.product_sizes || []).filter(x => Number(x.quantity) > 0).map(x => `${x.size_label} ${x.quantity}`).join(' · ')

  async function accept(g, withProforma) {
    setBusy(g.key)
    try {
      for (const p of g.items) must(await supabase.from('products').update({ client_request: false }).eq('id', p.id), 'Accepting')
      toast(`Accepted ${g.brand}'s order`, 'success')
      if (withProforma) {
        try {
          const pf = await createOrderProforma(g.key)
          toast(`Proforma ${pf.number} made: ₹${Number(pf.total).toLocaleString('en-IN')}`, 'success', 7000)
          await printOrderDocument(pf.id)
        } catch (e) { toast(`Accepted, but the proforma wasn't made: ${e.message}`, 'error', 9000) }
      }
      await load(); onChange?.()
    } catch (e) { toast(e.message, 'error') }
    setBusy('')
  }

  return (
    <div id="brand-requests" className="bg-gray-900 border border-brand-900/70 rounded-2xl p-4 mb-4">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-bold text-gray-100">🤝 New from brands <span className="text-brand-400">({groups.length})</span></h3>
        <span className="text-[11px] text-gray-500">Placed from their portal · starts once you accept</span>
      </div>
      <div className="space-y-2">
        {groups.slice(0, compact ? 3 : 20).map(g => (
          <div key={g.key} className="bg-gray-950 border border-gray-800 rounded-xl p-3">
            <div className="flex items-start gap-3">
              <div className="w-12 h-12 rounded-lg bg-gray-800 border border-gray-700 overflow-hidden flex items-center justify-center flex-shrink-0">
                {g.items[0].cover_photo_url ? <img src={g.items[0].cover_photo_url} alt="" className="w-full h-full object-cover" /> : <span className="text-xl text-gray-600">👕</span>}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-gray-100">{g.brand} wants {g.items.map(p => `${p.name} × ${qty(p)}`).join(', ')}</div>
                <div className="text-[11px] text-gray-500">
                  {g.items.map(p => sizes(p)).filter(Boolean).join(' / ')}
                  {g.due ? ` · by ${fmtDay(g.due)}` : ''}
                  {g.items[0].price_per_piece ? ` · ${inr(g.items[0].price_per_piece)}/pc` : ' · no rate yet'}
                  {` · sent ${fmtDay(g.at)}`}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 mt-2.5">
              {mayProforma && (
                <button type="button" disabled={busy === g.key} onClick={() => accept(g, true)}
                  className="bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white rounded-lg px-3 py-1.5 text-[12px] leading-4 font-bold">✅ Accept + proforma</button>
              )}
              <button type="button" disabled={busy === g.key} onClick={() => accept(g, false)}
                className={`${mayProforma ? 'bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700' : 'bg-emerald-700 hover:bg-emerald-600 text-white'} disabled:opacity-50 rounded-lg px-3 py-1.5 text-[12px] leading-4 font-bold`}>✅ Accept{mayProforma ? ' only' : ''}</button>
              <Link to={`/products/${g.items[0].id}`} className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-200 rounded-lg px-3 py-1.5 text-[12px] leading-4 font-bold">✏️ Change</Link>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
