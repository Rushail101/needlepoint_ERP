import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { supabase } from '../supabaseClient.js'

// "What's coming in?" — the first screen of New order. Most work is a repeat of a style
// made before, so that's first; each choice opens the order form already set up for it.

const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN')
const fmtDay = d => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: '2-digit' }) : ''

function Choice({ icon, title, sub, badge, onClick, to }) {
  const inner = (
    <>
      <span className="w-12 h-12 rounded-2xl bg-brand-950/60 border border-brand-900/60 flex items-center justify-center text-2xl flex-shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block font-bold text-gray-100">{title}</span>
        <span className="block text-xs text-gray-500">{sub}</span>
      </span>
      {badge && <span className="text-[10px] font-bold text-brand-300 bg-brand-950/70 border border-brand-900 rounded-full px-2 py-0.5 whitespace-nowrap">{badge}</span>}
    </>
  )
  const cls = 'w-full flex items-center gap-3 text-left bg-gray-900 border border-gray-800 hover:border-gray-600 rounded-2xl p-4 transition'
  return to ? <Link to={to} className={cls}>{inner}</Link> : <button type="button" onClick={onClick} className={cls}>{inner}</button>
}

export default function OrderStart() {
  const navigate = useNavigate()
  const [mode, setMode] = useState('')          // '' | 'repeat' | 'sample'
  const [brands, setBrands] = useState([])
  const [orders, setOrders] = useState(null)
  const [brandId, setBrandId] = useState('')
  const [q, setQ] = useState('')

  useEffect(() => {
    Promise.all([
      supabase.from('brands').select('id, name').order('name'),
      supabase.from('products').select('id, name, brand_id, po_number, status, price_per_piece, cover_photo_url, created_at, converted_from, product_sizes(quantity)')
        .order('created_at', { ascending: false }).limit(400),
    ]).then(([b, p]) => {
      // a sample that was turned into a production order isn't a style to repeat
      const rows = p.data || [], wasSample = new Set(rows.map(o => o.converted_from).filter(Boolean))
      setBrands(b.data || []); setOrders(rows.filter(o => !wasSample.has(o.id)))
    })
  }, [])

  // brands with the most recent orders first
  const recentBrands = useMemo(() => {
    const last = {}
    ;(orders || []).forEach(o => { if (o.brand_id && !last[o.brand_id]) last[o.brand_id] = o.created_at })
    return [...brands].filter(b => last[b.id]).sort((a, b) => String(last[b.id]).localeCompare(String(last[a.id])))
  }, [brands, orders])

  const qty = o => (o.product_sizes || []).reduce((s, x) => s + (Number(x.quantity) || 0), 0)
  const samples = (orders || []).filter(o => o.status === 'sampling')

  // one row per style (latest order of each name), for the chosen brand
  const repeatList = useMemo(() => {
    const seen = new Set()
    return (orders || []).filter(o => o.status !== 'sampling' && (!brandId || o.brand_id === brandId)
      && (!q || o.name.toLowerCase().includes(q.toLowerCase())))
      .filter(o => { const k = `${o.brand_id}|${o.name.trim().toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true })
      .slice(0, 30)
  }, [orders, brandId, q])

  const brandName = id => brands.find(b => b.id === id)?.name || ''

  const Thumb = ({ o }) => (
    <span className="w-14 h-14 rounded-xl bg-gray-800 border border-gray-700 overflow-hidden flex items-center justify-center flex-shrink-0">
      {o.cover_photo_url ? <img src={o.cover_photo_url} alt="" className="w-full h-full object-cover" /> : <span className="text-2xl text-gray-600">👕</span>}
    </span>
  )

  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        {mode
          ? <button type="button" onClick={() => setMode('')} className="text-brand-500 hover:text-brand-400 text-sm font-semibold">← Back</button>
          : <Link to="/orders" className="text-brand-500 hover:text-brand-400 text-sm font-semibold">← Cancel</Link>}
        <h2 className="text-xl font-bold text-gray-100">{mode === 'repeat' ? 'Repeat an order' : mode === 'sample' ? 'Sample approved' : 'What’s coming in?'}</h2>
        <div className="w-12" />
      </div>

      {!mode && (
        <div className="space-y-2.5">
          <Choice icon="🔁" title="Repeat an order" sub="Same style again, new quantities" badge="most orders" onClick={() => setMode('repeat')} />
          <Choice icon="✨" title="New style" sub="For a brand you already work with" to="/orders/new?mode=style" />
          <Choice icon="🏷️" title="New brand" sub="First order from someone new" to="/orders/new?mode=brand" />
          <Choice icon="🧪" title="Sample approved" sub={`Turn a sample into production${samples.length ? ` · ${samples.length} sample${samples.length === 1 ? '' : 's'} open` : ''}`} onClick={() => setMode('sample')} />
          <p className="text-xs text-gray-500 pt-1">📲 On the move? Type <b className="text-gray-300">new order</b> to the Telegram bot.</p>
        </div>
      )}

      {mode === 'repeat' && (
        <div>
          <div className="flex gap-2 overflow-x-auto pb-2">
            <button type="button" onClick={() => setBrandId('')}
              className={`px-3 py-1.5 rounded-full text-sm whitespace-nowrap ${!brandId ? 'bg-brand-600 text-white' : 'bg-gray-800 border border-gray-700 text-gray-300'}`}>All brands</button>
            {recentBrands.map(b => (
              <button key={b.id} type="button" onClick={() => setBrandId(b.id)}
                className={`px-3 py-1.5 rounded-full text-sm whitespace-nowrap ${brandId === b.id ? 'bg-brand-600 text-white' : 'bg-gray-800 border border-gray-700 text-gray-300'}`}>{b.name}</button>
            ))}
          </div>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="🔍 Search a style"
            className="w-full bg-gray-950 border border-gray-700 text-gray-100 rounded-xl px-3.5 py-2.5 text-sm mb-3 focus:outline-none focus:border-brand-500" />
          {orders === null && <p className="text-sm text-gray-500">Loading…</p>}
          {orders && repeatList.length === 0 && <p className="text-sm text-gray-500">No past orders{brandId ? ` for ${brandName(brandId)}` : ''} yet. Use New style instead.</p>}
          <div className="space-y-2">
            {repeatList.map(o => (
              <div key={o.id} className="flex items-center gap-3 bg-gray-900 border border-gray-800 rounded-2xl p-2.5">
                <Thumb o={o} />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-gray-100 truncate">{o.name}</div>
                  <div className="text-[11px] text-gray-500 truncate">
                    {!brandId && <>{brandName(o.brand_id)} · </>}{qty(o) ? `${qty(o)} pcs · ` : ''}{o.price_per_piece ? `${inr(o.price_per_piece)}/pc · ` : ''}{fmtDay(o.created_at)}{o.po_number ? ` · ${o.po_number}` : ''}
                  </div>
                </div>
                <button type="button" onClick={() => navigate(`/orders/new?repeat=${o.id}`)}
                  className="bg-brand-600 hover:bg-brand-700 text-white rounded-xl px-3.5 py-2 text-sm font-bold">Repeat</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {mode === 'sample' && (
        <div className="space-y-2">
          {orders && samples.length === 0 && <p className="text-sm text-gray-500">No open samples. Samples are orders created as “Sampling”.</p>}
          {samples.map(o => (
            <div key={o.id} className="flex items-center gap-3 bg-gray-900 border border-gray-800 rounded-2xl p-2.5">
              <Thumb o={o} />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-gray-100 truncate">{o.name}</div>
                <div className="text-[11px] text-gray-500 truncate">{brandName(o.brand_id)} · sample from {fmtDay(o.created_at)}</div>
              </div>
              <button type="button" onClick={() => navigate(`/orders/new?convert=${o.id}`)}
                className="bg-emerald-700 hover:bg-emerald-600 text-white rounded-xl px-3.5 py-2 text-sm font-bold">🏭 Convert</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
