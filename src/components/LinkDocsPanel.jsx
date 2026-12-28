// Pick a document from Accounts that isn't on any order and link it to this one.
import { useEffect, useState } from 'react'
import { toast } from './Toast.jsx'
import { loadLinkable, guessGarment, linkDocument } from '../linkDocs.js'

const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })
const day = d => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit' }) : ''
const kindOf = d => d.kind === 'challan' ? 'challan' : d.status === 'proforma' ? 'proforma' : 'invoice'

export default function LinkDocsPanel({ orderKey, onClose, onLinked }) {
  const [data, setData] = useState(null)
  const [picked, setPicked] = useState(null)
  const [lines, setLines] = useState({})
  const [busy, setBusy] = useState(false)

  const load = () => loadLinkable(orderKey).then(setData).catch(e => { toast(e.message, 'error', 8000); onClose() })
  useEffect(() => { load() }, [orderKey])

  const pick = d => {
    setPicked(d)
    setLines(Object.fromEntries((d.items || []).map(it => [it.id, guessGarment(it.description, data.garments)])))
  }

  const link = async () => {
    setBusy(true)
    try {
      await linkDocument(orderKey, picked, Object.fromEntries(Object.entries(lines).filter(([, v]) => v)))
      toast(`${picked.number} linked to this order`, 'success')
      setPicked(null)
      await onLinked?.()
      await load()
    } catch (e) { toast(e.message, 'error', 8000) }
    setBusy(false)
  }

  return (
    <div className="border border-gray-700 rounded-lg p-2 mb-2 bg-gray-900">
      <div className="flex items-center justify-between mb-1">
        <p className="text-[11px] text-gray-400">{picked ? `Link ${picked.number}` : "This brand's documents that aren't on any order"}</p>
        <button type="button" onClick={() => picked ? setPicked(null) : onClose()} className="text-[11px] text-gray-400 hover:text-gray-100">{picked ? '← Back' : 'Close'}</button>
      </div>

      {!data && <p className="text-[11px] text-gray-500">Loading…</p>}
      {data && !picked && data.docs.length === 0 && <p className="text-[11px] text-gray-500">Nothing to link. Every document for this brand is already on an order.</p>}

      {data && !picked && (
        <div className="max-h-48 overflow-y-auto">
          {data.docs.map(d => (
            <button type="button" key={d.id} onClick={() => pick(d)}
              className="w-full flex items-center justify-between gap-2 text-left text-xs py-1.5 px-1 rounded hover:bg-gray-800">
              <span className="min-w-0 truncate">
                <span className="font-mono text-brand-400">{d.number}</span>{' '}
                <span className="text-gray-500">{kindOf(d)} · {day(d.date)}{d.po_number ? ` · PO ${d.po_number}` : ''}</span>
              </span>
              <span className="text-gray-200 font-semibold shrink-0">{inr(d.total)}</span>
            </button>
          ))}
        </div>
      )}

      {picked && (
        <>
          {(picked.items || []).length > 0 && <p className="text-[11px] text-gray-500 mb-1.5">Check which garment each line is for. This keeps the "left to invoice" count right.</p>}
          {(picked.items || []).map(it => (
            <div key={it.id} className="mb-1.5">
              <p className="text-[11px] text-gray-300">{it.description} <span className="text-gray-500">× {Number(it.quantity)}</span></p>
              <select value={lines[it.id] || ''} onChange={e => setLines({ ...lines, [it.id]: e.target.value })}
                className="w-full bg-gray-950 border border-gray-700 text-gray-100 rounded-lg px-2 py-1.5 text-xs mt-0.5">
                <option value="">Not one of these garments</option>
                {data.garments.map(g => <option key={g.id} value={g.id}>{g.name}{g.style_code ? ` (${g.style_code})` : ''}</option>)}
              </select>
            </div>
          ))}
          <button type="button" onClick={link} disabled={busy}
            className="w-full bg-brand-600 hover:bg-brand-700 text-white rounded-lg py-2 text-xs font-bold disabled:opacity-50">
            {busy ? 'Linking…' : 'Link to this order'}
          </button>
        </>
      )}
    </div>
  )
}
