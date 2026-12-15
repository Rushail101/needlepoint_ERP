import { useEffect, useMemo, useState } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { supabase, must, getSettings, saveSetting } from '../supabaseClient.js'
import { toast } from '../components/Toast'
import { useAuth } from '../components/PinGate.jsx'
import { inputClass, labelClass } from '../components/Modal.jsx'
import {
  COSTING_DEFAULTS, GARMENT_FIELDS, GARMENT_LINES, garmentInputs, calcGarment,
  screenPrintInputs, calcScreenPrint, embroideryInputs, calcEmbroidery, r2,
} from '../costing.js'

// Costing — the old Costing app (garment sheet, screen printing, embroidery, history),
// now saved in the ERP and linked to a brand, a catalog style and/or an order.
// Admin only: it shows your margins.

const inr = v => '₹' + Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const KIND = { garment: 'Garment', screen_print: 'Screen printing', embroidery: 'Embroidery' }
const card = 'bg-gray-900 border border-gray-800 rounded-2xl p-4'
const numInput = inputClass.replace('mb-3', 'mb-0')

function Num({ label, value, onChange, hint, step = 'any' }) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <input type="number" inputMode="decimal" min="0" step={step} value={value} placeholder="0"
        onChange={e => onChange(e.target.value)} className={numInput} />
      {hint && <span className="block text-[11px] text-gray-500 mt-1">{hint}</span>}
    </label>
  )
}

function Stat({ label, value, strong, tone }) {
  return (
    <div className="bg-gray-950 border border-gray-800 rounded-xl px-3 py-2.5">
      <div className="text-[11px] uppercase tracking-wider text-gray-500 font-bold">{label}</div>
      <div className={`${strong ? 'text-lg font-bold' : 'text-sm font-semibold'} ${tone || 'text-gray-100'}`}>{value}</div>
    </div>
  )
}

