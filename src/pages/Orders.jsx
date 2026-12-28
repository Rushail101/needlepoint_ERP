import { useEffect, useState } from 'react'
import BrandRequests from '../components/BrandRequests.jsx'
import { Link, useSearchParams } from 'react-router-dom'
import { supabase, uploadPhoto } from '../supabaseClient.js'
import Modal, { FormActions, inputClass, labelClass } from '../components/Modal.jsx'
import OrderEditModal from '../components/OrderEditModal.jsx'
import { STAGES, stageInfo } from '../stages.js'
import { useAuth } from '../components/PinGate.jsx'
import { can } from '../permissions.js'
import { exportBatchOrderPDF } from '../pdfExport.js'
import { orderKeyOf, loadOrderBilling, loadOrderDocuments, billingBadge } from '../billing.js'
import OrderDocs from '../components/OrderDocs.jsx'
import { deleteOrder, canDeleteOrders, deleteOrdersKeepDocs } from '../orderDelete.js'
import { toast } from '../components/Toast.jsx'
import { canMakeProforma } from '../proforma.js'
import { deliveryStatus, isDone, todayISO, addDays } from '../production.js'

const STATUS_LABEL = {
  in_production: { text: 'In Production', color: 'bg-blue-900/50 text-blue-300' },
  sampling: { text: 'Sampling', color: 'bg-yellow-900/50 text-yellow-300' },
  completed: { text: 'Completed', color: 'bg-green-900/50 text-green-300' },
  on_hold: { text: 'On Hold', color: 'bg-gray-800 text-gray-400' },
}

