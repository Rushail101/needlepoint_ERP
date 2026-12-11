// Reading payment screenshots (ICICI BizPay, GPay, PhonePe, Paytm, bank apps)
// and guessing an expense category from what was typed.
// The OCR itself happens in index.ts (OCR.space); this file only reads its text.

export const EXPENSE_CATEGORIES = [
  'Raw Materials', 'Job work', 'Wages & Salaries', 'Rent', 'Utilities', 'Shipping & Freight',
  'Marketing', 'Software', 'Travel', 'Printing & Packaging', 'Equipment', 'Miscellaneous',
];
export const CAT_ICON: Record<string, string> = {
  'Raw Materials': '🧶', 'Job work': '🧵', 'Wages & Salaries': '👷', 'Rent': '🏠', 'Utilities': '💡',
  'Shipping & Freight': '🚚', 'Marketing': '📣', 'Software': '💻', 'Travel': '🛺',
  'Printing & Packaging': '📦', 'Equipment': '🛠️', 'Miscellaneous': '🧾',
};

// words people type → category (Hindi/Hinglish included)
const CAT_WORDS: [RegExp, string][] = [
  [/\b(fabric|kapda|kapde|cloth|thaan|than|yarn|thread|dhaga|dhage|button|buttons|zip|zips|zipper|chain|elastic|lace|interlining|fusing|rib|trims?|velcro|drawcord|eyelets?|rivets?|label|labels|lining|canvas|denim|fleece|terry|cotton|poly(ester)?|lycra|dye|dyes)\b/, 'Raw Materials'],
  [/\b(embroidery|embroider|emb|printing|print|screen ?print|dtf|dtg|sublimation|washing|wash|dyeing|kaaj|kaj|button ?hole|press|ironing|job ?work|jobwork|fusing work|cutting job|stitching job|fabricator|tailor bill)\b/, 'Job work'],
  [/\b(salary|salaries|wage|wages|advance|adv|labour|labor|karigar|helper|overtime|ot|bonus|tankha|tankhwa)\b/, 'Wages & Salaries'],
  [/\b(rent|kiraya|lease)\b/, 'Rent'],
  [/\b(electricity|bijli|light bill|power|bses|water|pani|internet|wifi|broadband|airtel|jio|recharge|phone bill|mobile bill|gas)\b/, 'Utilities'],
  [/\b(courier|delhivery|dtdc|bluedart|blue dart|shiprocket|porter|tempo|loading|unloading|freight|transport|transporter|cargo|parcel|shipping|e ?way|dispatch|godown)\b/, 'Shipping & Freight'],
  [/\b(ads?|instagram|insta|facebook|meta|google ads|marketing|influencer|photoshoot|shoot|model|catalogue|catalog)\b/, 'Marketing'],
  [/\b(software|subscription|app|domain|hosting|tally|zoho|canva|shopify|supabase|google workspace)\b/, 'Software'],
  [/\b(auto|rickshaw|uber|ola|rapido|cab|taxi|metro|petrol|diesel|fuel|toll|parking|travel|train|flight|bus|hotel)\b/, 'Travel'],
  [/\b(packing|packaging|poly ?bags?|polybag|carton|cartons|box|boxes|tape|tags?|hang ?tags?|barcode|stickers?|printout|xerox|photocopy|bags?)\b/, 'Printing & Packaging'],
  [/\b(machine|machines|motor|needle|needles|repair|repairing|mechanic|spare|spares|scissors?|iron|table|chair|fan|cooler|ac|tools?|equipment)\b/, 'Equipment'],
  [/\b(tea|chai|snacks?|food|lunch|dinner|nashta|water bottle|biscuits?|sweets?|mithai|cleaning|safai|stationery|pen|misc)\b/, 'Miscellaneous'],
];

export function guessCategory(text: string): string | null {
  const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ') + ' ';
  for (const [re, cat] of CAT_WORDS) if (re.test(t)) return cat;
  return null;
}

// ── amounts ──
export function parseAmount(s: string): number | null {
  const m = String(s || '').replace(/[₹,\s]|rs\.?|inr/gi, '').match(/^(\d+(?:\.\d{1,2})?)(k)?$/i);
  if (!m) return null;
  const n = Number(m[1]) * (m[2] ? 1000 : 1);
  return n > 0 && n < 1e8 ? Math.round(n * 100) / 100 : null;
}

