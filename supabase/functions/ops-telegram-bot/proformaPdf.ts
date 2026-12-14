// proformaPdf.ts — an order's proforma as a PDF, to send in the Telegram chat.
// Input is what accounts_erp.order_document_print returns: { invoice, items, party, business }.
// pdf-lib is passed in (index.ts imports it from npm), so this file has no imports and can be tested in Node.
// Standard PDF fonts can't draw ₹, so amounts are written as "Rs.".

const W = 595.28, H = 841.89, M = 40

// Only characters the standard fonts can draw (Latin-1); a few common ones are swapped.
function clean(s: unknown): string {
  return String(s ?? '')
    .replace(/₹/g, 'Rs.').replace(/[→⟶]/g, '->').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-').replace(/…/g, '...').replace(/·/g, '-').replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '')
}
const money = (n: unknown) => 'Rs. ' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const day = (d: unknown) => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : ''

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
function two(n: number): string { return n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : '') }
function three(n: number): string { const h = Math.floor(n / 100), r = n % 100; return [h ? ONES[h] + ' Hundred' : '', r ? two(r) : ''].filter(Boolean).join(' ') }
export function rupeesInWords(amount: number): string {
  let n = Math.round(Math.abs(Number(amount) || 0))
  if (!n) return 'Rupees Zero Only'
  const parts: string[] = []
  const crore = Math.floor(n / 1e7); n %= 1e7
  const lakh = Math.floor(n / 1e5); n %= 1e5
  const thousand = Math.floor(n / 1e3); n %= 1e3
  if (crore) parts.push(three(crore) + ' Crore')
  if (lakh) parts.push(two(lakh) + ' Lakh')
  if (thousand) parts.push(two(thousand) + ' Thousand')
  if (n) parts.push(three(n))
  return 'Rupees ' + parts.join(' ') + ' Only'
}

