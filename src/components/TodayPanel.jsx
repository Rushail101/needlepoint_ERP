import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../supabaseClient.js'

// Today — the top of Home for the admin: this month vs last, and a short list of what needs you.
// Same numbers as the 10 am brief and 6 pm close (ops.np_today). Ticking an item hides it for today;
// it comes back tomorrow if it still needs doing. When the list is empty: All clear.

const ACCOUNTS_URL = (import.meta.env.VITE_ACCOUNTS_URL || '').replace(/\/$/, '')
const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })
const lakh = n => { const v = Number(n || 0); return v >= 1e5 ? `₹${(v / 1e5).toFixed(v >= 1e6 ? 1 : 2).replace(/\.?0+$/, '')}L` : inr(v) }
const fmtDay = d => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''
const STAGE = { cutting: 'Cutting', printing_embroidery: 'Print/Emb', stitching: 'Stitching', qc: 'QC', packed: 'Packed' }

function change(now, before) {
  const a = Number(now || 0), b = Number(before || 0)
  if (!b) return a ? { text: 'new', up: true } : null
  const p = Math.round(((a - b) / b) * 100)
  return { text: `${p >= 0 ? '↑' : '↓'} ${Math.abs(p)}%`, up: p >= 0 }
}

function streakOf(closes, today) {
  const v = closes || {}
  let n = 0; const d = new Date(today + 'T12:00:00')
  if (!v[today]) d.setDate(d.getDate() - 1)        // not closed yet today: count up to yesterday
  for (;;) { const k = d.toISOString().slice(0, 10); if (!v[k]) break; n++; d.setDate(d.getDate() - 1) }
  return n
}

