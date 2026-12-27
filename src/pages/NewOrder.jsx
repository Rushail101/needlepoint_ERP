import { toast } from '../components/Toast'
import { useState, useEffect } from 'react'
import { useNavigate, Link, useSearchParams } from 'react-router-dom'
import { supabase, uploadPhoto, getSettings } from '../supabaseClient.js'
import { todayISO, addDays } from '../production.js'
import { inputClass, labelClass } from '../components/Modal.jsx'
import { useAuth } from '../components/PinGate.jsx'
import { sendTelegramMessage } from '../telegram.js'
import { buildBatchSummaryText } from '../orderSummary.js'
import { orderKeyOf, stateFromGSTIN, isGSTINValid } from '../billing.js'
import { canMakeProforma, createOrderProforma, printOrderDocument, loadLinkedBrandIds, nextProformaNumber } from '../proforma.js'
import { can } from '../permissions.js'
import { ratioOf, hasRatio, splitTotal, usualLeadDays, priceCheck, sortSizeLabels } from '../intake.js'
import OrderStart from './OrderStart.jsx'

const DEFAULT_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL']
// Sizes to save for a garment. "Sizes not decided yet" saves one MIXED line.
const sizesOf = (it) => it.noSizes
  ? (parseInt(it.totalQty, 10) > 0 ? [{ size_label: 'MIXED', quantity: String(parseInt(it.totalQty, 10)) }] : [])
  : it.sizes.filter((s) => parseInt(s.quantity, 10) > 0)
// Defaults; the real values come from Settings (ops_settings) when available.
let SAMPLE_FEE_BASE = 5000
let SAMPLE_GST_RATE = 18