export async function buildProformaPdf(lib: any, data: any): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = lib
  const inv = data.invoice || {}, items = data.items || [], party = data.party || {}, biz = data.business || {}
  const doc = await PDFDocument.create()
  doc.setTitle(clean(`Proforma ${inv.invoice_number || ''}`))
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const ink = rgb(0.1, 0.1, 0.12), grey = rgb(0.42, 0.42, 0.46), line = rgb(0.82, 0.82, 0.85), band = rgb(0.95, 0.95, 0.96), accent = rgb(0.92, 0.35, 0.05)

  let page = doc.addPage([W, H]); let y = H - M
  const text = (s: unknown, x: number, yy: number, o: any = {}) => page.drawText(clean(s), { x, y: yy, size: o.size || 9, font: o.bold ? bold : font, color: o.color || ink })
  const width = (s: unknown, size = 9, b = false) => (b ? bold : font).widthOfTextAtSize(clean(s), size)
  const right = (s: unknown, xr: number, yy: number, o: any = {}) => text(s, xr - width(s, o.size || 9, o.bold), yy, o)
  const wrap = (s: unknown, maxW: number, size = 9, b = false): string[] => {
    const out: string[] = []
    for (const para of clean(s).split('\n')) {
      let cur = ''
      for (const w of para.split(/\s+/)) {
        const t = cur ? cur + ' ' + w : w
        if (width(t, size, b) <= maxW) cur = t
        else { if (cur) out.push(cur); cur = w }
      }
      out.push(cur)
    }
    return out
  }
  const hr = (yy: number) => page.drawLine({ start: { x: M, y: yy }, end: { x: W - M, y: yy }, thickness: 0.6, color: line })

  // ── header: you (left), document (right)
  text(biz.name || 'Needle Point', M, y - 14, { size: 16, bold: true })
  let ly = y - 30
  for (const l of [...wrap(biz.address, 300), biz.gstin ? `GSTIN: ${biz.gstin}` : '', [biz.phone, biz.email].filter(Boolean).join('  |  ')].filter(Boolean)) { text(l, M, ly, { color: grey }); ly -= 12 }
  right('PROFORMA INVOICE', W - M, y - 14, { size: 14, bold: true, color: accent })
  let ry = y - 32
  for (const [k, v] of [['No.', inv.invoice_number], ['Date', day(inv.issue_date)], ['Due', day(inv.due_date)], ['PO', inv.po_number && inv.po_number !== inv.invoice_number ? inv.po_number : '']] as [string, string][]) {
    if (!v) continue
    right(v, W - M, ry, { bold: true }); right(k, W - M - width(v, 9, true) - 8, ry, { color: grey }); ry -= 12
  }
  y = Math.min(ly, ry) - 8; hr(y); y -= 16

  // ── bill to
  text('BILL TO', M, y, { size: 8, bold: true, color: grey }); y -= 13
  text(party.name || '', M, y, { size: 11, bold: true }); y -= 13
  for (const l of [...wrap(party.address, 320), party.gstin ? `GSTIN: ${party.gstin}` : '', party.state ? `State: ${party.state}` : ''].filter(Boolean)) { text(l, M, y, { color: grey }); y -= 12 }
  y -= 8

  // ── items table
  const cols = [ // [title, x, width, align]
    ['#', M, 16, 'l'], ['Description', M + 18, 200, 'l'], ['HSN', M + 222, 40, 'l'], ['Qty', M + 300, 0, 'r'],
    ['Rate', M + 360, 0, 'r'], ['Taxable', M + 430, 0, 'r'], ['GST', M + 462, 0, 'r'], ['Amount', W - M, 0, 'r'],
  ] as [string, number, number, string][]
  const head = () => {
    page.drawRectangle({ x: M, y: y - 5, width: W - 2 * M, height: 18, color: band })
    for (const [t, x, , a] of cols) a === 'r' ? right(t, x, y, { size: 8, bold: true, color: grey }) : text(t, x, y, { size: 8, bold: true, color: grey })
    y -= 20
  }
  head()
  items.forEach((it: any, i: number) => {
    const desc = wrap(it.description, 200)
    const h = Math.max(1, desc.length) * 11 + 6
    if (y - h < 150) { page = doc.addPage([W, H]); y = H - M; head() }
    text(String(i + 1), M, y)
    desc.forEach((l, j) => text(l, M + 18, y - j * 11))
    text(it.hsn_code || '', M + 222, y)
    right(Number(it.quantity || 0).toLocaleString('en-IN'), M + 300, y)
    right(Number(it.unit_price || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 }), M + 360, y)
    right(Number(it.taxable_amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 }), M + 430, y)
    right(`${Number(it.tax_percent || 0)}%`, M + 462, y)
    right(Number(it.amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 }), W - M, y, { bold: true })
    y -= h; hr(y + 11)
  })

  // ── totals
  y -= 8
  const tot: [string, unknown, boolean?][] = [['Taxable value', inv.subtotal]]
  if (Number(inv.igst_amount) > 0) tot.push(['IGST', inv.igst_amount])
  else { tot.push(['CGST', inv.cgst_amount]); tot.push(['SGST', inv.sgst_amount]) }
  tot.push(['Total', inv.total, true])
  for (const [k, v, b] of tot) {
    if (b) { page.drawRectangle({ x: W - M - 200, y: y - 6, width: 200, height: 20, color: band }) }
    right(money(v), W - M - 4, y, { bold: !!b, size: b ? 11 : 9 }); text(k, W - M - 196, y, { bold: !!b, size: b ? 11 : 9, color: b ? ink : grey })
    y -= b ? 22 : 14
  }
  for (const l of wrap(rupeesInWords(Number(inv.total)), W - 2 * M, 9, true)) { text(l, M, y, { bold: true }); y -= 12 }
  y -= 6

  // ── notes + bank details
  const block = (title: string, lines: string[]) => {
    if (!lines.length) return
    if (y < 90) { page = doc.addPage([W, H]); y = H - M }
    text(title, M, y, { size: 8, bold: true, color: grey }); y -= 12
    for (const l of lines) { text(l, M, y); y -= 12 }
    y -= 6
  }
  block('NOTES', wrap(inv.notes, W - 2 * M).filter(Boolean))
  block('PAY TO', [biz.bank_name ? `Bank: ${biz.bank_name}` : '', biz.bank_account ? `A/c: ${biz.bank_account}` : '', biz.ifsc_code ? `IFSC: ${biz.ifsc_code}` : '', biz.upi_id ? `UPI: ${biz.upi_id}` : ''].filter(Boolean))

  // footer on every page
  for (const p of doc.getPages()) p.drawText(clean(`This is a proforma invoice, not a tax invoice.  ${biz.name || ''}`), { x: M, y: 24, size: 7.5, font, color: grey })
  return await doc.save()
}