export default function TodayPanel() {
  const [t, setT] = useState(null)
  const [failed, setFailed] = useState(false)
  const [hidden, setHidden] = useState({})
  const hideKey = t ? `np_today_done_${t.date}` : null

  useEffect(() => {
    supabase.rpc('np_today', {}).then(({ data, error }) => { if (error || !data) setFailed(true); else setT(data) })
  }, [])
  useEffect(() => {
    if (!hideKey) return
    try { setHidden(JSON.parse(localStorage.getItem(hideKey) || '{}')) } catch { setHidden({}) }
  }, [hideKey])
  const hide = id => setHidden(h => { const n = { ...h, [id]: true }; try { localStorage.setItem(hideKey, JSON.stringify(n)) } catch { /* private mode */ } return n })

  const items = useMemo(() => {
    if (!t) return []
    const acc = path => ACCOUNTS_URL ? { href: `${ACCOUNTS_URL}/#/${path}` } : null
    const out = []
    for (const o of t.late.slice(0, 3)) out.push({ id: `late:${o.id}`, icon: '⏰', tone: 'bg-red-950/60', title: `${o.name}: ${o.days_late} day${o.days_late === 1 ? '' : 's'} late`, sub: `${o.brand || ''} · ${o.qty} pcs · was due ${fmtDay(o.due_date)} · at ${STAGE[o.stage] || o.stage}`, to: `/products/${o.id}`, act: 'Open' })
    if (t.late.length > 3) out.push({ id: 'late:more', icon: '⏰', tone: 'bg-red-950/60', title: `${t.late.length - 3} more late orders`, sub: 'See all late orders', to: '/orders?view=late', act: 'View' })
    for (const o of t.stuck.filter(s => !t.late.some(l => l.id === s.id)).slice(0, 2)) out.push({ id: `stuck:${o.id}`, icon: '🐢', tone: 'bg-amber-950/60', title: `${o.name}: ${o.days} days in ${STAGE[o.stage] || o.stage}`, sub: `${o.brand || ''} · not moving`, to: `/products/${o.id}`, act: 'Open' })
    if (t.requests.length) out.push({ id: `req:${t.requests.length}`, icon: '🤝', tone: 'bg-brand-950/60', title: `${t.requests.length} order request${t.requests.length === 1 ? '' : 's'} from brands`, sub: t.requests.slice(0, 2).map(r => `${r.brand} · ${r.name} × ${r.qty}`).join(' · '), scroll: true, act: 'Review' })
    if (t.bank.to_link) out.push({ id: `bank:${t.bank.to_link}`, icon: '🏦', tone: 'bg-sky-950/60', title: `${t.bank.to_link} bank row${t.bank.to_link === 1 ? '' : 's'} to link`, sub: `${inr(t.bank.to_link_amount)} · invoice app → Bank (Bank Receipts)`, ...acc('bank'), act: 'Link' })
    for (const u of t.unpaid_proformas.slice(0, 2)) out.push({ id: `pf:${u.id}`, icon: '🧾', tone: 'bg-orange-950/60', title: `${u.invoice_number} unpaid ${u.days} days`, sub: `${u.party || ''} · ${inr(u.due)}`, ...acc('proformas'), act: 'View' })
    if (t.doubles) out.push({ id: `dbl:${t.doubles}`, icon: '🔎', tone: 'bg-gray-800', title: `${t.doubles} possible double entr${t.doubles === 1 ? 'y' : 'ies'}`, sub: 'invoice app → Journal Health', ...acc('jhealth'), act: 'Check' })
    return out
  }, [t])

  if (failed) return null      // np_today not installed yet: Home works as before
  if (!t) return <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 text-sm text-gray-500">Loading today…</div>

  const left = items.filter(i => !hidden[i.id])
  const streak = streakOf(t.closes, t.date)
  const m = t.month
  const counters = [
    [Number(m.pieces).toLocaleString('en-IN'), 'pcs stitched this month', change(m.pieces, m.pieces_last)],
    [String(m.shipped_orders), 'orders shipped', change(m.shipped_orders, m.shipped_orders_last)],
    [lakh(m.billed), 'billed', change(m.billed, m.billed_last)],
  ]
  const Act = ({ it }) => {
    const cls = 'flex-shrink-0 bg-brand-600 hover:bg-brand-700 text-white rounded-lg px-3 py-1.5 text-[12px] leading-4 font-bold'
    if (it.to) return <Link to={it.to} className={cls}>{it.act}</Link>
    if (it.href) return <a href={it.href} target="_blank" rel="noreferrer" className={cls}>{it.act}</a>
    if (it.scroll) return <button type="button" className={cls} onClick={() => document.getElementById('brand-requests')?.scrollIntoView({ behavior: 'smooth' })}>{it.act}</button>
    return null
  }

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-bold text-gray-100">✅ Today</h3>
        {streak > 0 && <span className="text-[11px] font-bold text-orange-300 bg-orange-950/60 border border-orange-900/60 rounded-full px-2 py-0.5">🔥 {streak} day{streak === 1 ? '' : 's'} closed in a row</span>}
      </div>
      <div className="grid grid-cols-3 gap-2 mb-3">
        {counters.map(([v, l, c]) => (
          <div key={l} className="bg-gray-950 border border-gray-800 rounded-xl px-3 py-2">
            <div className="text-lg font-bold text-gray-100 leading-tight">{v}</div>
            <div className="text-[10.5px] text-gray-500">{l}</div>
            {c && <div className={`text-[10.5px] font-semibold ${c.up ? 'text-emerald-400' : 'text-red-400'}`}>{c.text} vs last month</div>}
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-bold text-gray-300">Needs you</span>
        <span className="text-[11px] text-gray-500">{left.length ? `${left.length} left` : 'done'}</span>
      </div>
      {left.length === 0 ? (
        <div className="text-center py-6">
          <div className="text-4xl">🎉</div>
          <div className="font-bold text-gray-100 mt-1">All clear</div>
          <div className="text-xs text-gray-500">Nothing needs you right now. Go make something good.</div>
        </div>
      ) : (
        <div className="space-y-2">
          {left.map(it => (
            <div key={it.id} className="flex items-center gap-3 bg-gray-950 border border-gray-800 rounded-xl p-2.5">
              <span className={`w-9 h-9 rounded-lg ${it.tone} flex items-center justify-center text-base flex-shrink-0`}>{it.icon}</span>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-gray-100 truncate">{it.title}</div>
                <div className="text-[11px] text-gray-500 truncate">{it.sub}</div>
              </div>
              <Act it={it} />
              <button type="button" title="Done for today" onClick={() => hide(it.id)}
                className="flex-shrink-0 w-8 h-8 rounded-lg border border-gray-700 text-gray-400 hover:text-emerald-400 hover:border-emerald-700">✓</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