export default function Costing() {
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const [tab, setTab] = useState(params.get('tab') || 'garment')
  const [defaults, setDefaults] = useState(COSTING_DEFAULTS)
  const [brands, setBrands] = useState([])
  const [garments, setGarments] = useState([])
  const [orders, setOrders] = useState([])
  const [saved, setSaved] = useState([])
  const [ready, setReady] = useState(true)
  const [editing, setEditing] = useState(null)   // costing row being edited

  // link + name (shared by all three calculators)
  const [link, setLink] = useState({ brand_id: '', brand_name: '', garment_id: '', product_id: '', notes: '' })
  // each calculator keeps its own name (a garment and its embroidery design are different things)
  const [names, setNames] = useState({ garment: '', screen_print: '', embroidery: '' })
  const name = names[tab] || ''
  const setName = v => setNames(x => ({ ...x, [tab]: v }))
  const [g, setG] = useState(() => garmentInputs())
  const [sp, setSp] = useState(() => screenPrintInputs())
  const [emb, setEmb] = useState(() => embroideryInputs())
  const [showFixed, setShowFixed] = useState(false)
  const [otherBrand, setOtherBrand] = useState(false)   // brand typed in, not one of the app's brands
  const [setCatalogPrice, setSetCatalogPrice] = useState(false)
  const [saving, setSaving] = useState(false)

  const load = async () => {
    const [b, gm, o, c, s] = await Promise.all([
      supabase.from('brands').select('id, name').order('name'),
      supabase.from('garments').select('id, name, style_code, brand_id, default_price_per_piece').order('name'),
      supabase.from('products').select('id, name, po_number, brand_id, price_per_piece, garment_id, created_at').order('created_at', { ascending: false }).limit(500),
      supabase.from('costings').select('*').order('created_at', { ascending: false }),
      getSettings(true),
    ])
    setBrands(b.data || []); setGarments(gm.data || []); setOrders(o.data || [])
    if (c.error) { setReady(false); setSaved([]) } else { setReady(true); setSaved(c.data || []) }
    const d = { ...COSTING_DEFAULTS, ...(s?.costing_defaults || {}) }
    setDefaults(d)
    return { garments: gm.data || [], orders: o.data || [], defaults: d }
  }

  // first load; ?garment= / ?product= from the Catalog or an order pre-fill the link
  useEffect(() => {
    load().then(({ garments: gl, orders: ol, defaults: d }) => {
      setG(garmentInputs(d)); setSp(screenPrintInputs(d)); setEmb(embroideryInputs(d))
      const pid = params.get('product'), gid = params.get('garment')
      if (pid) {
        const o = ol.find(x => x.id === pid)
        if (o) { setLink(l => ({ ...l, product_id: o.id, brand_id: o.brand_id || '', garment_id: o.garment_id || '' })); setNames(x => ({ ...x, garment: o.name })) }
      } else if (gid) {
        const gm = gl.find(x => x.id === gid)
        if (gm) { setLink(l => ({ ...l, garment_id: gm.id, brand_id: gm.brand_id || '' })); setNames(x => ({ ...x, garment: gm.name })) }
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const goTab = t => { setTab(t); setParams(p => { const n = new URLSearchParams(p); n.set('tab', t); return n }, { replace: true }) }

  const gRes = useMemo(() => calcGarment(g), [g])
  const spRes = useMemo(() => calcScreenPrint(sp), [sp])
  const embRes = useMemo(() => calcEmbroidery(emb), [emb])

  const brandGarments = garments.filter(x => !link.brand_id || x.brand_id === link.brand_id)
  const brandOrders = orders.filter(x => !link.brand_id || x.brand_id === link.brand_id)
  const savedDesigns = kind => saved.filter(s => s.kind === kind)

  function pickStyle(id) {
    const gm = garments.find(x => x.id === id)
    setLink(l => ({ ...l, garment_id: id, brand_id: gm?.brand_id || l.brand_id }))
    setNames(x => ({ ...x, garment: x.garment || gm?.name || '' }))
  }
  function pickOrder(id) {
    const o = orders.find(x => x.id === id)
    setLink(l => ({ ...l, product_id: id, brand_id: o?.brand_id || l.brand_id, garment_id: o?.garment_id || l.garment_id }))
    setNames(x => ({ ...x, garment: x.garment || o?.name || '' }))
  }

  function reset() {
    setEditing(null); setSetCatalogPrice(false); setOtherBrand(false)
    setLink({ brand_id: '', brand_name: '', garment_id: '', product_id: '', notes: '' })
    setNames({ garment: '', screen_print: '', embroidery: '' })
    setG(garmentInputs(defaults)); setSp(screenPrintInputs(defaults)); setEmb(embroideryInputs(defaults))
  }

  function open(row) {
    if (row.inputs?.imported) {
      // The old app only kept each line's amount: put those in as-is (fabric as rate × 1, stitching as
      // one day's pay for one piece) so the totals match, and save it as a new costing.
      const b = row.breakdown || {}, base = garmentInputs(defaults)
      const cost = Number(row.total_cost) || 0, sale = Number(row.sale_price) || 0
      const type = row.order_type === 'bulk' ? 'bulk' : 'low'
      const pct = cost > 0 && sale > 0 ? r2((sale / cost - 1) * 100) : null
      const g2 = { ...base, order_type: type, fabric_rate: b.fabric ?? '', fabric_used: b.fabric != null ? 1 : '',
        tailor_salary: b.stitching ? r2(b.stitching * (Number(base.working_days) || 25)) : '', pieces_per_day: b.stitching ? 1 : '',
        misc: b.misc ?? base.misc, packing: b.packing ?? base.packing, shipping: b.shipping ?? base.shipping }
      for (const [k] of GARMENT_FIELDS) if (b[k] != null && b[k] !== 0) g2[k] = b[k]
      if (pct != null) g2[type === 'bulk' ? 'margin_bulk' : 'margin_low'] = pct
      setEditing(null); setOtherBrand(!row.brand_id && !!row.brand_name)
      setLink({ brand_id: row.brand_id || '', brand_name: row.brand_name || '', garment_id: row.garment_id || '', product_id: row.product_id || '', notes: row.notes || '' })
      setNames(x => ({ ...x, garment: row.name })); setG(g2)
      goTab('garment'); window.scrollTo({ top: 0, behavior: 'smooth' })
      toast('Copied into the calculator. Saving makes a new costing; the old one stays as it is.', 'info')
      return
    }
    setEditing(row); setOtherBrand(!row.brand_id && !!row.brand_name)
    setLink({ brand_id: row.brand_id || '', brand_name: row.brand_name || '', garment_id: row.garment_id || '', product_id: row.product_id || '', notes: row.notes || '' })
    setNames(x => ({ ...x, [row.kind]: row.name }))
    if (row.kind === 'garment') setG({ ...garmentInputs(defaults), ...row.inputs })
    if (row.kind === 'screen_print') setSp({ ...screenPrintInputs(defaults), ...row.inputs })
    if (row.kind === 'embroidery') setEmb({ ...embroideryInputs(defaults), ...row.inputs })
    goTab(row.kind); window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  async function save(asNew = false) {
    if (!name.trim()) { toast(tab === 'garment' ? 'Enter the product description' : 'Enter the design name', 'error'); return }
    const kind = tab
    const base = {
      kind, name: name.trim(), brand_id: link.brand_id || null,
      brand_name: link.brand_id ? (brands.find(b => b.id === link.brand_id)?.name || null) : otherBrand ? (link.brand_name.trim() || null) : null,
      // style / order links are for garment costings; a print or embroidery design is reused across styles
      garment_id: kind === 'garment' ? (link.garment_id || null) : null, product_id: kind === 'garment' ? (link.product_id || null) : null,
      notes: link.notes.trim() || null,
      updated_at: new Date().toISOString(),
    }
    let row
    if (kind === 'garment') {
      if (!(gRes.cost > 0)) { toast('Enter some costs first', 'error'); return }
      row = { ...base, order_type: g.order_type, inputs: g, breakdown: gRes.lines, total_cost: gRes.cost, sale_price: gRes.sale, per_piece: gRes.sale }
    } else if (kind === 'screen_print') {
      row = { ...base, inputs: sp, breakdown: spRes, total_cost: spRes.totalProject, sale_price: spRes.priceWithScreen, per_piece: spRes.perPiece }
    } else {
      row = { ...base, inputs: emb, breakdown: embRes, total_cost: embRes.withMisc, sale_price: embRes.finalPrice, per_piece: embRes.finalPrice }
    }
    setSaving(true)
    try {
      if (editing && !asNew) must(await supabase.from('costings').update(row).eq('id', editing.id), 'Saving costing')
      else must(await supabase.from('costings').insert({ ...row, created_by: user?.name || null }), 'Saving costing')
      if (kind === 'garment' && setCatalogPrice && link.garment_id) {
        must(await supabase.from('garments').update({ default_price_per_piece: gRes.sale }).eq('id', link.garment_id), 'Setting catalog price')
      }
      toast(editing && !asNew ? 'Costing updated' : 'Costing saved', 'success')
      await load()
      setEditing(null)
    } catch (e) { toast(e.message, 'error') }
    setSaving(false)
  }

  async function saveDefaults() {
    const d = { ...defaults, misc: Number(g.misc) || 0, packing: Number(g.packing) || 0, shipping: Number(g.shipping) || 0,
      working_days: Number(g.working_days) || 25, margin_bulk: Number(g.margin_bulk) || 0, margin_low: Number(g.margin_low) || 0 }
    try { await saveSetting('costing_defaults', d); setDefaults(d); toast('Saved as your defaults for new costings', 'success') }
    catch (e) { toast(e.message, 'error') }
  }

  if (!ready) {
    return (
      <div className={card}>
        <h2 className="text-xl font-bold text-gray-100 mb-2">🧮 Costing</h2>
        <p className="text-sm text-gray-400">The costing table isn't set up yet. Run <code className="text-brand-400">supabase/add_costing.sql</code> in the Supabase SQL editor once, then reload.</p>
      </div>
    )
  }

  const tabs = [['garment', '👕 Garment'], ['screen_print', '🖨️ Screen printing'], ['embroidery', '🪡 Embroidery'], ['saved', `📚 Saved (${saved.length})`]]

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-xl font-bold text-gray-100">🧮 Costing</h2>
        {editing && tab !== 'saved' && (
          <button onClick={reset} className="text-xs text-gray-400 hover:text-gray-200 border border-gray-700 rounded-lg px-3 py-1.5">+ New costing</button>
        )}
      </div>
      <p className="text-sm text-gray-500 mb-4">Work out what a style costs to make and what to charge. Link it to a catalog style or an order to compare with what you bill.</p>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 bg-gray-950 border border-gray-800 rounded-xl p-1 mb-4">
        {tabs.map(([k, label]) => (
          <button key={k} onClick={() => goTab(k)}
            className={`rounded-lg py-2 text-xs sm:text-sm font-semibold transition ${tab === k ? 'bg-brand-600 text-white' : 'text-gray-400 hover:text-gray-200'}`}>{label}</button>
        ))}
      </div>

      {tab !== 'saved' && (
        <>
          {editing && (
            <div className="mb-3 text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2">
              Editing “{editing.name}” from {new Date(editing.created_at).toLocaleDateString('en-IN')}. Save updates it, or save as a new costing.
            </div>
          )}
          <div className={`${card} mb-4`}>
            <div className="grid sm:grid-cols-2 gap-x-4">
              <label className="block">
                <span className={labelClass}>{tab === 'garment' ? 'Product description' : 'Design name'}</span>
                <input value={name} onChange={e => setName(e.target.value)} className={inputClass}
                  placeholder={tab === 'garment' ? 'e.g. Oversized hoodie 400gsm' : 'e.g. Back logo 6 colour'} />
              </label>
              <label className="block">
                <span className={labelClass}>Brand</span>
                <select value={link.brand_id || (otherBrand ? '__other' : '')} className={inputClass}
                  onChange={e => { const v = e.target.value; setOtherBrand(v === '__other'); setLink(l => ({ ...l, brand_id: v === '__other' ? '' : v, brand_name: v === '__other' ? l.brand_name : '', garment_id: '', product_id: '' })) }}>
                  <option value="">—</option>
                  {brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                  <option value="__other">Other (type it)</option>
                </select>
              </label>
              {otherBrand && (
                <label className="block sm:col-span-2">
                  <span className={labelClass}>Brand name</span>
                  <input value={link.brand_name} onChange={e => setLink(l => ({ ...l, brand_name: e.target.value }))} className={inputClass} placeholder="Brand not in the app yet" />
                </label>
              )}
              {tab === 'garment' && (
                <>
                  <label className="block">
                    <span className={labelClass}>Catalog style <span className="normal-case font-normal text-gray-500">(optional)</span></span>
                    <select value={link.garment_id} onChange={e => pickStyle(e.target.value)} className={inputClass}>
                      <option value="">— not linked —</option>
                      {brandGarments.map(x => <option key={x.id} value={x.id}>{x.name}{x.style_code ? ` · ${x.style_code}` : ''}</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className={labelClass}>Order <span className="normal-case font-normal text-gray-500">(optional)</span></span>
                    <select value={link.product_id} onChange={e => pickOrder(e.target.value)} className={inputClass}>
                      <option value="">— not linked —</option>
                      {brandOrders.map(x => <option key={x.id} value={x.id}>{x.name}{x.po_number ? ` · ${x.po_number}` : ''}{x.price_per_piece ? ` · ${inr(x.price_per_piece)}/pc` : ''}</option>)}
                    </select>
                  </label>
                </>
              )}
            </div>
          </div>
        </>
      )}

      {tab === 'garment' && (
        <div className="grid lg:grid-cols-[1fr_340px] gap-4">
          <div className={card}>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Num label="Fabric rate (per m / kg)" value={g.fabric_rate} onChange={v => setG({ ...g, fabric_rate: v })} />
              <Num label="Fabric used (per piece)" value={g.fabric_used} onChange={v => setG({ ...g, fabric_used: v })} hint={gRes.lines.fabric ? `= ${inr(gRes.lines.fabric)}` : null} />
              {GARMENT_FIELDS.filter(([k]) => !['embroidery', 'printing'].includes(k)).map(([k, label]) => (
                <Num key={k} label={label} value={g[k]} onChange={v => setG({ ...g, [k]: v })} />
              ))}
              <Num label="Tailor salary (month)" value={g.tailor_salary} onChange={v => setG({ ...g, tailor_salary: v })} />
              <Num label="Pieces made / day" value={g.pieces_per_day} onChange={v => setG({ ...g, pieces_per_day: v })} step="1" hint={gRes.lines.stitching ? `Stitching ${inr(gRes.lines.stitching)}/pc` : null} />
              {['embroidery', 'printing'].map(k => {
                const kind = k === 'embroidery' ? 'embroidery' : 'screen_print'
                const designs = savedDesigns(kind)
                return (
                  <div key={k}>
                    <Num label={k === 'embroidery' ? 'Embroidery' : 'Printing'} value={g[k]} onChange={v => setG({ ...g, [k]: v })} />
                    {designs.length > 0 && (
                      <select value="" onChange={e => { const d = designs.find(x => x.id === e.target.value); if (d) setG({ ...g, [k]: r2(d.per_piece) }) }}
                        className="mt-1 w-full bg-gray-950 border border-gray-800 text-gray-400 rounded-lg px-2 py-1 text-[11px]">
                        <option value="">Use a saved design…</option>
                        {designs.map(d => <option key={d.id} value={d.id}>{d.name} · {inr(d.per_piece)}/pc</option>)}
                      </select>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="mt-4">
              <span className={labelClass}>Order size</span>
              <div className="grid grid-cols-2 gap-2">
                {[['bulk', `Bulk · ${g.margin_bulk}% margin`], ['low', `Low quantity · ${g.margin_low}% margin`]].map(([k, label]) => (
                  <button key={k} type="button" onClick={() => setG({ ...g, order_type: k })}
                    className={`rounded-xl py-2.5 text-sm font-semibold border transition ${g.order_type === k ? 'bg-brand-600 border-brand-600 text-white' : 'bg-gray-950 border-gray-700 text-gray-300'}`}>{label}</button>
                ))}
              </div>
            </div>

            <button type="button" onClick={() => setShowFixed(s => !s)} className="mt-4 text-xs text-gray-400 hover:text-gray-200">
              {showFixed ? '▾' : '▸'} Fixed values: misc {inr(g.misc)}, packing {inr(g.packing)}, shipping {inr(g.shipping)}, {g.working_days} working days
            </button>
            {showFixed && (
              <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-3 bg-gray-950/50 border border-gray-800 rounded-xl p-3">
                <Num label="Misc" value={g.misc} onChange={v => setG({ ...g, misc: v })} />
                <Num label="Packing" value={g.packing} onChange={v => setG({ ...g, packing: v })} />
                <Num label="Shipping" value={g.shipping} onChange={v => setG({ ...g, shipping: v })} />
                <Num label="Working days / month" value={g.working_days} onChange={v => setG({ ...g, working_days: v })} step="1" />
                <Num label="Bulk margin %" value={g.margin_bulk} onChange={v => setG({ ...g, margin_bulk: v })} />
                <Num label="Low qty margin %" value={g.margin_low} onChange={v => setG({ ...g, margin_low: v })} />
                <button type="button" onClick={saveDefaults} className="sm:col-span-3 text-xs text-brand-400 hover:text-brand-300 text-left">💾 Use these as my defaults for new costings</button>
              </div>
            )}
          </div>

          <div className={`${card} h-fit lg:sticky lg:top-4`}>
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">Per piece</div>
            <div className="space-y-1 text-sm mb-3">
              {GARMENT_LINES.filter(([k]) => gRes.lines[k]).map(([k, label]) => (
                <div key={k} className="flex justify-between text-gray-300"><span>{label}</span><span className="tabular-nums">{inr(gRes.lines[k])}</span></div>
              ))}
            </div>
            {gRes.warning && <p className="text-xs text-amber-400 mb-2">{gRes.warning}</p>}
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Cost" value={inr(gRes.cost)} strong />
              <Stat label="Sale price" value={inr(gRes.sale)} strong tone="text-emerald-400" />
              <Stat label="Profit / pc" value={inr(gRes.profit)} />
              <Stat label="Margin" value={`${gRes.marginPct}%`} />
            </div>
            {link.garment_id && (
              <label className="flex items-start gap-2 mt-3 text-xs text-gray-400">
                <input type="checkbox" checked={setCatalogPrice} onChange={e => setSetCatalogPrice(e.target.checked)} className="mt-0.5" />
                <span>Also set {inr(gRes.sale)} as the catalog price for “{garments.find(x => x.id === link.garment_id)?.name}”</span>
              </label>
            )}
            <SaveButtons editing={editing} saving={saving} onSave={save} />
          </div>
        </div>
      )}

      {tab === 'screen_print' && (
        <div className="grid lg:grid-cols-[1fr_340px] gap-4">
          <div className={card}>
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">💰 Operator & 🎨 materials</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
              <Num label="Operator / month" value={sp.operator_salary} onChange={v => setSp({ ...sp, operator_salary: v })} hint={`${inr(spRes.operatorPerDay)}/day`} />
              <Num label="Screen making" value={sp.screen_making} onChange={v => setSp({ ...sp, screen_making: v })} />
              <Num label="Ink / colour" value={sp.ink_per_colour} onChange={v => setSp({ ...sp, ink_per_colour: v })} />
              <Num label="No. of colours" value={sp.no_colours} onChange={v => setSp({ ...sp, no_colours: v })} step="1" />
            </div>
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">⚡ Electricity & 📦 production</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Num label="kW" value={sp.electricity_kwatt} onChange={v => setSp({ ...sp, electricity_kwatt: v })} />
              <Num label="Cost / kW" value={sp.cost_per_kw} onChange={v => setSp({ ...sp, cost_per_kw: v })} />
              <Num label="No. of pieces" value={sp.no_pieces} onChange={v => setSp({ ...sp, no_pieces: v })} step="1" />
              <Num label="No. of days" value={sp.no_days} onChange={v => setSp({ ...sp, no_days: v })} step="1" />
              <Num label="Misc %" value={sp.misc_pct} onChange={v => setSp({ ...sp, misc_pct: v })} />
              <Num label="Profit %" value={sp.profit_pct} onChange={v => setSp({ ...sp, profit_pct: v })} />
            </div>
          </div>
          <div className={`${card} h-fit lg:sticky lg:top-4`}>
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Electricity" value={inr(spRes.totalElectricity)} />
              <Stat label="Material / design" value={inr(spRes.makingPerDesign)} />
              <Stat label="Total prints" value={spRes.totalPrints} />
              <Stat label="Job work" value={inr(spRes.jobWork)} />
              <Stat label="Cost / day (all)" value={inr(spRes.perDay)} />
              <Stat label="Project cost" value={inr(spRes.totalProject)} strong />
              <Stat label="Price with screen" value={inr(spRes.priceWithScreen)} strong tone="text-emerald-400" />
              <Stat label="Without screen" value={inr(spRes.priceWithoutScreen)} />
            </div>
            <div className="mt-2"><Stat label="Per piece (no screen)" value={inr(spRes.perPiece)} strong tone="text-emerald-400" /></div>
            <SaveButtons editing={editing} saving={saving} onSave={save} />
          </div>
        </div>
      )}

      {tab === 'embroidery' && (
        <div className="grid lg:grid-cols-[1fr_340px] gap-4">
          <div className={card}>
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">🧵 Stitching & 🧶 thread</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
              <Num label="No. of stitches" value={emb.no_stitches} onChange={v => setEmb({ ...emb, no_stitches: v })} step="1" hint={`${embRes.time} min per design`} />
              <Num label="Stitches / min" value={emb.rate_per_min} onChange={v => setEmb({ ...emb, rate_per_min: v })} />
              <Num label="Reel length (m)" value={emb.reel_length} onChange={v => setEmb({ ...emb, reel_length: v })} hint={`${embRes.threadLength} m used`} />
              <Num label="Reel cost" value={emb.reel_cost} onChange={v => setEmb({ ...emb, reel_cost: v })} hint={`${inr(embRes.costPerMeter)}/m · thread ${inr(embRes.threadCost)}`} />
            </div>
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-2">⚡ Electricity & 👤 operator</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Num label="Unit cost" value={emb.unit_cost} onChange={v => setEmb({ ...emb, unit_cost: v })} />
              <Num label="Machine kW" value={emb.machine_kwatt} onChange={v => setEmb({ ...emb, machine_kwatt: v })} hint={`₹${embRes.electricityPerMinute}/min`} />
              <Num label="Operator / month" value={emb.operator_salary} onChange={v => setEmb({ ...emb, operator_salary: v })} hint={`${inr(embRes.operatorPerDesign)} per design`} />
              <Num label="Misc %" value={emb.misc_pct} onChange={v => setEmb({ ...emb, misc_pct: v })} />
              <Num label="Profit %" value={emb.profit_pct} onChange={v => setEmb({ ...emb, profit_pct: v })} />
            </div>
          </div>
          <div className={`${card} h-fit lg:sticky lg:top-4`}>
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Before misc" value={inr(embRes.beforeMisc)} />
              <Stat label={`With misc ${emb.misc_pct}%`} value={inr(embRes.withMisc)} strong />
            </div>
            <div className="mt-2"><Stat label={`Price per piece (+${emb.profit_pct}%)`} value={inr(embRes.finalPrice)} strong tone="text-emerald-400" /></div>
            <SaveButtons editing={editing} saving={saving} onSave={save} />
          </div>
        </div>
      )}

      {tab === 'saved' && <SavedList saved={saved} brands={brands} garments={garments} orders={orders} onOpen={open} reload={load} />}
    </div>
  )
}

function SaveButtons({ editing, saving, onSave }) {
  return (
    <div className="mt-4 flex gap-2">
      <button type="button" disabled={saving} onClick={() => onSave(false)}
        className="flex-1 bg-brand-600 hover:bg-brand-700 disabled:opacity-50 text-white rounded-xl py-2.5 font-semibold text-sm">
        {saving ? 'Saving…' : editing ? 'Save changes' : 'Save costing'}
      </button>
      {editing && (
        <button type="button" disabled={saving} onClick={() => onSave(true)}
          className="border border-gray-700 text-gray-300 rounded-xl px-3 py-2.5 text-sm">Save as new</button>
      )}
    </div>
  )
}

function SavedList({ saved, brands, garments, orders, onOpen, reload }) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [type, setType] = useState('')
  const [linking, setLinking] = useState(null)
  const [shown, setShown] = useState(() => new Set())     // costings with their breakdown open
  const toggle = id => setShown(o => { const n = new Set(o); n.has(id) ? n.delete(id) : n.add(id); return n })
  const brandName = r => brands.find(b => b.id === r.brand_id)?.name || r.brand_name || '—'
  const list = saved.filter(r => (!kind || r.kind === kind) && (!type || r.order_type === type)
    && (!q || `${r.name} ${brandName(r)}`.toLowerCase().includes(q.toLowerCase())))

  async function del(r) {
    if (!confirm(`Delete the costing “${r.name}”?`)) return
    try { must(await supabase.from('costings').delete().eq('id', r.id), 'Deleting'); toast('Deleted', 'success'); reload() }
    catch (e) { toast(e.message, 'error') }
  }

  function csv() {
    const head = ['Date', 'Type', 'Name', 'Brand', 'Catalog style', 'Order', 'Bulk/Low', ...GARMENT_LINES.map(([, l]) => l), 'Total cost', 'Sale price', 'Per piece', 'Margin %']
    const rows = list.map(r => [
      new Date(r.created_at).toISOString().slice(0, 10), KIND[r.kind], r.name, brandName(r),
      garments.find(x => x.id === r.garment_id)?.name || '', orders.find(x => x.id === r.product_id)?.name || '', r.order_type || '',
      ...GARMENT_LINES.map(([k]) => r.kind === 'garment' ? (r.breakdown?.[k] ?? '') : ''),
      r.total_cost, r.sale_price, r.per_piece ?? '', r.total_cost > 0 ? r2((r.sale_price - r.total_cost) / r.total_cost * 100) : '',
    ])
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
    const blob = new Blob([[head, ...rows].map(r => r.map(esc).join(',')).join('\n')], { type: 'text/csv' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `costings_${new Date().toISOString().slice(0, 10)}.csv`; a.click()
  }

  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-3">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="🔍 Search name or brand" className={`${numInput} flex-1 min-w-[180px]`} />
        <select value={kind} onChange={e => setKind(e.target.value)} className={`${numInput} w-auto`}>
          <option value="">All types</option>{Object.entries(KIND).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <select value={type} onChange={e => setType(e.target.value)} className={`${numInput} w-auto`}>
          <option value="">Bulk + low</option><option value="bulk">Bulk</option><option value="low">Low</option>
        </select>
        <button onClick={csv} disabled={!list.length} className="border border-gray-700 text-gray-300 rounded-xl px-3 text-sm">↓ CSV</button>
      </div>
      <p className="text-xs text-gray-500 mb-2">Showing {list.length} of {saved.length}</p>
      {list.length === 0 && <div className={`${card} text-center text-sm text-gray-500`}>No costings yet.</div>}
      <div className="space-y-2">
        {list.map(r => {
          const style = garments.find(x => x.id === r.garment_id), order = orders.find(x => x.id === r.product_id)
          const margin = r.total_cost > 0 ? r2((r.sale_price - r.total_cost) / r.total_cost * 100) : null
          return (
            <div key={r.id} className="bg-gray-900 border border-gray-800 rounded-xl p-3">
              <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                <div className="flex-1 min-w-[200px]">
                  <div className="text-sm font-semibold text-gray-100">{r.name}</div>
                  <div className="text-[11px] text-gray-500">
                    {KIND[r.kind]}{r.order_type ? ` · ${r.order_type}` : ''} · {brandName(r)} · {new Date(r.created_at).toLocaleDateString('en-IN')}{r.inputs?.imported ? ' · from old app' : ''}{r.created_by && !r.inputs?.imported ? ` · ${r.created_by}` : ''}
                  </div>
                  <div className="text-[11px] mt-0.5">
                    {style && <Link to={`/garments`} className="text-brand-400 mr-2">👕 {style.name}</Link>}
                    {order && <Link to={`/products/${order.id}`} className="text-brand-400">📦 {order.name}{order.po_number ? ` · ${order.po_number}` : ''}</Link>}
                    {!style && !order && <span className="text-gray-600">Not linked to a style or order</span>}
                  </div>
                </div>
                <div className="text-right text-xs tabular-nums">
                  <div className="text-gray-400">Cost <span className="text-gray-100 font-semibold">{inr(r.total_cost)}</span></div>
                  <div className="text-gray-400">{r.kind === 'screen_print' ? 'Per pc' : 'Sale'} <span className="text-emerald-400 font-semibold">{inr(r.kind === 'screen_print' ? r.per_piece : r.sale_price)}</span>{margin != null && r.kind === 'garment' ? <span className="text-gray-500"> · {margin}%</span> : null}</div>
                </div>
              </div>
              <div className="flex gap-3 mt-2 text-xs">
                <button onClick={() => toggle(r.id)} aria-expanded={shown.has(r.id)} className="text-gray-200 hover:text-white">{shown.has(r.id) ? '▴ Hide breakdown' : '▾ Breakdown'}</button>
                {!r.inputs?.imported && <button onClick={() => onOpen(r)} className="text-brand-400 hover:text-brand-300">Open</button>}
                {r.inputs?.imported && r.kind === 'garment' && <button onClick={() => onOpen(r)} className="text-brand-400 hover:text-brand-300" title="Copy these numbers into the calculator to change them">Copy to edit</button>}
                {r.kind === 'garment' && <button onClick={() => setLinking(r)} className="text-gray-400 hover:text-gray-200">🔗 Link</button>}
                <button onClick={() => del(r)} className="text-red-400 hover:text-red-300 ml-auto">Delete</button>
              </div>
              {shown.has(r.id) && <Breakdown r={r} />}
              {linking?.id === r.id && <LinkEditor row={r} brands={brands} garments={garments} orders={orders} onDone={() => { setLinking(null); reload() }} />}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// Everything a saved costing is made of, with how each line was worked out when the inputs were kept.
const SP_ROWS = [
  ['operatorPerDay', 'Operator per day'], ['totalElectricity', 'Electricity (total)'], ['electricityPerDesign', 'Electricity per design'],
  ['makingPerDesign', 'Making per design (ink + power)'], ['totalPrints', 'Total prints', 'n'], ['jobWork', 'Job work'], ['perDay', 'Per day (with misc + operator)'],
  ['totalProject', 'Total project (with screens)'], ['priceWithScreen', 'Price with screen'], ['priceWithoutScreen', 'Price without screen'], ['perPiece', 'Per piece'],
]
const EMB_ROWS = [
  ['time', 'Time per design (min)', 'n'], ['threadLength', 'Thread length (m)', 'n'], ['costPerMeter', 'Thread cost per metre'], ['threadCost', 'Thread cost'],
  ['electricityPerMinute', 'Electricity per minute'], ['operatorPerMinute', 'Operator per minute'], ['operatorPerDesign', 'Operator per design'],
  ['beforeMisc', 'Cost before misc'], ['withMisc', 'Cost with misc'], ['finalPrice', 'Final price'],
]
function Breakdown({ r }) {
  const b = r.breakdown || {}, i = r.inputs || {}
  const num = v => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
  if (r.kind !== 'garment') {
    const rows = (r.kind === 'screen_print' ? SP_ROWS : EMB_ROWS).filter(([k]) => b[k] != null)
    return (
      <div className="mt-3 border-t border-gray-800 pt-3 text-xs">
        <table className="w-full tabular-nums">
          <tbody>{rows.map(([k, l, t]) => (
            <tr key={k} className="border-b border-gray-800/60"><td className="py-1 text-gray-400">{l}</td><td className="py-1 text-right text-gray-100">{t === 'n' ? num(b[k]) : inr(b[k])}</td></tr>
          ))}</tbody>
        </table>
        {!rows.length && <p className="text-gray-500">No breakdown was saved for this one.</p>}
      </div>
    )
  }
  const cost = Number(r.total_cost) || 0, sale = Number(r.sale_price) || 0
  const lines = GARMENT_LINES.map(([k, l]) => [k, l, Number(b[k]) || 0])
  const used = lines.filter(([, , v]) => v > 0), zero = lines.length - used.length
  const how = {
    fabric: i.fabric_rate !== undefined && i.fabric_used !== undefined && !i.imported ? `${inr(i.fabric_rate)} × ${num(i.fabric_used)} m` : '',
    stitching: i.tailor_salary && i.pieces_per_day && !i.imported ? `${inr(i.tailor_salary)} ÷ ${num(i.working_days || 25)} days ÷ ${num(i.pieces_per_day)} pcs/day` : '',
  }
  const margin = cost > 0 ? r2((sale - cost) / cost * 100) : null
  return (
    <div className="mt-3 border-t border-gray-800 pt-3 text-xs">
      <table className="w-full tabular-nums">
        <thead><tr className="text-[10px] uppercase tracking-wide text-gray-500"><th className="text-left font-normal pb-1">Line</th><th className="text-right font-normal pb-1">Per piece</th><th className="text-right font-normal pb-1 w-28">Share of cost</th></tr></thead>
        <tbody>
          {used.map(([k, l, v]) => {
            const pct = cost > 0 ? (v / cost) * 100 : 0
            return (
              <tr key={k} className="border-b border-gray-800/60">
                <td className="py-1 text-gray-300">{l}{how[k] && <span className="text-gray-500"> · {how[k]}</span>}</td>
                <td className="py-1 text-right text-gray-100">{inr(v)}</td>
                <td className="py-1 pl-3">
                  <div className="flex items-center gap-2 justify-end">
                    <div className="h-1.5 w-16 bg-gray-800 rounded-full overflow-hidden"><div className="h-full bg-brand-500" style={{ width: `${Math.min(100, pct)}%` }} /></div>
                    <span className="text-gray-400 w-9 text-right">{Math.round(pct)}%</span>
                  </div>
                </td>
              </tr>
            )
          })}
          <tr><td className="pt-2 font-semibold text-gray-200">Total cost</td><td className="pt-2 text-right font-semibold text-gray-100">{inr(cost)}</td><td /></tr>
          <tr><td className="py-0.5 text-gray-400">Margin{r.order_type ? ` (${r.order_type})` : ''}</td><td className="py-0.5 text-right text-gray-300">{margin != null ? `${margin}% · ${inr(sale - cost)}` : '—'}</td><td /></tr>
          <tr><td className="py-0.5 font-semibold text-gray-200">Sale price</td><td className="py-0.5 text-right font-semibold text-emerald-400">{inr(sale)}</td><td /></tr>
        </tbody>
      </table>
      {zero > 0 && <p className="text-gray-600 mt-1">{zero} line{zero === 1 ? '' : 's'} at ₹0 not shown.</p>}
      {i.imported && <p className="text-gray-500 mt-1">From the old Costing app: it kept each line's amount but not how it was worked out.</p>}
      {r.notes && <p className="text-gray-400 mt-1">📝 {r.notes}</p>}
    </div>
  )
}

// Link an existing costing (e.g. one from the old app) to a brand, catalog style and/or order.
function LinkEditor({ row, brands, garments, orders, onDone }) {
  const [v, setV] = useState({ brand_id: row.brand_id || '', garment_id: row.garment_id || '', product_id: row.product_id || '' })
  const [busy, setBusy] = useState(false)
  async function save() {
    setBusy(true)
    try {
      must(await supabase.from('costings').update({ brand_id: v.brand_id || null, garment_id: v.garment_id || null, product_id: v.product_id || null, updated_at: new Date().toISOString() }).eq('id', row.id), 'Linking')
      toast('Linked', 'success'); onDone()
    } catch (e) { toast(e.message, 'error') }
    setBusy(false)
  }
  const sel = 'w-full bg-gray-950 border border-gray-700 text-gray-100 rounded-lg px-2 py-1.5 text-xs'
  return (
    <div className="mt-2 grid sm:grid-cols-4 gap-2 bg-gray-950/50 border border-gray-800 rounded-lg p-2">
      <select value={v.brand_id} onChange={e => setV({ brand_id: e.target.value, garment_id: '', product_id: '' })} className={sel}>
        <option value="">Brand…</option>{brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
      <select value={v.garment_id} onChange={e => setV({ ...v, garment_id: e.target.value })} className={sel}>
        <option value="">Catalog style…</option>{garments.filter(x => !v.brand_id || x.brand_id === v.brand_id).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
      </select>
      <select value={v.product_id} onChange={e => setV({ ...v, product_id: e.target.value })} className={sel}>
        <option value="">Order…</option>{orders.filter(x => !v.brand_id || x.brand_id === v.brand_id).map(x => <option key={x.id} value={x.id}>{x.name}{x.po_number ? ` · ${x.po_number}` : ''}</option>)}
      </select>
      <button onClick={save} disabled={busy} className="bg-brand-600 text-white rounded-lg text-xs font-semibold py-1.5">{busy ? 'Saving…' : 'Save link'}</button>
    </div>
  )
}