// "paid 500 thread for cayani", "exp 1,200 courier", "cash 200 chai", "₹450 auto", "spent 2k fabric"
const TYPED_RE = /^\/?(?:exp|expense|expenses|paid|pay|spent|spend|kharcha|kharch|cash|upi|₹|rs\.?|inr)\s*:?\s*(₹|rs\.?\s*)?([\d,]+(?:\.\d{1,2})?k?)\b\s*(?:rs\.?|rupees|₹)?\s*(.*)$/i;
export function parseTypedExpense(text: string) {
  const t = String(text || '').trim();
  const m = t.match(TYPED_RE);
  if (!m) return null;
  const amount = parseAmount(m[2]);
  if (amount == null) return null;
  const lower = t.toLowerCase();
  let note = m[3].trim().replace(/^(for|on|to|-|:)\s+/i, '').trim();
  // No screenshot usually means petty cash; say upi/gpay/bank etc. for a bank payment.
  const method: 'Cash' | 'UPI' = /\b(upi|gpay|phonepe|paytm|bank|neft|imps|rtgs|online|bizpay|icici)\b/.test(lower) ? 'UPI' : 'Cash';
  note = note.replace(/\b(in |by |via |through )?(cash|nakad|naqad|upi|gpay|phonepe|paytm|bank|neft|imps|rtgs|online|bizpay|icici)\b/ig, '').replace(/\s{2,}/g, ' ').trim();
  return { amount, note, method };
}

// ── screenshot text → payment details ──
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');

