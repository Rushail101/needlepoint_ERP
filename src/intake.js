// intake.js — helpers for taking in orders quickly:
//   • a brand's usual size spread, worked out from its past orders
//   • splitting a total quantity by that spread
//   • a brand's usual lead time (order date → delivery date)

const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', '5XL']
const rank = l => { const i = SIZE_ORDER.indexOf(String(l).toUpperCase()); return i < 0 ? 99 : i }
export const sortSizeLabels = labels => [...labels].sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b)))

// { M: 60, L: 100 } from product_sizes rows (the "MIXED" line of an undecided order is ignored)
export function ratioOf(sizeRows = []) {
  const r = {}
  for (const s of sizeRows) {
    const label = String(s.size_label || '').trim().toUpperCase(), q = Number(s.quantity) || 0
    if (!label || label === 'MIXED' || q <= 0) continue
    r[label] = (r[label] || 0) + q
  }
  return r
}
export const hasRatio = r => !!r && Object.values(r).some(v => v > 0)

// Split a total by a ratio, whole pieces only, adding up exactly (largest remainders get the spare pieces).
export function splitTotal(total, ratio) {
  const t = Math.max(0, Math.round(Number(total) || 0))
  const labels = sortSizeLabels(Object.keys(ratio || {}).filter(k => ratio[k] > 0))
  const sum = labels.reduce((s, k) => s + ratio[k], 0)
  if (!t || !sum) return []
  const raw = labels.map(k => ({ k, exact: (t * ratio[k]) / sum }))
  const out = raw.map(x => ({ k: x.k, q: Math.floor(x.exact), rem: x.exact - Math.floor(x.exact) }))
  let left = t - out.reduce((s, x) => s + x.q, 0)
  ;[...out].sort((a, b) => b.rem - a.rem).forEach(x => { if (left > 0) { x.q++; left-- } })
  return out.map(x => ({ size_label: x.k, quantity: x.q }))
}

// Median days from order to delivery over a brand's past orders; null if there's nothing to go on.
export function usualLeadDays(products = []) {
  const days = products
    .filter(p => p.due_date && p.created_at)
    .map(p => Math.round((new Date(p.due_date + 'T00:00:00') - new Date(String(p.created_at).slice(0, 10) + 'T00:00:00')) / 86400000))
    .filter(d => d > 0 && d < 180)
    .sort((a, b) => a - b)
  if (!days.length) return null
  const m = Math.floor(days.length / 2)
  return days.length % 2 ? days[m] : Math.round((days[m - 1] + days[m]) / 2)
}

// Margin of a price against a costing's cost per piece.
export function priceCheck(price, costing) {
  const p = Number(price), c = Number(costing?.total_cost)
  if (!costing || !(c > 0)) return null
  if (!(p > 0)) return { cost: c, sale: Number(costing.sale_price) || null, margin: null, below: false }
  return { cost: c, sale: Number(costing.sale_price) || null, margin: Math.round(((p - c) / c) * 100), below: p < c }
}