export default function NewOrder() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const isClient = user?.role === 'client'
  // ?repeat=<order> / ?convert=<sample> prefill the form; ?mode=style|brand come from the start screen.
  // With none of these, staff first see "What's coming in?" (OrderStart).
  const [params] = useSearchParams()
  const repeatId = params.get('repeat'), convertId = params.get('convert'), mode = params.get('mode')
  const showStart = !isClient && !repeatId && !convertId && !mode
  const [copiedFrom, setCopiedFrom] = useState(null)       // the order / sample this one was copied from
  const [brandHist, setBrandHist] = useState({ ratio: null, lead: null })   // the brand's usual sizes and lead time
  const [dueTouched, setDueTouched] = useState(false)
  const [costs, setCosts] = useState({})                   // garment_id → latest costing (admin only)
  const [sampleFee, setSampleFee] = useState({ amount: 0, adjust: true })   // converting a sample: its fee, adjusted on the proforma

  const [brands, setBrands] = useState([])
  const [savedGarments, setSavedGarments] = useState([])
  const [brandId, setBrandId] = useState(isClient ? user.brandId : (mode === 'brand' ? '__new__' : ''))
  // "+ New brand": typed in right here and saved together with the order.
  const NEW_BRAND = '__new__'
  const isNewBrand = !isClient && brandId === NEW_BRAND
  const [newBrand, setNewBrand] = useState({ name: '', contact: '', phone: '', gstin: '', logoFile: null, logoPreview: '', more: false })
  const setNB = (k, v) => setNewBrand(b => ({ ...b, [k]: v }))
  const [poNumber, setPoNumber] = useState('')
  const [status, setStatus] = useState('in_production')
  const [submitting, setSubmitting] = useState(false)
  // Proforma straight from the order (admin / floor manager, once the brand is
  // linked to a client in Accounts). null = accounts link not set up.
  const mayProforma = canMakeProforma(user)
  const [linkedBrands, setLinkedBrands] = useState(null)
  const [makeProforma, setMakeProforma] = useState(true)
  useEffect(() => { if (mayProforma) loadLinkedBrandIds().then(setLinkedBrands) }, [mayProforma])
  // PO = the next proforma number (same series as Accounts), filled in until
  // you type your own. The proforma made for this order then gets that number.
  const [suggestedPo, setSuggestedPo] = useState('')
  useEffect(() => {
    if (!mayProforma) return
    nextProformaNumber().then(n => { if (n) { setSuggestedPo(n); setPoNumber(cur => cur || n) } })
  }, [mayProforma])
  const [dueDate, setDueDate] = useState('')
  // An order placed earlier and entered late: back-date it (affects ordering and stage timing).
  const [orderDate, setOrderDate] = useState(todayISO())
  const [, setSettingsLoaded] = useState(false)
  useEffect(() => {
    getSettings().then(st => {
      SAMPLE_FEE_BASE = Number(st.sample_fee) || SAMPLE_FEE_BASE
      SAMPLE_GST_RATE = Number(st.sample_gst) || SAMPLE_GST_RATE
      setDueDate(d => d || addDays(todayISO(), Number(st.default_lead_days) || 21))
      setSettingsLoaded(true)
    })
  }, [])

  const [items, setItems] = useState([
    {
      id: 1,
      pickedGarmentId: '',
      name: '',
      styleCode: '',
      coverPhotoUrl: null,
      file: null,
      pdfFile: null,
      techPackUrl: null,
      saveToCatalog: true,
      pricePerPiece: '',
      gstRate: 5,
      plannedWork: ['cutting', 'stitching', 'finishing'],
      sizes: DEFAULT_SIZES.map((sz) => ({ size_label: sz, quantity: '' })),
      noSizes: false,
      totalQty: '',
    },
  ])

  useEffect(() => {
    const loadPrerequisites = async () => {
      try {
        if (isClient && user?.brandId) {
          setBrandId(user.brandId)
          const [{ data: b }, { data: gList }] = await Promise.all([
            supabase.from('brands').select('*').eq('id', user.brandId).maybeSingle(),
            supabase.from('garments').select('*').eq('brand_id', user.brandId).order('name'),
          ])
          if (b) setBrands([b])
          setSavedGarments(gList || [])
        } else {
          const [{ data: brs }, { data: gList }] = await Promise.all([
            supabase.from('brands').select('*').order('name'),
            supabase.from('garments').select('*').order('name'),
          ])
          setBrands(brs || [])
          setSavedGarments(gList || [])
        }
      } catch (err) {
        console.error('Failed loading prerequisites:', err)
      }
    }
    loadPrerequisites()
  }, [isClient, user?.brandId])

  const currentBrandId = isClient ? user?.brandId : brandId

  // Repeat an order / convert a sample: copy the style, price, photo, tech pack and sizes.
  useEffect(() => {
    const srcId = repeatId || convertId
    if (!srcId || (isClient && convertId)) return
    ;(async () => {
      const { data: p } = await supabase.from('products').select('*, product_sizes(size_label, quantity), brands(name)').eq('id', srcId).maybeSingle()
      if (!p) { toast('That order could not be found.', 'error'); return }
      const ratio = ratioOf(p.product_sizes)
      const isConvert = !!convertId
      let price = p.price_per_piece != null ? String(p.price_per_piece) : ''
      let gst = Number(p.gst_rate) || 5
      if (isConvert) {   // the sample's price is the sample fee: use the catalog price for production, if any
        const { data: g } = p.garment_id ? await supabase.from('garments').select('default_price_per_piece').eq('id', p.garment_id).maybeSingle() : { data: null }
        price = g?.default_price_per_piece != null ? String(g.default_price_per_piece) : ''
        gst = 5
      }
      const labels = sortSizeLabels([...new Set([...DEFAULT_SIZES, ...Object.keys(ratio)])])
      const total = Object.values(ratio).reduce((a, v) => a + v, 0)
      if (!isClient) setBrandId(p.brand_id || '')
      setStatus(isConvert ? 'in_production' : (p.status === 'sampling' ? 'sampling' : 'in_production'))
      setItems([{
        id: 1, pickedGarmentId: p.garment_id || '', name: p.name || '', styleCode: p.style_code || '',
        coverPhotoUrl: p.cover_photo_url || null, file: null, pdfFile: null, techPackUrl: p.tech_pack_url || null,
        saveToCatalog: !p.garment_id, pricePerPiece: price, gstRate: gst,
        plannedWork: p.planned_work?.length ? p.planned_work : ['cutting', 'stitching', 'finishing'],
        sizes: labels.map(l => ({ size_label: l, quantity: !isConvert && ratio[l] ? String(ratio[l]) : '' })),
        noSizes: false, totalQty: !isConvert && total ? String(total) : '', ratio: hasRatio(ratio) ? ratio : null,
        ratioLabel: hasRatio(ratio) ? 'the last order' : null,
      }])
      setCopiedFrom({ id: p.id, name: p.name, brand: p.brands?.name, date: p.created_at, po: p.po_number, kind: isConvert ? 'sample' : 'repeat' })
      if (isConvert) setSampleFee({ amount: Number(p.total_amount) || 0, adjust: Number(p.total_amount) > 0 })
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repeatId, convertId])

  // The brand's usual size spread and lead time, from its past orders.
  useEffect(() => {
    if (!currentBrandId || currentBrandId === NEW_BRAND || isClient) { setBrandHist({ ratio: null, lead: null }); return }
    ;(async () => {
      const { data: ps } = await supabase.from('products').select('id, due_date, created_at, status, product_sizes(size_label, quantity)')
        .eq('brand_id', currentBrandId).order('created_at', { ascending: false }).limit(40)
      const prod = (ps || []).filter(x => x.status !== 'sampling')
      setBrandHist({ ratio: ratioOf(prod.flatMap(x => x.product_sizes || [])), lead: usualLeadDays(prod) })
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentBrandId])
  useEffect(() => {
    if (!dueTouched && brandHist.lead) setDueDate(addDays(orderDate || todayISO(), brandHist.lead))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brandHist.lead, orderDate])

  // Latest costing per catalog style, to check the price (admin only: it shows margins).
  const canCost = can(user, 'view_costing')
  useEffect(() => {
    if (!canCost) return
    supabase.from('costings').select('garment_id, product_id, total_cost, sale_price, created_at').eq('kind', 'garment').order('created_at', { ascending: false })
      .then(({ data, error }) => {
        if (error) return
        const m = {}
        ;(data || []).forEach(c => { if (c.garment_id && !m[c.garment_id]) m[c.garment_id] = c })
        setCosts(m)
      })
  }, [canCost])

  // Type a total and the sizes are filled by the given spread (last order's, or the brand's usual).
  const fillByTotal = (idx, total) => {
    setItems(prev => prev.map((x, i) => {
      if (i !== idx) return x
      const ratio = x.ratio || brandHist.ratio
      if (!hasRatio(ratio)) return { ...x, totalQty: total }
      const split = Object.fromEntries(splitTotal(total, ratio).map(r => [r.size_label, r.quantity]))
      const labels = sortSizeLabels([...new Set([...x.sizes.map(z => z.size_label), ...Object.keys(split)])])
      return { ...x, totalQty: total, sizes: labels.map(l => ({ size_label: l, quantity: split[l] ? String(split[l]) : '' })) }
    }))
  }
  const availableGarments = savedGarments.filter((g) => g.brand_id === currentBrandId)

  const pickGarment = (idx, gId) => {
    const g = savedGarments.find((x) => x.id === gId)
    setItems((prev) =>
      prev.map((it, i) => {
        if (i !== idx) return it
        if (!gId || !g) {
          return {
            ...it,
            pickedGarmentId: '',
            name: '',
            styleCode: '',
            coverPhotoUrl: null,
            file: null,
            pdfFile: null,
            techPackUrl: null,
            pricePerPiece: '',
          }
        }
        return {
          ...it,
          pickedGarmentId: g.id,
          name: g.name,
          styleCode: g.style_code || '',
          coverPhotoUrl: g.cover_photo_url || null,
          techPackUrl: g.tech_pack_url || null,
          file: null,
          pdfFile: null,
          pricePerPiece: g.default_price_per_piece != null ? String(g.default_price_per_piece) : it.pricePerPiece,
        }
      })
    )
  }

  const addItem = () => {
    setItems((prev) => [
      ...prev,
      {
        id: Date.now(),
        pickedGarmentId: '',
        name: '',
        styleCode: '',
        coverPhotoUrl: null,
        file: null,
        pdfFile: null,
        techPackUrl: null,
        saveToCatalog: true,
        pricePerPiece: '',
        gstRate: 5,
        plannedWork: ['cutting', 'stitching', 'finishing'],
        sizes: DEFAULT_SIZES.map((sz) => ({ size_label: sz, quantity: '' })),
        noSizes: false,
        totalQty: '',
      },
    ])
  }

  const removeItem = (idx) => {
    if (items.length <= 1) return
    setItems((prev) => prev.filter((_, i) => i !== idx))
  }

  const proformaOn = mayProforma && makeProforma && !!linkedBrands && (isNewBrand || linkedBrands.has(currentBrandId))

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!currentBrandId) {
      toast('Please select a client brand, or add a new one.', 'error')
      return
    }
    if (isNewBrand && !newBrand.name.trim()) {
      toast('Enter the new brand\'s name.', 'error')
      return
    }
    if (isNewBrand && newBrand.gstin.trim() && !isGSTINValid(newBrand.gstin.trim().toUpperCase())) {
      toast('That GSTIN doesn\'t look right. Check it, or leave it empty and add it later.', 'error')
      return
    }

    for (const it of items) {
      if (!it.name.trim()) {
        toast('Please provide a name for all garments in this order.', 'error')
        return
      }
      if (it.noSizes && !(parseInt(it.totalQty, 10) > 0) && status !== 'sampling') {
        toast(`Enter the total quantity for ${it.name.trim()}.`, 'error')
        return
      }
    }

    setSubmitting(true)
    try {
      let finalBrandId = currentBrandId
      let finalBrandName = brands.find((b) => b.id === currentBrandId)?.name || ''
      if (isNewBrand) {
        // Same name as a brand you already have? Use that one, don't make a twin.
        const typed = newBrand.name.trim()
        const twin = brands.find((b) => b.name.trim().toLowerCase() === typed.toLowerCase())
        if (twin) {
          finalBrandId = twin.id; finalBrandName = twin.name
          toast(`${twin.name} already exists, so the order is added to it.`, 'info', 6000)
        } else {
          const logoUrl = newBrand.logoFile ? await uploadPhoto(newBrand.logoFile, 'brands') : null
          const { data: nb, error: bErr } = await supabase.from('brands').insert({
            name: typed, logo_url: logoUrl,
            contact_person: newBrand.contact.trim() || null, contact_phone: newBrand.phone.trim() || null,
            gstin: newBrand.gstin.trim().toUpperCase() || null, state: stateFromGSTIN(newBrand.gstin.trim().toUpperCase()) || null,
            pan: newBrand.gstin.trim().length === 15 ? newBrand.gstin.trim().toUpperCase().slice(2, 12) : null,
          }).select().single()
          if (bErr) throw new Error(`Saving the brand: ${bErr.message}`)
          finalBrandId = nb.id; finalBrandName = nb.name
          setBrands((prev) => [...prev, nb].sort((a, z) => a.name.localeCompare(z.name)))
          setBrandId(nb.id)
        }
      }
      const cleanPo = poNumber.trim().toUpperCase() || null
      const orderKeys = new Set()

      for (const it of items) {
        let finalPhoto = it.coverPhotoUrl || null
        if (it.file) {
          finalPhoto = await uploadPhoto(it.file, 'products')
        }

        let finalPdfUrl = it.techPackUrl || null
        if (it.pdfFile) {
          finalPdfUrl = await uploadPhoto(it.pdfFile, 'garments')
        }

        let garmentId = it.pickedGarmentId ? it.pickedGarmentId : null

        if (!garmentId && it.saveToCatalog) {
          const { data: newG, error: gErr } = await supabase
            .from('garments')
            .insert({
              name: it.name.trim(),
              style_code: it.styleCode.trim() || null,
              brand_id: finalBrandId,
              cover_photo_url: finalPhoto,
              tech_pack_url: finalPdfUrl,
              default_price_per_piece: !isClient && it.pricePerPiece ? Number(it.pricePerPiece) : null,
            })
            .select()
            .single()
          if (gErr) throw gErr
          garmentId = newG.id
        }

        const validSizes = sizesOf(it)
        const totalUnits = validSizes.reduce((sum, s) => sum + parseInt(s.quantity, 10), 0)
        const isSample = status === 'sampling'
        const rate = isSample ? SAMPLE_FEE_BASE : (it.pricePerPiece ? Number(it.pricePerPiece) : null)
        const sub = isSample ? SAMPLE_FEE_BASE : (rate && totalUnits > 0 ? rate * totalUnits : 0)
        const slab = isSample ? SAMPLE_GST_RATE : Number(it.gstRate || 5)
        const grand = isSample
          ? Math.round(SAMPLE_FEE_BASE * (1 + SAMPLE_GST_RATE / 100))
          : (sub > 0 ? Math.round(sub + (sub * slab) / 100) : null)

        const productPayload = {
          name: it.name.trim(),
          style_code: it.styleCode.trim() || null,
          brand_id: finalBrandId,
          po_number: cleanPo,
          due_date: dueDate || null,
          ...(orderDate && orderDate !== todayISO() ? { created_at: `${orderDate}T12:00:00+05:30` } : {}),
          status: isClient ? 'in_production' : status,
          ...(isClient ? { client_request: true } : {}),   // waits for Needle Point to accept
          stage: 'cutting',
          planned_work: it.plannedWork || ['cutting', 'stitching', 'finishing'],
          cover_photo_url: finalPhoto,
          tech_pack_url: finalPdfUrl,
          garment_id: garmentId,
          price_per_piece: rate,
          gst_rate: slab,
          total_amount: grand,
        }

        if (convertId && it === items[0]) {
          productPayload.converted_from = convertId
          if (sampleFee.adjust && sampleFee.amount > 0) productPayload.sample_fee_adjust = sampleFee.amount
        }
        let { data: prod, error: pErr } = await supabase
          .from('products')
          .insert(productPayload)
          .select()
          .single()
        if (pErr && /converted_from|sample_fee_adjust|client_request/.test(pErr.message || '')) {
          // database not updated yet (ADD_order_intake.sql): save without those fields
          delete productPayload.converted_from; delete productPayload.sample_fee_adjust; delete productPayload.client_request
          ;({ data: prod, error: pErr } = await supabase.from('products').insert(productPayload).select().single())
          if (!pErr) toast('Saved, but the sample fee adjustment needs ADD_order_intake.sql run in Supabase.', 'info', 8000)
        }

        if (pErr) throw new Error(/due_date/.test(pErr.message || '') ? 'The database needs migration_008 (delivery dates) — ask the admin to run it.' : (pErr.message || 'Error creating product record'))

        orderKeys.add(orderKeyOf(prod))
        if (validSizes.length > 0) {
          const sizeInserts = validSizes.map((s) => ({
            product_id: prod.id,
            size_label: s.size_label.trim().toUpperCase(),
            quantity: parseInt(s.quantity, 10),
          }))
          const { error: sErr } = await supabase.from('product_sizes').insert(sizeInserts)
          if (sErr) throw sErr
        }
      }

      const brandName = finalBrandName || 'Independent'
      const batchData = {
        po_number: cleanPo || 'N/A',
        items: items.map((it) => {
          const validSizes = sizesOf(it)
          const totalUnits = validSizes.reduce((sum, s) => sum + parseInt(s.quantity, 10), 0)
          const isSample = status === 'sampling'
          const rate = isSample ? SAMPLE_FEE_BASE : (it.pricePerPiece ? Number(it.pricePerPiece) : null)
          const sub = isSample ? SAMPLE_FEE_BASE : (rate && totalUnits > 0 ? rate * totalUnits : 0)
          const slab = isSample ? SAMPLE_GST_RATE : Number(it.gstRate || 5)
          const grand = isSample
            ? Math.round(SAMPLE_FEE_BASE * (1 + SAMPLE_GST_RATE / 100))
            : (sub > 0 ? Math.round(sub + (sub * slab) / 100) : null)

          return {
            name: it.name.trim(),
            total_amount: grand,
            price_per_piece: rate,
            gst_rate: slab,
            product_sizes: validSizes,
          }
        }),
      }

      const summaryText = (isClient ? `🤝 *Request from ${brandName}* (placed in their portal): accept it in the app under Orders.\n\n` : '') + buildBatchSummaryText({ batch: batchData, brandName }) + (dueDate ? `\n*Delivery by:* ${new Date(dueDate + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}` : '')
      sendTelegramMessage(summaryText, 'Markdown')

      if (proformaOn) {
        // one proforma per order (garments without a PO are separate orders)
        for (const key of orderKeys) {
          try {
            const pf = await createOrderProforma(key)
            toast(`Proforma ${pf.number} made: ₹${Number(pf.total).toLocaleString('en-IN')}${pf.missing_rates ? '. Some garments had no rate, so check it in Accounts' : ''}`, pf.missing_rates ? 'info' : 'success', 7000)
            await printOrderDocument(pf.id)
          } catch (err) {
            toast(`Order placed, but the proforma wasn't made: ${err.message}`, 'error', 9000)
          }
        }
      }

      if (canCost && items.some(it => !it.pickedGarmentId && it.saveToCatalog)) {
        toast('New style saved to the catalog. Cost it any time from Catalog → 🧮 Cost it.', 'info', 7000)
      }
      if (convertId) {
        const { error: cErr } = await supabase.from('products').update({ status: 'completed' }).eq('id', convertId)
        if (!cErr) toast('Sample marked done: production order created from it', 'success')
      }
      if (isClient) toast('Order sent to Needle Point. You’ll see it confirmed in your orders.', 'success', 6000)
      navigate('/orders')
    } catch (err) {
      console.error('Submit Error:', err)
      toast('Could not place order: ' + err.message, 'error')
    } finally {
      setSubmitting(false)
    }
  }

  if (showStart) return <OrderStart />

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <Link to="/orders" className="text-brand-500 hover:text-brand-400 text-sm font-semibold">
          ← Cancel
        </Link>
        <h2 className="text-xl font-bold text-gray-100">
          {isClient ? 'Place New Production Order' : 'Create Order / Run'}
        </h2>
        <div className="w-12" />
      </div>

      {copiedFrom && (
        <div className="bg-brand-950/40 border border-brand-900/70 rounded-2xl px-4 py-3 text-sm text-gray-200">
          {copiedFrom.kind === 'sample' ? '🏭 Production order from the approved sample' : isClient ? '🔁 Reordering' : '🔁 Repeating'} <b>{copiedFrom.name}</b>
          {copiedFrom.brand ? ` · ${copiedFrom.brand}` : ''}
          <span className="text-gray-400"> · from {new Date(copiedFrom.date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}{copiedFrom.po ? ` (${copiedFrom.po})` : ''}.</span>
          <span className="block text-xs text-gray-400 mt-0.5">{isClient ? 'Same style and sizes as last time. Change the total or any size, and Needle Point will confirm.' : copiedFrom.kind === 'sample'
            ? 'Photo, tech pack and style copied. Enter the production price and quantities; the sample is marked done when you save.'
            : 'Style, photo, tech pack, price and sizes copied. Change the total and the sizes follow the last order’s spread.'}</span>
          {copiedFrom.kind === 'sample' && sampleFee.amount > 0 && (
            <label className="flex items-start gap-2 mt-2 text-xs text-gray-200 cursor-pointer">
              <input type="checkbox" checked={sampleFee.adjust} onChange={(e) => setSampleFee(f => ({ ...f, adjust: e.target.checked }))} className="mt-0.5 rounded border-gray-700 bg-gray-950 text-brand-600" />
              <span>Adjust the sample fee already charged (₹{Math.round(sampleFee.amount).toLocaleString('en-IN')} incl. GST) on this order's proforma, as an amount already paid</span>
            </label>
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        {!isClient && (
          <div className="grid grid-cols-2 gap-3">
            {[['in_production', '🏭', 'Production order', 'Bulk pieces by size, at your rate'],
              ['sampling', '🧪', 'Sampling order', `One sample, sample fee ₹${SAMPLE_FEE_BASE.toLocaleString('en-IN')} + GST`]].map(([v, icon, title, sub]) => (
              <button key={v} type="button" onClick={() => setStatus(v)}
                className={`text-left rounded-2xl p-4 border-2 transition ${status === v ? 'border-brand-500 bg-brand-950/40' : 'border-gray-800 bg-gray-900 hover:border-gray-600'}`}>
                <span className="text-2xl">{icon}</span>
                <span className={`block font-bold mt-1 ${status === v ? 'text-brand-300' : 'text-gray-100'}`}>{title}</span>
                <span className="block text-[11px] text-gray-500 mt-0.5">{sub}</span>
              </button>
            ))}
          </div>
        )}
        <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 sm:p-5 grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div>
            <label className={labelClass}>Client Brand*</label>
            {isClient ? (
              <input
                disabled
                value={user?.name || 'My Brand'}
                className="w-full bg-gray-950 border border-gray-800 text-gray-400 rounded-xl px-3 py-2 text-sm font-semibold cursor-not-allowed"
              />
            ) : (
              <select
                value={brandId}
                onChange={(e) => {
                  setBrandId(e.target.value)
                  setItems((prev) => prev.map((item) => ({ ...item, pickedGarmentId: '' })))
                }}
                className={inputClass}
                required
              >
                <option value="">Select Brand</option>
                <option value={NEW_BRAND}>➕ New brand…</option>
                {brands.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div>
            <label className={labelClass}>Purchase Order (PO) Number</label>
            <input
              value={poNumber}
              onChange={(e) => setPoNumber(e.target.value)}
              placeholder="e.g. PO-2026-001"
              className={inputClass}
            />
            {suggestedPo && (
              poNumber.trim().toUpperCase() === suggestedPo
                ? <p className="text-[11px] text-gray-500 -mt-2 mb-2">Next proforma number, filled in automatically: the proforma for this order gets the same number. Type over it if the client has their own PO.</p>
                : <button type="button" onClick={() => setPoNumber(suggestedPo)} className="text-[11px] text-brand-400 hover:text-brand-300 -mt-2 mb-2 underline">Use next proforma number ({suggestedPo})</button>
            )}
          </div>

          {!isClient && (
            <div>
              <label className={labelClass}>Order date</label>
              <input type="date" value={orderDate} max={todayISO()} onChange={(e) => setOrderDate(e.target.value || todayISO())} className={inputClass} />
              {orderDate !== todayISO() && <p className="text-[11px] text-gray-500 -mt-2 mb-2">Entering an older order. It's dated {new Date(orderDate + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}; a proforma made now is still dated today.</p>}
            </div>
          )}

          <div>
            <label className={labelClass}>{isClient ? 'Needed by' : 'Delivery date'}</label>
            <input type="date" value={dueDate} min={isClient ? todayISO() : undefined} onChange={(e) => { setDueDate(e.target.value); setDueTouched(true) }} className={inputClass} />
            {!dueTouched && brandHist.lead && <p className="text-[11px] text-gray-500 -mt-2 mb-2">Usual {brandHist.lead} days for this brand.</p>}
          </div>


        </div>

        {isNewBrand && (
          <div className="bg-gray-900 border border-brand-900/60 rounded-2xl p-4 sm:p-5">
            <p className="text-xs uppercase font-bold text-brand-400 tracking-wider mb-3">New brand: saved with this order</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className={labelClass}>Brand name*</label>
                <input value={newBrand.name} onChange={(e) => setNB('name', e.target.value)} placeholder="e.g. Kite Co" className={inputClass} />
                {newBrand.name.trim() && brands.some(b => b.name.trim().toLowerCase() === newBrand.name.trim().toLowerCase()) && (
                  <p className="text-[11px] text-amber-300 -mt-2 mb-1">You already have a brand with this name. The order will go to it.</p>
                )}
              </div>
              <div>
                <label className={labelClass}>WhatsApp</label>
                <input value={newBrand.phone} onChange={(e) => setNB('phone', e.target.value)} inputMode="tel" placeholder="98xxxxxxxx" className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>GSTIN <span className="normal-case font-normal text-gray-500">(optional)</span></label>
                <input value={newBrand.gstin} maxLength={15} onChange={(e) => setNB('gstin', e.target.value.toUpperCase().replace(/\s/g, ''))} placeholder="Paste GSTIN" className={inputClass} />
                {newBrand.gstin.length >= 2 && (() => {
                  const g = newBrand.gstin, st = stateFromGSTIN(g)
                  if (g.length === 15 && !isGSTINValid(g)) return <p className="text-[11px] text-red-400 -mt-2 mb-1">This GSTIN doesn't look right.</p>
                  return st ? <p className="text-[11px] text-emerald-400 -mt-2 mb-1">✓ {st} · {/delhi/i.test(st) ? 'CGST + SGST' : 'IGST'}</p> : null
                })()}
              </div>
            </div>
            {!newBrand.more ? (
              <button type="button" onClick={() => setNB('more', true)} className="text-[11px] text-gray-400 hover:text-gray-200">＋ Logo and contact person (optional)</button>
            ) : (
              <div className="flex gap-4 items-start mt-1">
                <label className="shrink-0 w-20 h-20 rounded-xl border-2 border-dashed border-gray-700 bg-gray-950 flex items-center justify-center cursor-pointer overflow-hidden hover:border-gray-500" title="Logo or brand photo">
                  {newBrand.logoPreview
                    ? <img src={newBrand.logoPreview} alt="" className="w-full h-full object-contain" />
                    : <span className="text-[10px] text-gray-500 text-center leading-tight px-1">＋<br />Logo / photo</span>}
                  <input type="file" accept="image/*" className="hidden" onChange={(e) => {
                    const f = e.target.files?.[0]; if (!f) return
                    setNewBrand(b => ({ ...b, logoFile: f, logoPreview: URL.createObjectURL(f) }))
                  }} />
                </label>
                <div className="flex-1">
                  <label className={labelClass}>Contact person</label>
                  <input value={newBrand.contact} onChange={(e) => setNB('contact', e.target.value)} className={inputClass} />
                </div>
              </div>
            )}
            <p className="text-[11px] text-gray-500 mt-1">Saved to Brands when you submit and added as a client in the invoice app automatically. No GSTIN yet? Fine for the proforma; add it on the Brands page before the tax invoice.</p>
          </div>
        )}

        <div className="space-y-4">
          {items.map((it, idx) => (
            <div key={it.id} className="bg-gray-900 border border-gray-800 rounded-2xl p-4 sm:p-5 relative space-y-4">
              <div className="flex items-center justify-between border-b border-gray-800 pb-2">
                <span className="text-xs uppercase font-bold text-brand-400 tracking-wider">
                  Garment #{idx + 1}
                </span>
                {items.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeItem(idx)}
                    className="text-xs text-red-400 hover:text-red-300 font-semibold"
                  >
                    Remove Garment
                  </button>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className={labelClass}>
                    {isNewBrand ? 'Product' : currentBrandId ? 'Pick a saved product, or enter a new one' : 'Select a Brand Above First'}
                  </label>
                  {it.pickedGarmentId && (
                    <button
                      type="button"
                      onClick={() => pickGarment(idx, '')}
                      className="text-xs text-brand-400 hover:text-brand-300 font-medium"
                    >
                      Clear & Use Custom
                    </button>
                  )}
                </div>

                {availableGarments.length > 0 ? (
                  <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-2.5 max-h-56 overflow-y-auto p-1.5 bg-gray-950/60 rounded-xl border border-gray-800">
                    {availableGarments.map((g) => {
                      const isSelected = it.pickedGarmentId === g.id
                      return (
                        <div
                          key={g.id}
                          onClick={() => pickGarment(idx, isSelected ? '' : g.id)}
                          className={`group cursor-pointer rounded-xl border overflow-hidden transition-all flex flex-col bg-gray-900 ${
                            isSelected
                              ? 'border-brand-500 ring-2 ring-brand-500/40'
                              : 'border-gray-800 hover:border-gray-700'
                          }`}
                        >
                          <div className="w-full aspect-[4/5] bg-gray-950 overflow-hidden relative">
                            {g.cover_photo_url ? (
                              <img
                                src={g.cover_photo_url}
                                alt={g.name}
                                className="w-full h-full object-cover group-hover:scale-105 transition duration-200"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-xs text-gray-600 font-mono">
                                No photo
                              </div>
                            )}
                            {isSelected && (
                              <div className="absolute top-1.5 right-1.5 w-5 h-5 bg-brand-500 rounded-full flex items-center justify-center text-white text-[10px] font-bold shadow">
                                ✓
                              </div>
                            )}
                          </div>
                          <div className="p-2 flex flex-col justify-between flex-1">
                            <div>
                              <p className="text-[11px] font-bold text-gray-100 truncate leading-tight">
                                {g.name}
                              </p>
                              <p className="text-[10px] text-gray-400 truncate">
                                {g.style_code || 'No code'}
                              </p>
                            </div>
                            <p className="text-[9px] text-brand-400 mt-1 font-mono">
                              {g.default_price_per_piece ? `₹${g.default_price_per_piece}/pc` : 'Rate pending'}
                            </p>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-gray-500 italic py-1">
                    {isNewBrand
                      ? 'New brand: enter the product below. It\'s saved to this brand\'s catalog for next time.'
                      : currentBrandId
                      ? 'No saved products for this brand yet. Enter one below and it\'s saved for next time.'
                      : 'Select a client brand above to view their catalog styles.'}
                  </p>
                )}
              </div>

              {!it.pickedGarmentId && !it.coverPhotoUrl && (
                <div className="flex items-center gap-3 rounded-2xl border-2 border-dashed border-gray-700 bg-gray-950 p-3">
                  <span className="w-16 h-16 rounded-xl bg-gray-900 border border-gray-800 overflow-hidden flex items-center justify-center flex-shrink-0">
                    {it.filePreview ? <img src={it.filePreview} alt="" className="w-full h-full object-cover" /> : <span className="text-2xl">📷</span>}
                  </span>
                  <div className="text-sm min-w-0">
                    <span className="block font-semibold text-gray-100">{it.file ? 'Photo added ✓' : 'Add the sample or mockup'}</span>
                    <span className="block text-[11px] text-gray-500 mb-2">Becomes the cover photo and the picture on job cards</span>
                    <div className="flex flex-wrap gap-2">
                      {[['📷 Take photo', 'environment'], ['🖼 Upload image', undefined]].map(([text, capture]) => (
                        <label key={text} className="text-xs font-semibold text-gray-200 bg-gray-900 border border-gray-700 hover:border-gray-500 rounded-lg px-3 py-2 cursor-pointer">
                          {text}
                          <input type="file" accept="image/*" capture={capture} className="hidden" onChange={(e) => {
                            const f = e.target.files?.[0]; if (!f) return
                            e.target.value = ''
                            setItems(prev => prev.map((x, i) => (i === idx ? { ...x, file: f, filePreview: URL.createObjectURL(f) } : x)))
                          }} />
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className={labelClass}>Garment Name*</label>
                  <input
                    value={it.name}
                    onChange={(e) => {
                      const v = e.target.value
                      setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, name: v } : x)))
                    }}
                    placeholder="e.g. Heavyweight Boxy Tee"
                    className={inputClass}
                    required
                  />
                </div>
                <div>
                  <label className={labelClass}>Style Code</label>
                  <input
                    value={it.styleCode}
                    onChange={(e) => {
                      const v = e.target.value
                      setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, styleCode: v } : x)))
                    }}
                    placeholder="e.g. NP-BOX-01"
                    className={inputClass}
                  />
                </div>
              </div>

              {!isClient ? (
                status === 'sampling' ? (
                  <div className="bg-gray-950 border border-amber-800/60 rounded-xl px-3 py-2.5 flex items-center justify-between">
                    <span className="text-xs text-amber-400 font-semibold">🧪 Sample Fee (fixed)</span>
                    <span className="text-sm font-bold text-gray-100">
                      ₹{SAMPLE_FEE_BASE.toLocaleString('en-IN')} + {SAMPLE_GST_RATE}% GST = ₹
                      {Math.round(SAMPLE_FEE_BASE * (1 + SAMPLE_GST_RATE / 100)).toLocaleString('en-IN')}
                    </span>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className={labelClass}>Price per piece (₹)</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={it.pricePerPiece}
                        onChange={(e) => {
                          const v = e.target.value.replace(/[^0-9.]/g, '')
                          setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, pricePerPiece: v } : x)))
                        }}
                        placeholder="Rate before GST"
                        className={inputClass}
                      />
                      {canCost && (() => {
                        const c = it.pickedGarmentId ? costs[it.pickedGarmentId] : null
                        const chk = priceCheck(it.pricePerPiece, c)
                        if (!it.pickedGarmentId) return null
                        if (!chk) return <Link to={`/costing?garment=${it.pickedGarmentId}`} className="block -mt-2 mb-2 text-[11px] text-amber-400 hover:text-amber-300">🧮 This style isn't costed yet. Cost it →</Link>
                        return (
                          <p className={`-mt-2 mb-2 text-[11px] font-semibold ${chk.below ? 'text-red-400' : 'text-emerald-400'}`}>
                            🧮 Costed ₹{chk.cost.toLocaleString('en-IN')}{chk.margin != null ? (chk.below ? ` · below cost by ₹${(chk.cost - Number(it.pricePerPiece)).toLocaleString('en-IN')}` : ` · margin ${chk.margin}%`) : ''}
                            {chk.sale && Number(it.pricePerPiece) > 0 && Number(it.pricePerPiece) < chk.sale && !chk.below && <span className="text-amber-400 font-normal"> · costed sale price ₹{chk.sale.toLocaleString('en-IN')}</span>}
                          </p>
                        )
                      })()}
                      {!it.pickedGarmentId && (() => {
                        const similar = availableGarments.filter(g => g.default_price_per_piece != null).slice(0, 3)
                        if (!similar.length) return null
                        return (
                          <p className="-mt-2 mb-2 text-[11px] text-gray-500">
                            Similar for this brand: {similar.map(g => `${g.name} ₹${Number(g.default_price_per_piece).toLocaleString('en-IN')}`).join(' · ')}
                            {canCost && <> · <Link to="/costing" className="text-brand-400">🧮 Cost it</Link></>}
                          </p>
                        )
                      })()}
                    </div>
                    <div>
                      <label className={labelClass}>GST Slab</label>
                      <select
                        value={it.gstRate}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, gstRate: v } : x)))
                        }}
                        className={inputClass}
                      >
                        <option value={0}>0%</option>
                        <option value={5}>5%</option>
                        <option value={18}>18%</option>
                      </select>
                    </div>
                  </div>
                )
              ) : (
                it.pricePerPiece && (
                  <div className="bg-gray-950 border border-gray-800 rounded-xl px-3 py-2 text-xs flex justify-between items-center">
                    <span className="text-gray-400">Agreed Unit Rate:</span>
                    <span className="font-bold text-brand-400">
                      ₹{Number(it.pricePerPiece).toLocaleString('en-IN')} / pc
                    </span>
                  </div>
                )
              )}

              {!it.pickedGarmentId && !it.coverPhotoUrl && !it.showMore ? (
                <button type="button" onClick={() => setItems(prev => prev.map((x, i) => (i === idx ? { ...x, showMore: true } : x)))}
                  className="text-[11px] text-gray-400 hover:text-gray-200">＋ Tech pack / mockup PDF</button>
              ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label className={labelClass}>Cover Photo</label>
                  {it.coverPhotoUrl && !it.file && (
                    <div className="w-16 h-16 rounded-lg overflow-hidden border border-gray-800 mb-2">
                      <img src={it.coverPhotoUrl} alt="" className="w-full h-full object-cover" />
                    </div>
                  )}
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => {
                      const f = e.target.files[0]
                      setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, file: f } : x)))
                    }}
                    className="w-full text-xs text-gray-400"
                  />
                </div>

                <div>
                  <label className={labelClass}>Tech Pack / Mockup (PDF)</label>
                  {it.techPackUrl && !it.pdfFile && (
                    <div className="flex items-center gap-2 mb-2">
                      <span className="text-xs text-gray-300">📄 PDF attached</span>
                      <a
                        href={it.techPackUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-brand-400 text-xs font-semibold hover:underline"
                      >
                        View
                      </a>
                    </div>
                  )}
                  <input
                    type="file"
                    accept="application/pdf"
                    onChange={(e) => {
                      const f = e.target.files[0]
                      setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, pdfFile: f } : x)))
                    }}
                    className="w-full text-xs text-gray-400"
                  />
                </div>
              </div>
              )}

              <div>
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <label className={labelClass + ' !mb-0'}>{it.noSizes ? 'Total quantity' : 'Sizes & Quantities'}</label>
                  <label className="flex items-center gap-1.5 text-[11px] text-gray-400 cursor-pointer">
                    <input type="checkbox" checked={!!it.noSizes}
                      onChange={(e) => { const c = e.target.checked; setItems(prev => prev.map((x, i) => i === idx ? { ...x, noSizes: c } : x)) }}
                      className="rounded border-gray-700 bg-gray-950 text-brand-600 focus:ring-brand-500" />
                    Sizes not decided yet
                  </label>
                </div>
                {it.noSizes ? (
                  <div>
                    <input type="number" min="1" placeholder="Total pieces, e.g. 120" value={it.totalQty}
                      onChange={(e) => { const v = e.target.value; setItems(prev => prev.map((x, i) => i === idx ? { ...x, totalQty: v } : x)) }}
                      className={inputClass + ' !mb-1'} />
                    <p className="text-[11px] text-gray-500">Saved as one "Mixed" line. Split it into sizes later on the garment page (Sizes tab → Split into sizes).</p>
                  </div>
                ) : (
                <>
                {hasRatio(it.ratio || brandHist.ratio) && (
                  <div className="flex items-center gap-2 mb-2">
                    <input type="number" min="0" inputMode="numeric" placeholder="Total" value={it.totalQty}
                      onChange={(e) => fillByTotal(idx, e.target.value)}
                      className="w-24 bg-gray-950 border border-gray-700 text-gray-100 rounded-lg px-2 py-1.5 text-sm font-bold focus:outline-none focus:ring-1 focus:ring-brand-500" />
                    <span className="text-[11px] text-gray-500">pcs, split like {it.ratio ? it.ratioLabel : 'this brand’s usual sizes'}: {sortSizeLabels(Object.keys(it.ratio || brandHist.ratio)).map(l => l).join(' · ')}. Adjust any size below.</span>
                  </div>
                )}
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                  {it.sizes.map((s, sIdx) => (
                    <div key={sIdx} className="bg-gray-950 border border-gray-800 rounded-xl p-2 text-center">
                      <span className="block text-xs font-bold text-gray-300 mb-1">{s.size_label}</span>
                      <input
                        type="number"
                        min="0"
                        placeholder="0"
                        value={s.quantity}
                        onChange={(e) => {
                          const v = e.target.value
                          setItems((prev) =>
                            prev.map((x, i) => {
                              if (i !== idx) return x
                              const newSizes = x.sizes.map((z, j) => (j === sIdx ? { ...z, quantity: v } : z))
                              const sum = newSizes.reduce((a, z) => a + (parseInt(z.quantity, 10) || 0), 0)
                              return { ...x, sizes: newSizes, totalQty: sum ? String(sum) : '' }
                            })
                          )
                        }}
                        className="w-full bg-gray-900 border border-gray-700 text-gray-100 text-center text-xs font-bold rounded-lg py-1 px-1 focus:outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>
                  ))}
                </div>
                </>
                )}
              </div>

              {!it.pickedGarmentId && (
                <label className="flex items-center gap-2 text-xs text-gray-300 pt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={it.saveToCatalog}
                    onChange={(e) => {
                      const c = e.target.checked
                      setItems((prev) => prev.map((x, i) => (i === idx ? { ...x, saveToCatalog: c } : x)))
                    }}
                    className="rounded border-gray-700 bg-gray-950 text-brand-600 focus:ring-brand-500"
                  />
                  <span>Save this product to the brand's catalog for next time</span>
                </label>
              )}
            </div>
          ))}

          <button
            type="button"
            onClick={addItem}
            className="w-full py-3 bg-gray-900 border border-dashed border-gray-700 hover:border-gray-500 text-gray-300 rounded-2xl text-xs font-bold transition"
          >
            + Add Another Garment to this Order
          </button>
        </div>

        {mayProforma && linkedBrands && currentBrandId && (
          (isNewBrand || linkedBrands.has(currentBrandId)) ? (
            <label className="flex items-start gap-3 bg-gray-900 border border-gray-800 rounded-2xl p-3.5 mb-3 cursor-pointer">
              <input type="checkbox" checked={makeProforma} onChange={e => setMakeProforma(e.target.checked)} className="mt-0.5 w-4 h-4 accent-orange-600" />
              <span>
                <span className="block text-sm font-semibold text-gray-100">Make the proforma invoice now</span>
                <span className="block text-[11px] text-gray-500">Same format as Accounts: HSN codes, GST (CGST+SGST or IGST), PI number and payment terms filled in automatically. Opens ready to download or print, and shows up in Accounts for the advance.</span>
              </span>
            </label>
          ) : (
            <p className="text-[11px] text-amber-300 bg-amber-950/30 border border-amber-900/60 rounded-xl px-3 py-2 mb-3">
              This brand isn't linked to a client in Accounts yet, so no proforma can be made. Link it in Accounts → Parties → Brand links.
            </p>
          )
        )}
        <button
          type="submit"
          disabled={submitting}
          className="w-full bg-brand-600 hover:bg-brand-500 text-white font-bold py-3.5 rounded-2xl text-sm transition disabled:opacity-50"
        >
          {submitting ? 'Placing Order...' : 'Submit Order'}
        </button>
      </form>
    </div>
  )
}