function findDate(text: string, today: Date): string | null {
  const t = text.toLowerCase();
  let m, d = 0, mo = 0, y = 0;
  if ((m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-\/.,]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-\/.,']*(\d{2,4})?/))) { d = +m[1]; mo = MONTHS.indexOf(m[2]) + 1; y = m[3] ? +m[3] : 0; }
  else if ((m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s.]*(\d{1,2})(?:st|nd|rd|th)?,?[\s']*(\d{2,4})?/))) { mo = MONTHS.indexOf(m[1]) + 1; d = +m[2]; y = m[3] ? +m[3] : 0; }
  else if ((m = t.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = t.match(/\b(20\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})\b/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  if (!d || !mo || mo > 12 || d > 31) return null;
  if (y && y < 100) y += 2000;
  if (!y) { y = today.getFullYear(); if (new Date(y, mo - 1, d) > today) y--; }
  const r = new Date(y, mo - 1, d);
  if (r.getMonth() !== mo - 1 || r > new Date(today.getTime() + 86400000) || y < today.getFullYear() - 1) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

const REF_LABEL = /(utr|rrn|upi\s*ref(?:erence)?|ref(?:erence)?\.?\s*(?:no|number|id)?|transaction\s*(?:id|ref(?:erence)?|no)|txn\s*(?:id|no)?|bank\s*ref(?:erence)?\s*(?:no)?|order\s*id|payment\s*id)\s*[:.#\-]?\s*(?:no\.?|number)?\s*[:.#\-]?\s*/i;

function findRef(lines: string[]): string | null {
  // UTR / RRN first (what the bank statement shows), then any other transaction id
  for (const strong of [true, false]) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(REF_LABEL);
      if (!m || (strong && !/utr|rrn|upi\s*ref|bank\s*ref/i.test(m[1]))) continue;
      const after = lines[i].slice((m.index || 0) + m[0].length) + ' ' + (lines[i + 1] || '');
      const v = after.match(/\b([A-Z0-9]{10,24})\b/i);
      if (v && /\d{6,}/.test(v[1])) return v[1].toUpperCase();
    }
  }
  const twelve = lines.join(' ').match(/\b(\d{12})\b/);   // UPI RRN is 12 digits
  return twelve ? twelve[1] : null;
}

const NAME_LABEL = /^(?:paid\s+to|payment\s+to|sent\s+to|transferred\s+to|transfer\s+to|to|payee(?:\s+name)?|beneficiary(?:\s+name)?|merchant(?:\s+name)?|receiver(?:\s+name)?|recipient|name)\b\s*[:\-]?\s*/i;
const NOT_NAME = /(upi|@|bank|a\/c|account|ifsc|xx|\d{4,}|successful|success|completed|paid|amount|debited|transaction|ref|utr|date|time|share|done|from|status|mode|remarks?)/i;

function findPayee(lines: string[]): string | null {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(NAME_LABEL);
    if (!m) continue;
    const same = lines[i].slice(m[0].length).trim();
    const cands = [same, lines[i + 1] || '', lines[i + 2] || ''].map(s => s.trim()).filter(Boolean);
    for (const c of cands) {
      const clean = c.replace(/[^A-Za-z0-9 &.'()\-]/g, ' ').replace(/\s{2,}/g, ' ').trim();
      if (clean.length >= 3 && /[a-z]{2}/i.test(clean) && !NOT_NAME.test(clean)) return titleCase(clean).slice(0, 60);
    }
  }
  // "Paid to Ramesh Kumar" inside a longer line
  const all = lines.join('\n');
  const m = all.match(/(?:paid|sent|transferred)\s+to\s+([A-Za-z][A-Za-z .&'\-]{2,40})/i);
  if (m && !NOT_NAME.test(m[1])) return titleCase(m[1].trim());
  // labels too faint to read: the payee is usually the name in capitals (ICICI BizPay, PhonePe)
  const caps = lines.find(l => /^[A-Z][A-Z .&'\-]{2,50}$/.test(l) && l.trim().split(/\s+/).length <= 6 && !/\b(UPI|ICICI|BANK|PAYMENT|SUCCESS|PAID|POWERED|NPCI|BHIM)\b/.test(l));
  return caps ? titleCase(caps.trim()) : null;
}

// What the payer typed when paying ("sunil adv"): ICICI BizPay shows it as Remarks under "Payment from".
const JUNK = /pdf|back to home|another payment|powered|share|download|@|\d{6,}|successful|unified/i;
function findRemarks(lines: string[], payee: string | null): string | null {
  const ok = (v: string) => { const c = v.replace(/[^A-Za-z0-9 &.,'\/\-]/g, ' ').replace(/\s{2,}/g, ' ').trim(); return c.length >= 2 && /[a-z]{2}/i.test(c) && c.length <= 80 && !JUNK.test(v) && c.toLowerCase() !== (payee || '').toLowerCase() ? c : null; };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(?:remarks?|note|message|purpose|description|comment)\b\s*[:\-]?\s*(.*)$/i);
    if (m) { const v = ok(m[1]) || (lines[i + 1] && !/^(payment|amount|paid|to|from)\b/i.test(lines[i + 1]) ? ok(lines[i + 1]) : null); if (v) return v; }
  }
  // no label read: the line after our own account (…ibz@icici / Payment from) is the remark
  let own = lines.findIndex(l => /@icici\b/i.test(l));
  if (own < 0) own = lines.findIndex(l => /payment from/i.test(l));
  if (own >= 0) for (const l of lines.slice(own + 1, own + 3)) { if (/^remarks?$/i.test(l.trim())) continue; const v = ok(l.replace(/^remarks?\s*[:\-]?\s*/i, '')); if (v) return v; }
  return null;
}
const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());

function findAmount(lines: string[]): number | null {
  const scored: { n: number; score: number }[] = [];
  lines.forEach((ln, i) => {
    const l = ln.trim();
    // ₹ 5,000.00 / Rs. 5000 / INR 5,000
    let m = l.match(/(?:₹|rs\.?|inr)\s?([\d,]+(?:\.\d{1,2})?)/i);
    if (m) { const n = parseAmount(m[1]); if (n) scored.push({ n, score: 10 + (/amount|paid|debited|total/i.test(l + (lines[i - 1] || '')) ? 3 : 0) }); }
    // a line that is only an amount, maybe with ₹ misread as Z, R, ?, % or *: "Z5,000" "%500.00" "5,000.00"
    m = l.match(/^[^\w\d]?\s?[zr?%=*]?\s?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+\.\d{2}|\d{1,7})$/i);
    if (m && !/^\d{8,}$/.test(l)) {
      const n = parseAmount(m[1]);
      if (n) scored.push({ n, score: (/[,.]/.test(m[1]) ? 6 : 3) + (/amount|paid|debited/i.test(lines[i - 1] || '') ? 4 : 0) - (/^[\d]{1,2}$/.test(m[1]) ? 3 : 0) });
    }
    // "Amount: 5,000" / "Amount Paid 5000"
    m = l.match(/amount(?:\s*paid|\s*debited)?\s*[:\-]?\s*(?:₹|rs\.?|inr)?\s?([\d,]+(?:\.\d{1,2})?)/i);
    if (m) { const n = parseAmount(m[1]); if (n) scored.push({ n, score: 12 }); }
  });
  if (!scored.length) return null;
  scored.sort((a, z) => z.score - a.score);
  return scored[0].n;
}

export type Receipt = { amount: number | null; payee: string | null; ref: string | null; date: string | null; remarks: string | null; failed: boolean; received: boolean; text: string };

export function readReceipt(text: string, today: Date): Receipt {
  const clean = String(text || '').replace(/\r/g, '');
  const lines = clean.split('\n').map(s => s.trim()).filter(Boolean);
  const low = clean.toLowerCase();
  const payee = findPayee(lines);
  return {
    amount: findAmount(lines),
    payee,
    ref: findRef(lines),
    date: findDate(clean, today),
    remarks: findRemarks(lines, payee),
    failed: /\b(failed|failure|declined|unsuccessful|reversed|pending)\b/.test(low) && !/\b(successful|success|completed)\b/.test(low),
    received: /\b(received from|money received|credited to your|payment received)\b/.test(low),
    text: clean.slice(0, 2000),
  };
}
