// costing.js — the three calculators from the old Costing app (Costing.py), same formulas.
// The numbers that app had fixed in its code (misc ₹60, packing ₹5, shipping ₹10, 25 working
// days, 30% / 35% margin, printing misc 10% + profit 20%, embroidery misc 5% + profit 25%) are
// now defaults you can change (Settings → ops_settings.costing_defaults) and per costing.

export const COSTING_DEFAULTS = {
  misc: 60, packing: 5, shipping: 10, working_days: 25,
  margin_bulk: 30, margin_low: 35,
  sp_misc_pct: 10, sp_profit_pct: 20,
  emb_misc_pct: 5, emb_profit_pct: 25,
}

const n = v => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
export const r2 = v => Math.round(n(v) * 100) / 100

// ── Garment costing sheet ─────────────────────────────────────────────────────
export const GARMENT_FIELDS = [
  ['zips', 'Zips'], ['washing', 'Washing'], ['buttons', 'Buttons'], ['eyelets', 'Eyelets'],
  ['drawstring', 'Draw string'], ['elastic', 'Elastic'], ['embroidery', 'Embroidery'], ['printing', 'Printing'],
]
export const GARMENT_LINES = [
  ['fabric', 'Fabric'], ['zips', 'Zips'], ['washing', 'Washing'], ['buttons', 'Buttons'], ['eyelets', 'Eyelets'],
  ['drawstring', 'Draw string'], ['elastic', 'Elastic'], ['stitching', 'Stitching'], ['misc', 'Misc'],
  ['embroidery', 'Embroidery'], ['printing', 'Printing'], ['packing', 'Packing'], ['shipping', 'Shipping'],
]

export function garmentInputs(d = COSTING_DEFAULTS) {
  return {
    fabric_rate: '', fabric_used: '', zips: '', washing: '', buttons: '', eyelets: '', drawstring: '', elastic: '',
    tailor_salary: '', pieces_per_day: '', embroidery: '', printing: '',
    misc: d.misc, packing: d.packing, shipping: d.shipping, working_days: d.working_days,
    order_type: 'bulk', margin_bulk: d.margin_bulk, margin_low: d.margin_low,
  }
}

export function calcGarment(i) {
  const fabric = n(i.fabric_rate) * n(i.fabric_used)                       // FabricCost = Fabric * FabricUsed
  const perDay = n(i.tailor_salary) / (n(i.working_days) || 25)             // PerDay = Tailor / 25
  const stitching = n(i.pieces_per_day) > 0 ? perDay / n(i.pieces_per_day) : 0
  const lines = {
    fabric, zips: n(i.zips), washing: n(i.washing), buttons: n(i.buttons), eyelets: n(i.eyelets),
    drawstring: n(i.drawstring), elastic: n(i.elastic), stitching, misc: n(i.misc),
    embroidery: n(i.embroidery), printing: n(i.printing), packing: n(i.packing), shipping: n(i.shipping),
  }
  const cost = Object.values(lines).reduce((s, v) => s + v, 0)
  const marginPct = i.order_type === 'bulk' ? n(i.margin_bulk) : n(i.margin_low)   // 1.30 bulk, 1.35 otherwise
  const sale = cost * (1 + marginPct / 100)
  return {
    lines: Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, r2(v)])),
    cost: r2(cost), sale: r2(sale), marginPct, profit: r2(sale - cost),
    warning: n(i.tailor_salary) > 0 && !(n(i.pieces_per_day) > 0) ? 'Pieces made per day must be more than 0 to work out stitching.' : null,
  }
}

// ── Screen printing ───────────────────────────────────────────────────────────
export function screenPrintInputs(d = COSTING_DEFAULTS) {
  return {
    operator_salary: 25000, working_days: d.working_days, screen_making: 500, ink_per_colour: 4, no_colours: 6,
    electricity_kwatt: 1, cost_per_kw: 12, no_pieces: 30, no_days: 2,
    misc_pct: d.sp_misc_pct, profit_pct: d.sp_profit_pct,
  }
}