function generateConciseBatchSummary(batch, showFinancials = false) {
  const brand = batch.brands?.name || 'Independent'
  let subtotal = 0
  let totalPieces = 0
  let totalShippedCount = 0

  const lines = batch.items.map((it, idx) => {
    const qty = (it.product_sizes || []).reduce((acc, s) => acc + (Number(s.quantity) || 0), 0)
    const shippedQty = (it.shipments || []).reduce((acc, s) => acc + (Number(s.quantity) || 0), 0)
    totalPieces += qty
    totalShippedCount += shippedQty

    const rate = Number(it.price_per_piece || 0)
    const lineTotal = it.total_amount != null ? Number(it.total_amount) : (rate * qty)
    subtotal += (rate * qty)

    const rateText = (showFinancials && rate > 0) ? ` @ ₹${rate.toLocaleString('en-IN')}/pc` : ''
    const totalText = (showFinancials && lineTotal > 0) ? ` = ₹${lineTotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })}` : ''

    let dispatchLine = ''
    if (shippedQty > 0) {
      const sizeBreakdown = (it.shipments || []).reduce((acc, s) => {
        const key = s.size_label || 'Mixed'
        acc[key] = (acc[key] || 0) + Number(s.quantity)
        return acc
      }, {})
      const sizeStr = Object.entries(sizeBreakdown).map(([sz, count]) => `${sz}: ${count}`).join(', ')
      dispatchLine = `\n   ↳ Dispatched: ${shippedQty} pcs (${sizeStr}) | Pending: ${Math.max(0, qty - shippedQty)} pcs`
    }

    return `${idx + 1}. *${it.name}* — ${qty} pcs${rateText}${totalText}${dispatchLine}`
  }).join('\n')

  const sampleItem = batch.items[0]
  const gstRate = sampleItem?.gst_rate != null ? Number(sampleItem.gst_rate) : 5
  const gstAmount = subtotal > 0 ? (subtotal * gstRate) / 100 : 0
  const grandTotal = subtotal > 0 ? Math.round(subtotal + gstAmount) : 0

  let totalsBlock = `*Total Volume:* ${totalPieces} pcs`
  if (totalShippedCount > 0) {
    totalsBlock += ` (${totalShippedCount} pcs dispatched, ${Math.max(0, totalPieces - totalShippedCount)} pcs pending)`
  }

  if (showFinancials && subtotal > 0) {
    totalsBlock += `\n*Subtotal:* ₹${subtotal.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
*GST (${gstRate}%):* ₹${gstAmount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
*Grand Total:* ₹${grandTotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
  }

  return `*NEEDLE POINT — ORDER RUN SUMMARY*
*PO:* ${batch.po_number}
*Brand:* ${brand}

*Garments:*
${lines}

------------------------------
${totalsBlock}`
}

export default function Orders() {
  const { user } = useAuth()
  const isClient = user?.role === 'client'
  const canCreate = can(user, 'create_orders')
  const showFinancials = can(user, 'view_financials')

  const [rawProducts, setRawProducts] = useState([])
  const [brands, setBrands] = useState([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(null)
  const [selectedBatch, setSelectedBatch] = useState(null)
  const [filterBrand, setFilterBrand] = useState('')
  const [search, setSearch] = useState('')
  const [copied, setCopied] = useState(false)
  const [billing, setBilling] = useState({})
  // Views opened from the dashboard: ?view=late|risk|week|nodate, ?stage=<key>
  const [searchParams] = useSearchParams()
  const [view, setView] = useState(searchParams.get('view') || '')
  const [stageFilter, setStageFilter] = useState(searchParams.get('stage') || '')
  const [docs, setDocs] = useState([])
  const [picked, setPicked] = useState(null)   // null = not selecting, else a Set of card ids
  const [removing, setRemoving] = useState(false)

  const load = async () => {
    setLoading(true)
    let prodQuery = supabase
      .from('products')
      .select('*, brands(name), product_sizes(size_label, quantity), shipments(size_label, quantity, dispatched_at)')
      .order('created_at', { ascending: false })

    if (isClient && user?.brandId) {
      prodQuery = prodQuery.eq('brand_id', user.brandId)
    }

    const { data: prods } = await prodQuery
    const { data: brs } = await supabase.from('brands').select('*').order('name')
    setRawProducts(prods || [])
    setBrands(brs || [])
    // Billing status from the accounts app — admins only, and only when the
    // two apps share a database (otherwise this quietly returns nothing).
    if (showFinancials) setBilling(await loadOrderBilling())
    setLoading(false)
  }

  useEffect(() => { load() }, [user?.brandId])

  const groupedOrders = (() => {
    const groups = []
    const poMap = new Map()

    for (const p of rawProducts) {
      if (p.po_number && p.po_number.trim() !== '') {
        const key = `${p.brand_id || 'nobrand'}_${p.po_number.trim().toUpperCase()}`
        if (!poMap.has(key)) {
          const batch = {
            isBatch: true,
            id: key,
            po_number: p.po_number.trim().toUpperCase(),
            brand_id: p.brand_id,
            brands: p.brands,
            created_at: p.created_at,
            items: [],
          }
          poMap.set(key, batch)
          groups.push(batch)
        }
        poMap.get(key).items.push(p)
      } else {
        groups.push({ isBatch: false, ...p })
      }
    }

    return groups.map(g => {
      if (g.isBatch && g.items.length === 1) {
        return { isBatch: false, ...g.items[0] }
      }
      return g
    })
  })()

  const itemsOf = g => (g.isBatch ? g.items : [g])
  const dueOf = g => itemsOf(g).filter(i => !isDone(i) && i.due_date).map(i => i.due_date).sort()[0] || null
  const statusOf = g => { const open = itemsOf(g).filter(i => !isDone(i)); const first = [...open].sort((a, b) => (a.due_date || '9').localeCompare(b.due_date || '9'))[0]; return first ? deliveryStatus(first) : null }
  const matchesView = g => {
    const open = itemsOf(g).filter(i => !isDone(i) && i.status !== 'on_hold')
    if (stageFilter && !open.some(i => (i.stage || 'cutting') === stageFilter)) return false
    if (!view) return true
    if (!open.length) return false
    const ds = statusOf(g)
    if (view === 'late') return ds?.key === 'late'
    if (view === 'risk') return ds?.key === 'risk'
    if (view === 'week') { const d = dueOf(g); return !!d && d >= todayISO() && d <= addDays(todayISO(), 7) }
    if (view === 'nodate') return open.some(i => !i.due_date)
    if (view === 'open') return true
    return true
  }

  const filtered = groupedOrders
    .filter(matchesView)
    .filter(g => (!isClient && filterBrand ? g.brand_id === filterBrand : true))
    .filter(g => {
      if (!search.trim()) return true
      const q = search.trim().toLowerCase()
      if (g.isBatch) {
        return (
          g.po_number?.toLowerCase().includes(q) ||
          g.brands?.name?.toLowerCase().includes(q) ||
          g.items.some(it => it.name?.toLowerCase().includes(q) || it.style_code?.toLowerCase().includes(q))
        )
      }
      return (
        g.name?.toLowerCase().includes(q) ||
        g.style_code?.toLowerCase().includes(q) ||
        g.brands?.name?.toLowerCase().includes(q) ||
        g.po_number?.toLowerCase().includes(q)
      )
    })
    .sort((a, b) => {
      const isFinished = (item) => {
        if (item.isBatch) {
          return item.items.every(it => it.status === 'completed' || it.stage === 'packed' || it.status === 'on_hold')
        }
        return item.status === 'completed' || item.stage === 'packed' || item.status === 'on_hold'
      }

      const aDone = isFinished(a) ? 1 : 0
      const bDone = isFinished(b) ? 1 : 0
      if (aDone !== bDone) return aDone - bDone

      // Open orders: soonest delivery first, then newest
      const da = dueOf(a), db = dueOf(b)
      if (da && db && da !== db) return da.localeCompare(db)
      if (da && !db) return -1
      if (!da && db) return 1
      return new Date(b.created_at) - new Date(a.created_at)
    })

  const togglePick = id => setPicked(prev => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next })
  // In select mode a tap on a card ticks it instead of opening it.
  const pickProps = id => picked ? { onClickCapture: e => { e.preventDefault(); e.stopPropagation(); togglePick(id) } } : {}
  const tick = id => picked && (
    <span className={`absolute top-1.5 left-1.5 z-20 w-6 h-6 rounded-full border-2 flex items-center justify-center text-xs font-bold ${picked.has(id) ? 'bg-brand-600 border-brand-600 text-white' : 'bg-black/60 border-gray-400'}`}>
      {picked.has(id) ? '✓' : ''}
    </span>
  )

  const deletePicked = async () => {
    const products = groupedOrders.filter(g => picked.has(g.id)).flatMap(itemsOf)
    if (!products.length) return
    setRemoving(true)
    try {
      const res = await deleteOrdersKeepDocs(products)
      if (res) {
        toast(res.kept?.length ? `Deleted. Kept in Accounts: ${res.kept.join(', ')}` : 'Deleted', 'success', 8000)
        setPicked(null)
        load()
      }
    } catch (e) { toast(e.message, 'error', 9000) }
    setRemoving(false)
  }

  const handleCopySummary = async () => {
    if (!selectedBatch) return
    const text = generateConciseBatchSummary(selectedBatch, showFinancials)
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-4 gap-2">
        <div>
          <h2 className="text-xl font-bold text-gray-100">Orders</h2>
          {isClient && <p className="text-xs text-brand-400 font-medium">Viewing production runs for {user.name}</p>}
        </div>
        <div className="flex gap-2">
          {canDeleteOrders(user) && (
            <button type="button" onClick={() => setPicked(picked ? null : new Set())}
              className="bg-gray-800 border border-gray-700 text-gray-200 rounded-xl px-4 py-2 font-semibold text-sm">
              {picked ? 'Cancel' : 'Select'}
            </button>
          )}
          {canCreate && !picked && (
            <Link
              to="/orders/new"
              className="bg-brand-600 hover:bg-brand-700 text-white rounded-xl px-4 py-2 font-semibold text-sm"
            >
              + Add Order
            </Link>
          )}
        </div>
      </div>

      {!isClient && canCreate && <BrandRequests onChange={load} />}

      <input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search by garment, style code, or PO number..."
        className="w-full bg-gray-800 border border-gray-700 text-gray-100 placeholder-gray-500 rounded-lg px-3 py-2 mb-3 text-sm focus:outline-none focus:ring-2 focus:ring-brand-600"
      />

      <div className="flex gap-1.5 overflow-x-auto pb-2 mb-1">
        {[['', 'All'], ['open', 'In production'], ['late', '🔴 Late'], ['risk', '🟠 At risk'], ['week', 'Due this week'], ...(!isClient ? [['nodate', 'No delivery date']] : [])].map(([k, l]) => (
          <button key={k || 'all'} onClick={() => setView(k)} className={`px-3 py-1 rounded-full text-xs whitespace-nowrap font-semibold ${view === k ? 'bg-gray-100 text-gray-900' : 'bg-gray-900 border border-gray-700 text-gray-400'}`}>{l}</button>
        ))}
        {stageFilter && <button onClick={() => setStageFilter('')} className="px-3 py-1 rounded-full text-xs whitespace-nowrap font-semibold bg-brand-600 text-white">Stage: {stageInfo(stageFilter).label} ✕</button>}
      </div>

      {!isClient && brands.length > 0 && (
        <div className="flex gap-2 overflow-x-auto pb-3 mb-2">
          <button
            onClick={() => setFilterBrand('')}
            className={`px-3 py-1.5 rounded-full text-sm whitespace-nowrap ${filterBrand === '' ? 'bg-brand-600 text-white' : 'bg-gray-800 border border-gray-700 text-gray-300'}`}
          >
            All Brands
          </button>
          {brands.map(b => (
            <button
              key={b.id}
              onClick={() => setFilterBrand(b.id)}
              className={`px-3 py-1.5 rounded-full text-sm whitespace-nowrap ${filterBrand === b.id ? 'bg-brand-600 text-white' : 'bg-gray-800 border border-gray-700 text-gray-300'}`}
            >
              {b.name}
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <p className="text-gray-500 text-center py-10">Loading orders...</p>
      ) : filtered.length === 0 ? (
        <div className="text-center py-10">
          <p className="text-gray-400">No orders {view || stageFilter ? 'match this view' : 'yet'}.</p>
          {(view || stageFilter) && <button onClick={() => { setView(''); setStageFilter('') }} className="text-brand-400 text-sm mt-2">Show all orders</button>}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {filtered.map((item) => {
            if (item.isBatch) {
              const batchQty = item.items.reduce((acc, p) => {
                return acc + (p.product_sizes || []).reduce((qAcc, s) => qAcc + (Number(s.quantity) || 0), 0)
              }, 0)

              const batchShipped = item.items.reduce((acc, p) => {
                return acc + (p.shipments || []).reduce((sAcc, s) => sAcc + (Number(s.quantity) || 0), 0)
              }, 0)

              const batchGrandTotal = item.items.reduce((acc, p) => {
                if (p.total_amount != null) return acc + Number(p.total_amount)
                const pQty = (p.product_sizes || []).reduce((qAcc, s) => qAcc + (Number(s.quantity) || 0), 0)
                const pSub = p.price_per_piece ? Number(p.price_per_piece) * pQty : 0
                return acc + (pSub > 0 ? Math.round(pSub + (pSub * (p.gst_rate ?? 5)) / 100) : 0)
              }, 0)

              const previews = item.items.slice(0, 4)
              const badge = showFinancials ? billingBadge(billing[orderKeyOf(item.items[0])], batchGrandTotal) : null
              const ds = statusOf(item)

              return (
                <div
                  key={item.id}
                  {...pickProps(item.id)}
                  onClick={() => { setSelectedBatch(item); setDocs([]); if (showFinancials) loadOrderDocuments(orderKeyOf(item.items[0])).then(setDocs) }}
                  className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden hover:border-brand-500/60 transition cursor-pointer flex flex-col group relative"
                >
                  {tick(item.id)}
                  <div className="aspect-square bg-gray-950 p-1.5 grid grid-cols-2 gap-1 overflow-hidden relative">
                    {previews.map((p, pIdx) => (
                      <div key={p.id || pIdx} className="w-full h-full bg-gray-800 rounded overflow-hidden flex items-center justify-center">
                        {p.cover_photo_url ? (
                          <img src={p.cover_photo_url} alt={p.name} className="w-full h-full object-cover group-hover:scale-105 transition" />
                        ) : (
                          <span className="text-sm text-gray-600">👕</span>
                        )}
                      </div>
                    ))}
                    {item.items.length > 4 && (
                      <span className="absolute bottom-2 right-2 bg-black/80 text-white font-mono text-[10px] px-1.5 py-0.5 rounded backdrop-blur">
                        +{item.items.length - 4} more
                      </span>
                    )}
                  </div>

                  <div className="p-2.5 flex-1 flex flex-col justify-between">
                    <div>
                      <div className="flex items-center justify-between gap-1 mb-0.5">
                        <span className="text-xs font-mono font-bold text-brand-400 truncate">{item.po_number}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-brand-950 border border-brand-800/60 text-brand-300 font-semibold">
                          {item.items.length} Products
                        </span>
                      </div>
                      <p className="text-xs text-gray-400 truncate">{item.brands?.name || 'Independent'}</p>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {ds && <span className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold ${ds.cls}`}>{ds.text}</span>}
                        {badge && <span className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold ${badge.cls}`}>{badge.text}</span>}
                      </div>
                    </div>

                    <div className="mt-2 pt-1.5 border-t border-gray-800 flex items-center justify-between text-xs">
                      <div>
                        <span className="text-gray-400">{batchQty} pcs</span>
                        {batchShipped > 0 && (
                          <span className="ml-1 text-[10px] px-1 py-0.2 rounded bg-emerald-950/80 border border-emerald-800/60 text-emerald-400 font-medium">
                            🚚 {batchShipped}
                          </span>
                        )}
                      </div>
                      {showFinancials && batchGrandTotal > 0 && (
                        <span className="font-bold text-gray-100">
                          ₹{batchGrandTotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )
            }

            const p = item
            const totalQty = (p.product_sizes || []).reduce((acc, s) => acc + (Number(s.quantity) || 0), 0)
            const totalShipped = (p.shipments || []).reduce((sum, s) => sum + (Number(s.quantity) || 0), 0)
            const subtotal = p.price_per_piece && totalQty > 0 ? Number(p.price_per_piece) * totalQty : 0
            const gstRate = p.gst_rate ?? 5
            const calculatedTotal = subtotal > 0 ? Math.round(subtotal + (subtotal * gstRate) / 100) : 0
            const grandTotal = p.total_amount != null ? Number(p.total_amount) : calculatedTotal
            const pBadge = showFinancials ? billingBadge(billing[orderKeyOf(p)], grandTotal) : null
            const pDs = deliveryStatus(p)

            return (
              <div key={p.id} {...pickProps(p.id)} className="bg-gray-900 border border-gray-800 rounded-xl overflow-hidden hover:border-gray-700 transition relative cursor-pointer">
                {tick(p.id)}
                {!picked && !isClient && can(user, 'edit_garments') && (
                  <button
                    onClick={(e) => { e.preventDefault(); setEditing(p) }}
                    className="absolute top-1.5 right-1.5 z-10 bg-black/60 hover:bg-black/80 text-white rounded-full w-7 h-7 flex items-center justify-center text-sm"
                    aria-label="Edit order"
                  >
                    ✎
                  </button>
                )}
                <Link to={`/products/${p.id}`}>
                  <div className="aspect-square bg-gray-800">
                    {p.cover_photo_url ? (
                      <img src={p.cover_photo_url} alt={p.name} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-4xl text-gray-600">👕</div>
                    )}
                  </div>
                  <div className="p-2.5">
                    <p className="font-semibold text-sm truncate text-gray-100">{p.name}</p>
                    <p className="text-xs text-gray-400 truncate">{p.brands?.name || 'No brand'}</p>
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {p.status && (
                        <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_LABEL[p.status]?.color || 'bg-gray-800 text-gray-400'}`}>
                          {STATUS_LABEL[p.status]?.text || p.status}
                        </span>
                      )}
                      <span className={`text-[11px] px-2 py-0.5 rounded-full ${stageInfo(p.stage).color}`}>
                        {stageInfo(p.stage).label}
                      </span>
                      {pDs && <span className={`text-[11px] px-2 py-0.5 rounded-full border ${pDs.cls}`}>{pDs.text}</span>}
                      {pBadge && <span className={`text-[11px] px-2 py-0.5 rounded-full border ${pBadge.cls}`}>{pBadge.text}</span>}
                    </div>

                    <div className="mt-2 pt-1.5 border-t border-gray-800 flex items-center justify-between text-xs">
                      <div>
                        <span className="text-gray-400">{totalQty} pcs</span>
                        {totalShipped > 0 && (
                          <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/80 border border-emerald-800/60 text-emerald-400 font-medium">
                            🚚 {totalShipped}
                          </span>
                        )}
                      </div>
                      {showFinancials && grandTotal > 0 && (
                        <span className="font-semibold text-brand-400">
                          ₹{grandTotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                        </span>
                      )}
                    </div>
                  </div>
                </Link>
              </div>
            )
          })}
        </div>
      )}

      {picked && (
        <>
          <div className="h-24" />
          <div className="fixed inset-x-3 bottom-20 sm:bottom-4 z-50 max-w-xl mx-auto bg-gray-900 border border-gray-700 rounded-2xl p-3 shadow-2xl flex items-center gap-2">
            <span className="text-sm text-gray-100 font-semibold flex-1">{picked.size} selected</span>
            <button type="button" onClick={() => setPicked(new Set(filtered.map(g => g.id)))} className="text-xs text-gray-300 px-2 py-2">
              Select all {filtered.length}
            </button>
            <button type="button" onClick={deletePicked} disabled={!picked.size || removing}
              className="bg-red-600 hover:bg-red-500 text-white rounded-xl px-3 py-2 text-xs font-bold disabled:opacity-40">
              {removing ? 'Deleting…' : 'Delete, keep invoices'}
            </button>
          </div>
        </>
      )}

      {/* BATCH DETAIL MODAL */}
      {selectedBatch && (
        <Modal onClose={() => setSelectedBatch(null)}>
          <div className="mb-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold text-gray-100">Order Run: {selectedBatch.po_number}</h3>
              <span className="text-xs bg-brand-950 text-brand-300 border border-brand-800 px-2.5 py-1 rounded-full font-semibold">
                {selectedBatch.items.length} Products
              </span>
            </div>
            <p className="text-xs text-gray-400 mt-0.5">{selectedBatch.brands?.name || 'Independent'}</p>
          </div>

          <div className="grid grid-cols-2 gap-2 mb-4">
            <button
              type="button"
              onClick={handleCopySummary}
              className="bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700 rounded-xl py-2.5 px-3 text-xs font-semibold flex items-center justify-center gap-2 transition"
            >
              <span>{copied ? '✓' : '📋'}</span>
              <span>{copied ? 'Summary Copied!' : 'Copy Summary'}</span>
            </button>

            <button
              type="button"
              onClick={() => exportBatchOrderPDF({ batch: selectedBatch, brandName: selectedBatch.brands?.name })}
              className="bg-brand-600 hover:bg-brand-700 text-white rounded-xl py-2.5 px-3 text-xs font-semibold flex items-center justify-center gap-2 transition"
            >
              <span>📄</span>
              <span>Print PDF</span>
            </button>
          </div>

          {showFinancials && (
            <OrderDocs orderKey={orderKeyOf(selectedBatch.items[0])} docs={docs} canMake={canMakeProforma(user)}
              onChanged={() => loadOrderDocuments(orderKeyOf(selectedBatch.items[0])).then(setDocs)} />
          )}

          <p className="text-xs text-gray-500 mb-2 font-medium">Garments in this order:</p>

          <div className="space-y-2 max-h-[50vh] overflow-y-auto pr-1">
            {selectedBatch.items.map((prod) => {
              const qty = (prod.product_sizes || []).reduce((acc, s) => acc + (Number(s.quantity) || 0), 0)
              const prodShipped = (prod.shipments || []).reduce((acc, s) => acc + (Number(s.quantity) || 0), 0)

              const shippedSizes = (prod.shipments || []).reduce((acc, s) => {
                const key = s.size_label || 'Mixed'
                acc[key] = (acc[key] || 0) + Number(s.quantity)
                return acc
              }, {})

              const shippedBreakdown = Object.entries(shippedSizes)
                .map(([sz, count]) => `${sz}: ${count}`)
                .join(', ')

              return (
                <Link
                  key={prod.id}
                  to={`/products/${prod.id}`}
                  className="flex items-center gap-3 p-2.5 rounded-xl bg-gray-950 border border-gray-800 hover:border-gray-700 transition"
                >
                  <div className="w-14 h-14 rounded-lg bg-gray-800 overflow-hidden flex-shrink-0 flex items-center justify-center">
                    {prod.cover_photo_url ? (
                      <img src={prod.cover_photo_url} alt={prod.name} className="w-full h-full object-cover" />
                    ) : (
                      <span className="text-xl text-gray-600">👕</span>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-gray-100 truncate">{prod.name}</p>
                    <p className="text-xs text-gray-400">
                      {prod.style_code ? `Style: ${prod.style_code} · ` : ''}{qty} pcs
                    </p>
                    
                    {prodShipped > 0 ? (
                      <div className="mt-1 flex items-center gap-1.5">
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/80 border border-emerald-800/60 text-emerald-400 font-medium">
                          🚚 {prodShipped}/{qty} shipped{shippedBreakdown ? ` (${shippedBreakdown})` : ''}
                        </span>
                      </div>
                    ) : (
                      showFinancials && prod.price_per_piece != null && (
                        <p className="text-[11px] text-gray-500 mt-0.5">
                          ₹{Number(prod.price_per_piece).toLocaleString('en-IN')}/pc
                        </p>
                      )
                    )}
                  </div>
                </Link>
              )
            })}
          </div>

          {showFinancials && (() => {
            const subtotal = selectedBatch.items.reduce((acc, p) => {
              const qty = (p.product_sizes || []).reduce((s2, sz) => s2 + (Number(sz.quantity) || 0), 0)
              return acc + (p.price_per_piece ? Number(p.price_per_piece) * qty : 0)
            }, 0)
            const gstRate = selectedBatch.items[0]?.gst_rate ?? 5
            const grandTotal = selectedBatch.items.reduce((acc, p) => {
              if (p.total_amount != null) return acc + Number(p.total_amount)
              const qty = (p.product_sizes || []).reduce((s2, sz) => s2 + (Number(sz.quantity) || 0), 0)
              const sub = p.price_per_piece ? Number(p.price_per_piece) * qty : 0
              return acc + (sub > 0 ? Math.round(sub + (sub * (p.gst_rate ?? 5)) / 100) : 0)
            }, 0)

            if (subtotal <= 0) return null
            return (
              <div className="mt-4 pt-3 border-t border-gray-800 text-xs space-y-1">
                <div className="flex justify-between text-gray-400">
                  <span>Subtotal</span>
                  <span>₹{subtotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</span>
                </div>
                <div className="flex justify-between text-gray-400">
                  <span>GST ({gstRate}%)</span>
                  <span>₹{Math.round(grandTotal - subtotal).toLocaleString('en-IN')}</span>
                </div>
                <div className="flex justify-between text-gray-100 font-bold text-sm pt-1">
                  <span>Grand Total</span>
                  <span>₹{grandTotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</span>
                </div>
              </div>
            )
          })()}
          {canDeleteOrders(user) && (
            <div className="mt-5 pt-3 border-t border-gray-800 flex justify-end">
              <button onClick={async () => {
                try {
                  const res = await deleteOrder(selectedBatch.items, { brandName: selectedBatch.brands?.name || '' })
                  if (!res) return
                  toast(res.cancelled?.length ? `Order deleted. Proforma ${res.cancelled.join(', ')} marked cancelled in Accounts` : 'Order deleted', 'success', 6000)
                  setSelectedBatch(null); load()
                } catch (e) { toast(e.message, 'error', 9000) }
              }} className="text-xs font-semibold text-red-400 hover:text-red-300 py-2 px-3 rounded-lg hover:bg-red-950/40 transition">
                🗑 Delete this order
              </button>
            </div>
          )}
        </Modal>
      )}

      {editing && (
        <OrderEditModal
          product={editing}
          brands={brands}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load() }}
          onDeleted={() => { setEditing(null); load() }}
        />
      )}
    </div>
  )
}