export function calcScreenPrint(i) {
  const operatorPerDay = n(i.operator_salary) / (n(i.working_days) || 25)
  const electricityPerProduct = 1 / 60
  const colours = n(i.no_colours), pieces = n(i.no_pieces), days = n(i.no_days)
  const totalElectricity = n(i.electricity_kwatt) * colours * electricityPerProduct
  const electricityPerDesign = totalElectricity * colours
  const makingPerDesign = n(i.ink_per_colour) + electricityPerDesign
  const totalPrints = colours * pieces
  const jobWork = totalPrints * makingPerDesign
  const jobWorkWithMisc = jobWork + jobWork * (n(i.misc_pct) / 100)
  const perDay = jobWorkWithMisc + operatorPerDay
  const totalProject = days * perDay + n(i.screen_making)
  const profit = 1 + n(i.profit_pct) / 100
  const priceWithScreen = totalProject * profit
  const priceWithoutScreen = perDay * days * profit
  const perPiece = pieces > 0 ? priceWithoutScreen / pieces : 0
  return {
    operatorPerDay: r2(operatorPerDay), totalElectricity: r2(totalElectricity), electricityPerDesign: r2(electricityPerDesign),
    makingPerDesign: r2(makingPerDesign), totalPrints, jobWork: r2(jobWork), perDay: r2(perDay),
    totalProject: r2(totalProject), priceWithScreen: r2(priceWithScreen), priceWithoutScreen: r2(priceWithoutScreen),
    perPiece: r2(perPiece),
  }
}

// ── Embroidery ────────────────────────────────────────────────────────────────
export function embroideryInputs(d = COSTING_DEFAULTS) {
  return {
    no_stitches: 15000, rate_per_min: 1800, reel_length: 100, reel_cost: 30,
    unit_cost: 12, machine_kwatt: 2, operator_salary: 25000,
    misc_pct: d.emb_misc_pct, profit_pct: d.emb_profit_pct,
  }
}

export function calcEmbroidery(i) {
  const time = n(i.rate_per_min) > 0 ? n(i.no_stitches) / n(i.rate_per_min) : 0          // minutes per design
  const threadLength = n(i.no_stitches) / 800                                            // metres
  const costPerMeter = n(i.reel_length) > 0 ? n(i.reel_cost) / n(i.reel_length) : 0
  const threadCost = threadLength * costPerMeter
  const electricityPerMinute = (n(i.unit_cost) / 60) * n(i.machine_kwatt)
  const operatorPerMinute = n(i.operator_salary) / (6 * 60 * 24)                          // as in the old app
  const operatorPerDesign = time * operatorPerMinute
  const beforeMisc = electricityPerMinute + threadCost + operatorPerDesign                // as in the old app
  const withMisc = beforeMisc + beforeMisc * (n(i.misc_pct) / 100)
  const finalPrice = withMisc * (1 + n(i.profit_pct) / 100)
  return {
    time: r2(time), threadLength: r2(threadLength), costPerMeter: r2(costPerMeter), threadCost: r2(threadCost),
    electricityPerMinute: Math.round(electricityPerMinute * 10000) / 10000, operatorPerMinute: Math.round(operatorPerMinute * 10000) / 10000,
    operatorPerDesign: r2(operatorPerDesign), beforeMisc: r2(beforeMisc), withMisc: r2(withMisc), finalPrice: r2(finalPrice),
  }
}

// ── Comparing a costing with what an order is charged ─────────────────────────
// price: the order's price per piece; qty: pieces in the order
export function marginOnOrder(costing, price, qty) {
  const cost = n(costing?.total_cost), p = n(price), q = n(qty)
  if (!costing || !(p > 0)) return null
  const perPiece = p - cost
  return { cost: r2(cost), price: r2(p), perPiece: r2(perPiece), pct: cost > 0 ? r2((perPiece / cost) * 100) : null,
    total: q > 0 ? r2(perPiece * q) : null, sale: r2(costing.sale_price) }
}
