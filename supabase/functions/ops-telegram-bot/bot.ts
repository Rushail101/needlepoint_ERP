// Needle Point Telegram bot — conversation logic.
//
// Everything works by tapping buttons or typing short messages like
// "cayani tee 40 stitched", "kite hats sent to embroidery", "urban jacket
// dispatched m30 l20". No order numbers needed: orders are found by brand +
// garment name, or picked from buttons (most recently worked-on first).
//
// ctx.db  = supabase-js client on schema `ops` (service role)
// ctx.acc = supabase-js client on schema `accounts_erp` (service role)
// ctx.tg(method, body) calls the Telegram Bot API; ctx.alert(text) posts to the team group.
// ctx.download(file_id) → { bytes, path };  ctx.ocr(bytes, filename) → screenshot text or null.
import { EXPENSE_CATEGORIES, CAT_ICON, guessCategory, parseTypedExpense, readReceipt } from './expense.ts';
import { buildProformaPdf } from './proformaPdf.ts';

// A size spread from past orders, and splitting a total by it (same rule as the app's New order).
const SIZE_RANK = ['XXS', 'XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', '5XL'];
const srank = (l: string) => { const i = SIZE_RANK.indexOf(l.toUpperCase()); return i < 0 ? 99 : i; };
export function ratioOf(rows: any[] = []): Record<string, number> {
  const r: Record<string, number> = {};
  for (const x of rows) { const l = String(x.size_label || '').trim().toUpperCase(), q = Number(x.quantity) || 0; if (l && l !== 'MIXED' && l !== 'FREE' && q > 0) r[l] = (r[l] || 0) + q; }
  return r;
}
export function splitTotal(total: number, ratio: Record<string, number>): Record<string, number> {
  const labels = Object.keys(ratio || {}).filter(k => ratio[k] > 0).sort((a, z) => srank(a) - srank(z) || a.localeCompare(z));
  const sum = labels.reduce((s, k) => s + ratio[k], 0), t = Math.round(total);
  if (!sum || !t) return {};
  const out = labels.map(k => { const e = t * ratio[k] / sum; return { k, q: Math.floor(e), rem: e - Math.floor(e) }; });
  let left = t - out.reduce((s, x) => s + x.q, 0);
  [...out].sort((a, z) => z.rem - a.rem).forEach(x => { if (left > 0) { x.q++; left--; } });
  return Object.fromEntries(out.filter(x => x.q > 0).map(x => [x.k, x.q]));
}
const ratioText = (r: Record<string, number>) => Object.keys(r).sort((a, z) => srank(a) - srank(z)).join(' · ');


// ── shared tables (same as the app) ───────────────────────────────────────
export const WORK_TYPES = [
  ['cutting', 'Cutting', '✂️'], ['screen_printing', 'Screen printing', '🖨️'], ['embroidery', 'Embroidery', '🧵'],
  ['stitching', 'Stitching', '🪡'], ['qc', 'QC check', '🔍'], ['packing', 'Packing', '📦'],
  ['alteration', 'Alteration / rework', '🔧'], ['sampling', 'Sampling', '🧪'], ['other', 'Other', '📌'],
] as const;
const WORK_LABEL: Record<string, string> = Object.fromEntries(WORK_TYPES.map(w => [w[0], w[1]]));
export const STAGES = [['cutting', 'Cutting'], ['printing_embroidery', 'Printing/Embroidery'], ['stitching', 'Stitching'], ['qc', 'QC'], ['packed', 'Packed']] as const;
const STAGE_LABEL: Record<string, string> = Object.fromEntries(STAGES.map(s => [s[0], s[1]]));
const REJECT_REASONS = ['Stitching defect', 'Print / embroidery defect', 'Measurement off', 'Fabric fault', 'Stain / dirty', 'Wrong colour / trim', 'Other'];

// ── words people actually type ────────────────────────────────────────────
const WORK_WORDS: Record<string, string> = {
  cut: 'cutting', cutting: 'cutting', cuts: 'cutting',
  print: 'screen_printing', printing: 'screen_printing', printed: 'screen_printing', screen: 'screen_printing',
  emb: 'embroidery', embroidery: 'embroidery', embroidered: 'embroidery', embroid: 'embroidery', embro: 'embroidery',
  stitch: 'stitching', stitched: 'stitching', stitching: 'stitching', sewn: 'stitching', sewing: 'stitching', silai: 'stitching',
  qc: 'qc', check: 'qc', checked: 'qc', checking: 'qc',
  pack: 'packing', packed: 'packing', packing: 'packing',
  alter: 'alteration', alteration: 'alteration', rework: 'alteration', repair: 'alteration',
  sample: 'sampling', sampling: 'sampling',
};
const STAGE_WORDS: Record<string, string> = {
  cut: 'cutting', cutting: 'cutting',
  print: 'printing_embroidery', printing: 'printing_embroidery', screen: 'printing_embroidery', emb: 'printing_embroidery', embroidery: 'printing_embroidery', embro: 'printing_embroidery',
  stitch: 'stitching', stitching: 'stitching', silai: 'stitching',
  qc: 'qc', check: 'qc', checking: 'qc',
  packed: 'packed', pack: 'packed', packing: 'packed', ready: 'packed',
};
const DISPATCH_WORDS = new Set(['dispatch', 'dispatched', 'shipped', 'ship', 'delivered', 'deliver', 'delivery', 'sent', 'send', 'out']);
const MOVE_WORDS = new Set(['move', 'moved', 'moving', 'stage', 'to', 'into', 'now', 'gone', 'went', 'sent', 'send']);
const STOP = new Set(['pcs', 'pc', 'piece', 'pieces', 'nos', 'no', 'done', 'today', 'of', 'the', 'for', 'and', 'in', 'on', 'by', 'more',
  'qty', 'units', 'unit', 'from', 'we', 'have', 'has', 'been', 'is', 'are', 'a', 'an', 'total', 'order', 'orders', 'got', 'get',
  'please', 'pls', 'ok', 'okay', 'it', 'its', 'with', 'size', 'sizes', 'at', 'all', 'po', 'complete', 'completed', 'finished', 'only']);
const SIZE_RE = /^(xxs|xs|s|m|l|xl|xxl|xxxl|2xl|3xl|4xl|5xl|free|fs)$/;

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inr = (n: unknown) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
const normSize = (s: string) => { const u = s.toUpperCase(); return u === 'FS' ? 'FREE' : u; };
const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', 'XXXL', '3XL', '4XL', '5XL', 'FREE'];
export const sortSizes = (keys: string[]) => [...keys].sort((a, z) => {
  const ia = SIZE_ORDER.indexOf(a.toUpperCase()), iz = SIZE_ORDER.indexOf(z.toUpperCase());
  if (ia >= 0 && iz >= 0) return ia - iz; if (ia >= 0) return -1; if (iz >= 0) return 1;
  return a.localeCompare(z, undefined, { numeric: true });
});
const sizeEntries = (m: Record<string, number>) => sortSizes(Object.keys(m || {})).map(k => [k, m[k]] as [string, number]);
const words = (s: unknown) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// ── message parsing ───────────────────────────────────────────────────────
export function parseText(text: string) {
  const raw = String(text || '').toLowerCase().replace(/[,;]+/g, ' ');
  const toks = raw.split(/\s+/).filter(Boolean).map(t => t.replace(/[^a-z0-9:\-=]/g, '')).filter(Boolean);
  const sizes: Record<string, number> = {};
  const nums: number[] = [];
  const rest: string[] = [];
  let work: string | null = null, stage: string | null = null, dispatch = false, move = false, rejected: number | null = null, loneSize: string | null = null;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    let m;
    if ((m = t.match(/^([a-z0-9]+?)[:\-=]?(\d+)$/)) && SIZE_RE.test(m[1])) { sizes[normSize(m[1])] = (sizes[normSize(m[1])] || 0) + Number(m[2]); continue; }   // m30 m:30 m-30
    if ((m = t.match(/^(\d+)[:\-=]?([a-z0-9]+)$/)) && SIZE_RE.test(m[2]) && !/^\d+$/.test(m[2])) { sizes[normSize(m[2])] = (sizes[normSize(m[2])] || 0) + Number(m[1]); continue; } // 30m
    if (SIZE_RE.test(t) && /^\d+$/.test(toks[i + 1] || '')) { sizes[normSize(t)] = (sizes[normSize(t)] || 0) + Number(toks[i + 1]); i++; continue; } // m 30
    if (/^(rej|reject|rejected|rejects|defect|defects)$/.test(t) && /^\d+$/.test(toks[i + 1] || '')) { rejected = Number(toks[i + 1]); i++; continue; }
    if (/^\d+$/.test(t)) {
      // 5 rejected  (but in 45 rejected 5, the 5 after is the rejected count)
      if (/^(rej|reject|rejected|rejects|defect|defects)$/.test(toks[i + 1] || '') && !/^\d+$/.test(toks[i + 2] || '')) { rejected = Number(t); i++; continue; }
      nums.push(Number(t)); continue;
    }
    if (SIZE_RE.test(t)) { loneSize = normSize(t); continue; }   // e.g. 40 m
    const bare = t.replace(/[^a-z0-9]/g, '');
    if (!bare) continue;
    if (DISPATCH_WORDS.has(bare)) { dispatch = true; if (bare === 'sent' || bare === 'send') move = true; continue; }
    if (MOVE_WORDS.has(bare)) { move = true; continue; }
    let used = false;
    if (WORK_WORDS[bare]) { work = work || WORK_WORDS[bare]; used = true; }
    if (STAGE_WORDS[bare]) { stage = STAGE_WORDS[bare]; used = true; }
    if (used) continue;
    if (STOP.has(bare)) continue;
    rest.push(bare);
  }
  if (loneSize && !Object.keys(sizes).length && nums.length) sizes[loneSize] = nums.shift() as number;
  const sizeTotal = Object.values(sizes).reduce((a, b) => a + b, 0);
  const qty = sizeTotal || (nums.length ? nums[0] : null);
  // what does the person want?
  let intent: 'log' | 'dispatch' | 'stage' | 'order' | 'menu' | null = null;
  if (/^\/?(new\s*order|add\s*order|order)\b/.test(raw.trim())) intent = 'order';
  else if (/^\/?(menu|start|help|hi|hello|hey)\b/.test(raw.trim())) intent = 'menu';
  else if (dispatch && !(move && stage) && !work) intent = 'dispatch';
  else if (dispatch && !stage && !work) intent = 'dispatch';
  else if (stage && qty == null && (move || !work || ['packed', 'ready'].some(w => raw.includes(w)))) intent = 'stage';
  else if (work || qty != null) intent = 'log';
  else if (stage) intent = 'stage';
  return { intent, work, stage, sizes: sizeTotal ? sizes : null, qty, rejected, terms: rest };
}

// Score garments against the words someone typed (brand, garment name, style, PO).
export function matchProducts(products: any[], terms: string[]) {
  if (!terms.length) return [];
  const scored = products.map(p => {
    const hay = [...words(p.brand_name), ...words(p.name), ...words(p.style_code), ...words(p.po_number)];
    let score = 0;
    for (const t of terms) {
      if (hay.some(h => h === t || (t.length >= 2 && h.startsWith(t)) || (h.length >= 3 && t.startsWith(h)))) score++;
    }
    return { p, score };
  }).filter(x => x.score > 0);
  if (!scored.length) return [];
  const best = Math.max(...scored.map(x => x.score));
  return scored.filter(x => x.score === best).map(x => x.p);
}

export function parseSizeList(text: string): Record<string, number> | null {
  const p = parseText(text);
  if (p.sizes) return p.sizes;
  const n = String(text).trim().match(/^(\d+)$/);
  return n ? { FREE: Number(n[1]) } : null;
}

export function parseDate(text: string, today: Date): string | null {
  const t = String(text || '').trim().toLowerCase();
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  let d: number | null = null, m: number | null = null, y: number | null = null, x;
  if ((x = t.match(/^(?:in\s*)?(\d{1,3})\s*(?:d|day|days)$/))) { const r = new Date(today); r.setDate(r.getDate() + +x[1]); return iso(r); }
  if ((x = t.match(/^(\d{1,2})[\/\-. ](\d{1,2})(?:[\/\-. ](\d{2,4}))?$/))) { d = +x[1]; m = +x[2]; y = x[3] ? +x[3] : null; }
  else if ((x = t.match(/^(\d{1,2})\s*([a-z]{3})[a-z]*\s*(\d{2,4})?$/))) { d = +x[1]; m = months.indexOf(x[2]) + 1; y = x[3] ? +x[3] : null; }
  else if ((x = t.match(/^([a-z]{3})[a-z]*\s*(\d{1,2})(?:\s+(\d{2,4}))?$/))) { m = months.indexOf(x[1]) + 1; d = +x[2]; y = x[3] ? +x[3] : null; }
  if (!d || !m || m < 1 || m > 12 || d > 31) return null;
  if (y != null && y < 100) y += 2000;
  let r = new Date(y ?? today.getFullYear(), m - 1, d);
  if (y == null && r < new Date(today.getFullYear(), today.getMonth(), today.getDate())) r = new Date(today.getFullYear() + 1, m - 1, d);
  if (r.getDate() !== d || r.getMonth() !== m - 1) return null;   // e.g. 31 Feb
  return iso(r);
}
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const inr2 = (n: unknown) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
// dates for expenses are in the past: "8 dec" in January means last December
export function parsePastDate(text: string, today: Date): string | null {
  const t = String(text || '').trim().toLowerCase();
  const back = (n: number) => { const r = new Date(today); r.setDate(r.getDate() - n); return iso(r); };
  if (/^(today|aaj)$/.test(t)) return back(0);
  if (/^(yesterday|kal)$/.test(t)) return back(1);
  if (/^(day before yesterday|parso|parson)$/.test(t)) return back(2);
  const x = t.match(/^(\d{1,2})\s*(?:d|day|days)\s*ago$/); if (x) return back(+x[1]);
  const d = parseDate(t, today);
  if (!d) return null;
  const r = new Date(d + 'T00:00:00');
  const hasYear = /^\d{1,2}\D+\d{1,2}\D+\d{2,4}$|^\d{1,2}\s*[a-z]+\s*\d{2,4}$|^[a-z]+\s*\d{1,2}\s+\d{2,4}$/.test(t);
  if (r > today && !hasYear) r.setFullYear(r.getFullYear() - 1);
  return r > today ? null : iso(r);
}
const STAGE_WORD: Record<string, string> = { cutting: 'Cutting', printing_embroidery: 'Print/Emb', stitching: 'Stitching', qc: 'QC', packed: 'Packed' };
const WORK_TYPE_WORD: Record<string, string> = { cutting: 'Cutting', screen_printing: 'Printing', embroidery: 'Embroidery', stitching: 'Stitching', qc: 'QC', packing: 'Packing', alteration: 'Alteration', sampling: 'Sampling', finishing: 'Finishing', other: 'Other' };
const QUICK_CATS = ['Raw Materials', 'Job work', 'Shipping & Freight', 'Travel', 'Printing & Packaging', 'Wages & Salaries'];
const fmtDay = (s: string) => new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

export function suggestedStage(stage: string, sizes: any[], logs: any[]) {
  const order = STAGES.map(s => s[0] as string);
  const ordered = sizes.reduce((s, x) => s + (Number(x.quantity) || 0), 0);
  const sum = (t: string) => logs.filter(l => l.work_type === t).reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  let target = 'cutting';
  if (sum('screen_printing') + sum('embroidery') > 0) target = 'printing_embroidery';
  if (sum('stitching') > 0) target = 'stitching';
  if (ordered > 0 && sum('stitching') >= ordered) target = 'qc';
  if (ordered > 0 && sum('packing') >= ordered) target = 'packed';
  return order.indexOf(target) > order.indexOf(stage || 'cutting') ? target : null;
}

// ── the bot ───────────────────────────────────────────────────────────────
type Btn = { text: string; callback_data: string };
const rows = (btns: Btn[], per = 2) => { const out: Btn[][] = []; for (let i = 0; i < btns.length; i += per) out.push(btns.slice(i, i + per)); return out; };
const b = (text: string, data: string): Btn => ({ text, callback_data: data });
const PAGE = 8;

export async function handleUpdate(update: any, ctx: any) {
  const msg = update.message || update.edited_message;
  const cb = update.callback_query;
  const from = (cb || msg)?.from;
  const chatId = cb ? cb.message?.chat?.id : msg?.chat?.id;
  if (!from || chatId == null) return;
  const bot = new Bot(ctx, chatId, from);
  try {
    if (cb) {
      await ctx.tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      if (cb.message?.message_id) await ctx.tg('editMessageReplyMarkup', { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      await bot.onButton(String(cb.data || ''));
    } else if (typeof msg?.text === 'string') {
      await bot.onText(msg.text.trim());
    } else if (msg && (msg.photo || msg.document) && msg.chat?.type === 'private') {
      await bot.onMedia(msg);
    } else if (msg) {
      await bot.say('I can read text and buttons. Type <b>menu</b> to start.');
    }
  } catch (e: any) {
    console.error(e);
    await bot.say(`⚠️ Something went wrong: ${esc(e?.message || e)}\nType <b>menu</b> to start again.`);
  }
}

// Called by the 10 am / 6 pm schedule (index.ts): the morning brief or the evening close,
// sent privately to every connected admin (you and your partners).
export async function runScheduled(job: string, ctx: any) {
  const { data: admins } = await ctx.db.from('telegram_users').select('tg_user_id, name, role').eq('role', 'admin').eq('active', true);
  const sent: any[] = [];
  for (const a of admins || []) {
    const bot = new Bot(ctx, Number(a.tg_user_id), { id: Number(a.tg_user_id), first_name: a.name });
    try {
      if (!(await bot.auth())) continue;
      if (job === 'brief') await bot.sendBrief(); else if (job === 'close') await bot.sendClose();
      sent.push(a.name);
    } catch (e) { console.error('scheduled', job, a.name, e); }
  }
  return { job, sent };
}

class Bot {
  ctx: any; chatId: number; from: any; key: string; user: any = null; st: any = {};
  constructor(ctx: any, chatId: number, from: any) { this.ctx = ctx; this.chatId = chatId; this.from = from; this.key = `${chatId}:${from.id}`; }
  get db() { return this.ctx.db; }
  now() { return this.ctx.now ? this.ctx.now() : new Date(); }

  async say(text: string, buttons?: Btn[][]) {
    return this.ctx.tg('sendMessage', { chat_id: this.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  }
  async alert(text: string) { try { await this.ctx.alert?.(text); } catch (_) { /* alerts are best-effort */ } }
  async load() { const { data } = await this.db.from('telegram_chats').select('state').eq('chat_key', this.key).maybeSingle(); this.st = data?.state || {}; }
  async save() { await this.db.from('telegram_chats').upsert({ chat_key: this.key, state: this.st, updated_at: new Date().toISOString() }); }
  async reset() { this.st = {}; await this.save(); }

  async auth() {
    const { data: u } = await this.db.from('telegram_users').select('*').eq('tg_user_id', this.from.id).eq('active', true).maybeSingle();
    if (!u) return false;
    if (u.access_pin_id) {
      const { data: pin } = await this.db.from('access_pins').select('active,name,role,employee_id').eq('id', u.access_pin_id).maybeSingle();
      if (!pin || pin.active === false) return false;
    }
    this.user = u;
    return true;
  }
  isStaff() { return ['admin', 'manager'].includes(this.user?.role); }

  // ── entry points ──
  async onText(text: string) {
    const link = text.match(/^\/(?:start|link)(?:@\w+)?\s+(\d{6})\b/);
    if (link) return this.linkAccount(link[1]);
    if (!(await this.auth())) {
      return this.say('👋 Hi! This bot is for the Needle Point team.\nTo connect: open the Needle Point app → <b>📲 Telegram</b> → <b>Connect</b>, then send the code here.');
    }
    await this.load();
    const lower = text.toLowerCase().replace(/^\//, '').replace(/@\w+$/, '');
    if (/^(cancel|stop|exit|quit|x)$/.test(lower)) { await this.reset(); return this.say('Cancelled.', this.menuButtons()); }
    if (this.st.await) return this.onTyped(text);
    if (this.st.confirm) { await this.reset(); await this.say('ℹ️ The entry above was <b>not saved</b> (you didn\'t tap Save). Starting on your new message.'); }
    return this.onFreeText(text);
  }

  async onButton(data: string) {
    if (!(await this.auth())) return this.say('This Telegram account isn\'t connected. Open the app → 📲 Telegram → Connect.');
    await this.load();
    if (data === 'menu') { await this.reset(); return this.menu(); }
    if (data === 'x') { await this.reset(); return this.say('Cancelled. Nothing was saved.', this.menuButtons()); }
    if (data.startsWith('m:')) { await this.reset(); return this.start(data.slice(2)); }
    if (/^do:(log|stage|dispatch)$/.test(data)) { const pid = this.st.d?.pid; await this.reset(); return this.start(data.slice(3), pid ? { pid } : {}); }
    if (data.startsWith('again:')) { this.st = { flow: 'log', d: { pid: data.slice(6) } }; return this.logNext(); }
    if (data.startsWith('bf:') || data.startsWith('cl:')) return this.dayButton(data);
    if (!this.st.flow) return this.say('That menu has expired.', this.menuButtons());
    const [k, v] = data.split(':');
    const f = this.st.flow;
    if (k === 'g') return v === 'more' ? this.pickGarment(this.st.query, (this.st.page || 0) + 1) : this.garmentChosen(this.st.opts?.[Number(v)]);
    if (f === 'log') return this.logButton(k, v);
    if (f === 'dispatch') return this.dispatchButton(k, v);
    if (f === 'stage') return this.stageButton(k, v);
    if (f === 'order') return this.orderButton(k, v);
    if (f === 'exp') return this.expButton(k, v);
  }

  menuButtons() {
    const r = [[b('📋 Log work', 'm:log')]];
    if (this.isStaff()) r.push([b('🔁 Change stage', 'm:stage'), b('🚚 Dispatch', 'm:dispatch')], [b('➕ New order', 'm:order')], [b('💸 Expense', 'm:exp'), b('📊 Spent', 'm:spent')]);
    return r;
  }
  async menu(note = '') {
    return this.say(`${note ? note + '\n\n' : ''}What would you like to do, ${esc(this.user.name)}?\n\n<i>Tip: you can also just type, e.g.</i>\n<code>cayani tee 40 stitched</code>\n<code>kite hats to embroidery</code>${this.isStaff() ? '\n<code>urban jacket dispatched m30 l20</code>\n<code>new order</code>\n<code>paid 500 thread for cayani</code>\n📸 or send a payment screenshot to log an expense' : ''}`, this.menuButtons());
  }

  async start(flow: string, preset: any = {}) {
    if (flow !== 'log' && !this.isStaff()) return this.say('Only the admin or a floor manager can do that from Telegram. You can log work.', this.menuButtons());
    if (flow === 'exp') return this.expStart();
    if (flow === 'spent') return this.expSummary();
    this.st = { flow, d: { ...preset } };
    if (flow === 'order') return this.orderNext();
    if (this.st.d.pid) return this.next();
    return this.pickGarment();
  }

  // ── garments ──
  async activeProducts() {
    const [{ data: prods }, { data: logs }] = await Promise.all([
      this.db.from('products').select('id,name,style_code,po_number,stage,status,brand_id,created_at,due_date,brands(name)').neq('status', 'completed').neq('status', 'on_hold').order('created_at', { ascending: false }).limit(300),
      this.db.from('work_logs').select('product_id,logged_at').order('logged_at', { ascending: false }).limit(400),
    ]);
    const recent = new Map<string, number>();
    (logs || []).forEach((l: any, i: number) => { if (!recent.has(l.product_id)) recent.set(l.product_id, i); });
    return (prods || []).map((p: any) => ({ ...p, brand_name: p.brands?.name || '' }))
      .sort((a: any, z: any) => (recent.get(a.id) ?? 1e9) - (recent.get(z.id) ?? 1e9) || String(z.created_at).localeCompare(String(a.created_at)));
  }
  label(p: any) { return `${p.brand_name ? p.brand_name + ' · ' : ''}${p.name}${p.po_number ? ` (${p.po_number})` : ''}`.slice(0, 60); }

  async pickGarment(query: string | null = null, page = 0) {
    const all = await this.activeProducts();
    const list = query ? matchProducts(all, words(query).filter(w => !STOP.has(w))) : all;
    if (!list.length) {
      this.st.await = 'garment'; this.st.query = null; await this.save();
      return this.say(query ? `No active garment matches “${esc(query)}”. Type another name, or tap Cancel.` : 'There are no active orders right now.', [[b('✖ Cancel', 'x')]]);
    }
    const slice = list.slice(page * PAGE, page * PAGE + PAGE);
    this.st.opts = slice.map((p: any) => p.id); this.st.page = page; this.st.query = query; this.st.await = 'garment';
    await this.save();
    const btns = slice.map((p: any, i: number) => b(this.label(p), `g:${i}`));
    const kb = rows(btns, 1);
    if (list.length > (page + 1) * PAGE) kb.push([b('More ▸', 'g:more')]);
    kb.push([b('✖ Cancel', 'x')]);
    return this.say(`${query ? 'Matching garments' : 'Which garment?'}${page ? ` (page ${page + 1})` : ''}\n<i>Or type part of the brand or garment name.</i>`, kb);
  }

  async product(pid: string) {
    const [{ data: p }, { data: sizes }] = await Promise.all([
      this.db.from('products').select('*, brands(name)').eq('id', pid).maybeSingle(),
      this.db.from('product_sizes').select('size_label,quantity').eq('product_id', pid),
    ]);
    if (!p) return null;
    const bySize: Record<string, number> = {};
    (sizes || []).forEach((s: any) => { const k = (s.size_label || '').toUpperCase(); bySize[k] = (bySize[k] || 0) + Number(s.quantity || 0); });
    return { ...p, brand_name: p.brands?.name || '', sizes: sizes || [], bySize, ordered: Object.values(bySize).reduce((a: number, c: number) => a + c, 0) };
  }

  async garmentChosen(pid: string | undefined) {
    if (!pid) return this.say('That list has expired.', this.menuButtons());
    this.st.d.pid = pid; this.st.await = null;
    return this.next();
  }

  async next() {
    const f = this.st.flow;
    if (f === 'log') return this.logNext();
    if (f === 'dispatch') return this.dispatchNext();
    if (f === 'stage') return this.stageNext();
  }

  // ── free text: "cayani tee 40 stitched" ──
  async onFreeText(text: string) {
    const cmd = text.trim().toLowerCase().replace(/@\w+$/, '').replace(/^\//, '');
    if (/^(exp|expense|add expense|new expense|kharcha|kharch)$/.test(cmd)) return this.start('exp');
    if (/^(spent|spends|spending|expenses|expense summary|hisab|hisaab|kharcha (today|month|summary))$/.test(cmd)) return this.start('spent');
    const te = parseTypedExpense(text);
    if (te) {
      if (!this.isStaff()) return this.say('Only the admin, partners and floor managers can log expenses.', this.menuButtons());
      this.st = { flow: 'exp', d: { amount: te.amount, note: te.note || null, method: te.method, date: iso(this.now()), src: 'typed' } };
      return this.expNext();
    }
    const p = parseText(text);
    if (p.intent === 'menu' || (!p.intent && !p.terms.length)) return this.menu();
    if (p.intent === 'order') return this.start('order');
    const all = await this.activeProducts();
    const found = matchProducts(all, p.terms);
    const preset: any = {};
    if (p.work) preset.work = p.work;
    if (p.sizes) preset.sizes = p.sizes;
    else if (p.qty != null) preset.qty = p.qty;
    if (p.rejected != null) preset.rej = p.rejected;
    if (p.stage) preset.stage = p.stage;
    let intent = p.intent;
    if (!intent) {
      if (!found.length) return this.menu(`I couldn't tell what “${esc(text)}” means.`);
      intent = null as any;
    }
    if (intent && intent !== 'log' && !this.isStaff()) return this.say('From Telegram you can log work. Ask the admin or floor manager for dispatches and stage changes.', this.menuButtons());
    if (found.length === 1) preset.pid = found[0].id;
    if (!intent) {
      // only a garment named: ask what to do
      this.st = { flow: 'ask', d: { pid: found.length === 1 ? found[0].id : null } };
      if (found.length !== 1) return this.ambiguous(found, preset, 'log');
      await this.save();
      return this.say(`<b>${esc(this.label(found[0]))}</b>: what happened?`, this.isStaff() ? [[b('📋 Log work', 'do:log')], [b('🔁 Change stage', 'do:stage'), b('🚚 Dispatch', 'do:dispatch')], [b('✖ Cancel', 'x')]] : [[b('📋 Log work', 'do:log')], [b('✖ Cancel', 'x')]]);
    }
    this.st = { flow: intent, d: preset };
    if (!preset.pid) {
      if (found.length > 1) return this.ambiguous(found, preset, intent);
      if (p.terms.length) { await this.save(); return this.pickGarment(p.terms.join(' ')); }
      return this.pickGarment();
    }
    return this.next();
  }

  async ambiguous(found: any[], preset: any, flow: string) {
    this.st = { flow, d: preset, opts: found.slice(0, PAGE).map((p: any) => p.id), page: 0, await: 'garment' };
    await this.save();
    const kb = rows(found.slice(0, PAGE).map((p: any, i: number) => b(this.label(p), `g:${i}`)), 1);
    kb.push([b('✖ Cancel', 'x')]);
    return this.say('Which one?', kb);
  }

  // typed answer to the current question
  async onTyped(text: string) {
    const a = this.st.await;
    if (this.looksLikeNewCommand(a, text)) { await this.reset(); return this.onFreeText(text); }
    if (a === 'garment') return this.pickGarment(text);
    if (this.st.flow === 'log') return this.logTyped(a, text);
    if (this.st.flow === 'dispatch') return this.dispatchTyped(a, text);
    if (this.st.flow === 'order') return this.orderTyped(a, text);
    if (this.st.flow === 'exp') return this.expTyped(a, text);
    return this.onFreeText(text);
  }

  // While a question is open, is this message an answer or a fresh instruction?
  looksLikeNewCommand(a: string, text: string) {
    const t = text.trim().toLowerCase();
    if (/^\/?(menu|start|help|new\s*order|add\s*order|order|log|dispatch)\b/.test(t)) return true;
    if (a === 'exp_bill') return !/^(no|n|skip|nahi|none|no bill)$/.test(t);                          // bill question: anything else is a new message
    if (a !== 'exp_shot' && a !== 'exp_amount' && parseTypedExpense(text)) return true;               // "paid 500 ..." starts a new expense
    if (a && a.startsWith('exp_')) return false;
    const p = parseText(text);
    const instruction = p.terms.length > 0 && (p.work || p.stage || p.intent === 'dispatch' || p.intent === 'order');
    if (['size', 'qty', 'rej', 'dqty', 'dsizes'].includes(a)) return p.terms.length > 0 || !!instruction;   // answers are just sizes / numbers
    if (a === 'garment') return !!instruction;                                                              // "cayani tee 40 stitched" while picking
    return false;                                                                                           // names, PO numbers, rates, dates are free text
  }

  // ══ LOG WORK ═════════════════════════════════════════════════════════════
  async logNext() {
    const d = this.st.d;
    const p = await this.product(d.pid);
    if (!p) { await this.reset(); return this.say('That garment no longer exists.', this.menuButtons()); }
    if (!d.work) {
      this.st.await = null; await this.save();
      return this.say(`<b>${esc(this.label(p))}</b>\nWhat work was done?`, [...rows(WORK_TYPES.map(w => b(`${w[2]} ${w[1]}`, `w:${w[0]}`)), 2), [b('✖ Cancel', 'x')]]);
    }
    const sizeKeys = sortSizes(Object.keys(p.bySize).filter(k => k));
    if (!d.sizes && d.size === undefined && sizeKeys.length === 1) d.size = sizeKeys[0];
    if (!d.sizes && d.size === undefined && sizeKeys.length > 0) {
      this.st.sizeOpts = sizeKeys; this.st.await = 'size'; await this.save();
      return this.say(`<b>${esc(WORK_LABEL[d.work])}</b>${d.qty ? ` · ${d.qty} pcs` : ''}: which size?\n<i>Or type several, e.g. M40 L20</i>`,
        [...rows(sizeKeys.map((k, i) => b(`${k} (${p.bySize[k]})`, `z:${i}`)), 4), [b('All / mixed sizes', 'z:none')], [b('✖ Cancel', 'x')]]);
    }
    if (!d.sizes && d.qty == null) {
      const logs = await this.logsFor(p.id);
      const ord = d.size ? (p.bySize[d.size] || 0) : p.ordered;
      const done = logs.filter((l: any) => l.work_type === d.work && (!d.size || (l.size_label || '').toUpperCase() === d.size)).reduce((s: number, l: any) => s + Number(l.quantity || 0), 0);
      const rest = Math.max(0, ord - done);
      this.st.await = 'qty'; await this.save();
      const quick = [10, 25, 50].map(n => b(String(n), `q:${n}`));
      if (rest > 0 && ![10, 25, 50].includes(rest)) quick.push(b(`Rest ${rest}`, `q:${rest}`));
      return this.say(`How many pieces${d.size ? ` of <b>${esc(d.size)}</b>` : ''}? Type a number.${ord ? `\n<i>${done} of ${ord} already logged for ${esc(WORK_LABEL[d.work].toLowerCase())}.</i>` : ''}`, [quick, [b('✖ Cancel', 'x')]]);
    }
    if (d.work === 'qc' && d.rej == null) {
      this.st.await = 'rej'; await this.save();
      return this.say('Any pieces rejected in QC? Type how many, or tap None.', [[b('None', 'r:0')], [b('✖ Cancel', 'x')]]);
    }
    if (d.work === 'qc' && d.rej > 0 && !d.reason) {
      this.st.await = null; await this.save();
      return this.say(`Why were the ${d.rej} rejected?`, [...rows(REJECT_REASONS.map((r, i) => b(r, `rr:${i}`)), 2), [b('✖ Cancel', 'x')]]);
    }
    if (d.emp === undefined) {
      if (this.user.role === 'tailor' || this.user.employee_id) d.emp = this.user.employee_id || null;
      if (this.user.role === 'tailor' && !d.emp) { await this.reset(); return this.say('Your login isn\'t linked to a team member yet. Ask the admin to link it under Access.'); }
      if (d.emp === undefined) return this.askPerson();
    }
    return this.logConfirm(p);
  }

  async askPerson() {
    const { data: emps } = await this.db.from('employees').select('id,name').eq('active', true).order('name');
    this.st.people = (emps || []).map((e: any) => e.id); this.st.await = null; await this.save();
    return this.say('Who did the work?', [...rows((emps || []).map((e: any, i: number) => b(e.name, `p:${i}`)), 3), [b('Not one person / skip', 'p:none')], [b('✖ Cancel', 'x')]]);
  }

  async logsFor(pid: string) { const { data } = await this.db.from('work_logs').select('work_type,quantity,size_label').eq('product_id', pid); return data || []; }

  async logConfirm(p: any) {
    const d = this.st.d;
    let who = 'no one in particular';
    if (d.emp) { const { data: e } = await this.db.from('employees').select('name').eq('id', d.emp).maybeSingle(); who = e?.name || '?'; }
    const qtyText = d.sizes ? sizeEntries(d.sizes).map(([k, v]) => `${k}×${v}`).join(', ') + ` (${Object.values(d.sizes).reduce((a: any, c: any) => a + c, 0)} pcs)` : `${d.qty} pcs${d.size ? ` (${d.size})` : ''}`;
    this.st.await = null; this.st.confirm = true; await this.save();
    return this.say(`Save this?\n\n<b>${esc(this.label(p))}</b>\n${esc(WORK_LABEL[d.work])}: <b>${esc(qtyText)}</b>${d.rej ? `\nRejected: ${d.rej} (${esc(d.reason || '')})` : ''}\nBy: ${esc(who)}`,
      [[b('✅ Save', 'ok'), b('👤 Change person', 'who')], [b('✖ Cancel', 'x')]]);
  }

  async logButton(k: string, v: string) {
    const d = this.st.d;
    if (k === 'w') { d.work = v; return this.logNext(); }
    if (k === 'z') { if (v === 'none') d.size = null; else d.size = this.st.sizeOpts?.[Number(v)] ?? null; return this.logNext(); }
    if (k === 'q') { d.qty = Number(v); return this.logNext(); }
    if (k === 'r') { d.rej = Number(v); return this.logNext(); }
    if (k === 'rr') { d.reason = REJECT_REASONS[Number(v)]; return this.logNext(); }
    if (k === 'p') { d.emp = v === 'none' ? null : this.st.people?.[Number(v)] ?? null; return this.logNext(); }
    if (k === 'who') { delete d.emp; return this.askPerson(); }
    if (k === 'ok') return this.logSave();
  }

  async logTyped(a: string, text: string) {
    const d = this.st.d;
    if (a === 'size') {
      const s = parseSizeList(text);
      if (s && !s.FREE) { d.sizes = s; return this.logNext(); }
      const one = text.trim().toUpperCase();
      if (this.st.sizeOpts?.includes(one)) { d.size = one; return this.logNext(); }
      return this.say('Tap a size, or type like <code>M40 L20</code>.');
    }
    if (a === 'qty' || a === 'rej') {
      const n = text.match(/\d+/);
      if (!n) return this.say('Please type a number.');
      if (a === 'qty') d.qty = Number(n[0]); else d.rej = Number(n[0]);
      return this.logNext();
    }
    return this.onFreeText(text);
  }

  async logSave() {
    const d = this.st.d;
    if (!this.st.confirm) return this.logNext();
    const p = await this.product(d.pid);
    const entries: [string | null, number][] = d.sizes ? sizeEntries(d.sizes) : [[d.size || null, Number(d.qty)]];
    const rowsToSave = entries.filter(([, q]) => q > 0).map(([size, q], i) => ({
      product_id: d.pid, employee_id: d.emp || null, work_type: d.work, quantity: q, size_label: size,
      rejected_qty: i === 0 && d.rej ? d.rej : null, reject_reason: i === 0 && d.rej ? d.reason || null : null,
      logged_by: this.user.name, notes: 'via Telegram',
    }));
    const { error } = await this.db.from('work_logs').insert(rowsToSave);
    if (error) throw new Error(error.message);
    // move the stage on, same rule as the app
    const logs = await this.logsFor(d.pid);
    const nextStage = suggestedStage(p.stage, p.sizes, logs);
    let moved = '';
    if (nextStage) { await this.setStage(d.pid, nextStage); moved = `\n➡️ Moved to <b>${STAGE_LABEL[nextStage]}</b>`; }
    const total = rowsToSave.reduce((s, r) => s + r.quantity, 0);
    this.st = { flow: 'log', d: { pid: d.pid } }; await this.save();
    return this.say(`✅ Saved: ${esc(WORK_LABEL[d.work])} ${total} pcs on <b>${esc(this.label(p))}</b>${moved}`,
      [[b('➕ More on this garment', `again:${d.pid}`)], [b('📋 Another garment', 'm:log'), b('🏠 Menu', 'menu')]]);
  }

  async setStage(pid: string, stage: string) {
    const { error } = await this.db.from('products').update({ stage }).eq('id', pid);
    if (error) throw new Error(error.message);
    // the database records the change; note who did it
    const since = new Date(Date.now() - 120000).toISOString();
    await this.db.from('stage_history').update({ changed_by: this.user.name }).eq('product_id', pid).eq('stage', stage).is('changed_by', null).gte('changed_at', since);
  }

  // ══ STAGE ════════════════════════════════════════════════════════════════
  async stageNext() {
    const d = this.st.d;
    const p = await this.product(d.pid);
    if (!p) { await this.reset(); return this.say('That garment no longer exists.', this.menuButtons()); }
    const po = (p.po_number || '').trim();
    let siblings: any[] = [];
    if (po) { const { data } = await this.db.from('products').select('id,name').eq('brand_id', p.brand_id).eq('po_number', p.po_number).neq('status', 'completed'); siblings = data || []; }
    if (!d.stage) {
      this.st.await = null; await this.save();
      return this.say(`<b>${esc(this.label(p))}</b> is at <b>${STAGE_LABEL[p.stage] || p.stage}</b>. Move it to:`,
        [...rows(STAGES.filter(s => s[0] !== p.stage).map(s => b(s[1], `s:${s[0]}`)), 2), [b('✖ Cancel', 'x')]]);
    }
    if (siblings.length > 1 && d.all === undefined) {
      this.st.await = null; await this.save();
      return this.say(`Move to <b>${STAGE_LABEL[d.stage]}</b>: just this garment, or all ${siblings.length} garments in ${esc(po)}?`,
        [[b('This garment', 'a:0'), b(`All ${siblings.length} in ${po}`.slice(0, 40), 'a:1')], [b('✖ Cancel', 'x')]]);
    }
    const ids = d.all ? siblings.map((s: any) => s.id) : [p.id];
    for (const id of ids) await this.setStage(id, d.stage);
    await this.reset();
    return this.say(`✅ ${ids.length > 1 ? `${ids.length} garments in ${esc(po)}` : `<b>${esc(this.label(p))}</b>`} moved to <b>${STAGE_LABEL[d.stage]}</b>`, [[b('🔁 Another', 'm:stage'), b('🏠 Menu', 'menu')]]);
  }
  async stageButton(k: string, v: string) {
    if (k === 's') { this.st.d.stage = v; return this.stageNext(); }
    if (k === 'a') { this.st.d.all = v === '1'; return this.stageNext(); }
  }

  // ══ DISPATCH ═════════════════════════════════════════════════════════════
  async shippedBySize(pid: string) {
    const { data } = await this.db.from('shipments').select('size_label,quantity').eq('product_id', pid);
    const m: Record<string, number> = {};
    (data || []).forEach((s: any) => { const k = (s.size_label || '').toUpperCase(); m[k] = (m[k] || 0) + Number(s.quantity || 0); });
    return m;
  }

  async dispatchNext() {
    const d = this.st.d;
    const p = await this.product(d.pid);
    if (!p) { await this.reset(); return this.say('That garment no longer exists.', this.menuButtons()); }
    const shipped = await this.shippedBySize(p.id);
    const sizeKeys = sortSizes(Object.keys(p.bySize).filter(k => k));
    if (!d.sizes && d.qty != null && sizeKeys.length <= 1) d.sizes = { [sizeKeys[0] || '']: d.qty };
    if (!d.sizes || d.adding) {
      this.st.sizeOpts = sizeKeys; this.st.await = d.pendingSize ? 'dqty' : 'dsizes'; await this.save();
      if (d.pendingSize) return this.say(`How many <b>${esc(d.pendingSize)}</b> went out? Type a number.`, [[b('✖ Cancel', 'x')]]);
      const lines = sizeKeys.map(k => `${k}: ${shipped[k] || 0}/${p.bySize[k]} sent`).join('\n');
      return this.say(`<b>${esc(this.label(p))}</b>\n${lines ? `<i>${esc(lines)}</i>\n` : ''}\nWhat went out? Type like <code>M30 L20</code>, or tap a size.`,
        [...rows(sizeKeys.map((k, i) => b(k, `ds:${i}`)), 4), ...(d.sizes ? [[b('✅ Done adding', 'dd')]] : []), [b('✖ Cancel', 'x')]]);
    }
    const lines = sizeEntries(d.sizes).map(([k, q]) => {
      const left = (p.bySize[k] || 0) - (shipped[k] || 0);
      return `${k || 'no size'} × ${q}${p.bySize[k] && q > left ? ` ⚠️ only ${Math.max(0, left)} left to send` : ''}`;
    });
    const total = Object.values(d.sizes as Record<string, number>).reduce((a, c) => a + c, 0);
    this.st.await = null; this.st.confirm = true; await this.save();
    return this.say(`Record this dispatch?\n\n<b>${esc(this.label(p))}</b>\n${esc(lines.join('\n'))}\n<b>Total ${total} pcs</b>`,
      [[b('✅ Save dispatch', 'ok'), b('➕ Add size', 'more')], [b('✖ Cancel', 'x')]]);
  }

  async dispatchButton(k: string, v: string) {
    const d = this.st.d;
    if (k === 'ds') { d.pendingSize = this.st.sizeOpts?.[Number(v)]; d.adding = true; return this.dispatchNext(); }
    if (k === 'dd') { d.adding = false; d.pendingSize = null; return this.dispatchNext(); }
    if (k === 'more') { d.adding = true; return this.dispatchNext(); }
    if (k === 'ok') return this.dispatchSave();
  }
  async dispatchTyped(a: string, text: string) {
    const d = this.st.d;
    if (a === 'dqty') {
      const n = text.match(/\d+/); if (!n) return this.say('Please type a number.');
      d.sizes = { ...(d.sizes || {}), [d.pendingSize]: Number(n[0]) }; d.pendingSize = null; d.adding = false;
      return this.dispatchNext();
    }
    if (a === 'dsizes') {
      const s = parseSizeList(text);
      if (!s) return this.say('Type like <code>M30 L20</code>, or tap a size.');
      if (s.FREE && Object.keys(s).length === 1 && this.st.sizeOpts?.length) {
        if (this.st.sizeOpts.length === 1) { d.sizes = { ...(d.sizes || {}), [this.st.sizeOpts[0]]: s.FREE }; }
        else { d.qty = s.FREE; return this.say('Which sizes? Type like <code>M30 L20</code> so each size is counted right.'); }
      } else d.sizes = { ...(d.sizes || {}), ...s };
      d.adding = false;
      return this.dispatchNext();
    }
    return this.onFreeText(text);
  }

  async dispatchSave() {
    const d = this.st.d;
    if (!this.st.confirm) return this.dispatchNext();
    const p = await this.product(d.pid);
    const rowsToSave = sizeEntries(d.sizes).filter(([, q]) => q > 0)
      .map(([size, q]) => ({ product_id: d.pid, size_label: size || null, quantity: q, created_by: this.user.name, notes: 'via Telegram' }));
    const { error } = await this.db.from('shipments').insert(rowsToSave);
    if (error) throw new Error(error.message);
    const total = rowsToSave.reduce((s, r) => s + r.quantity, 0);
    await this.reset();
    await this.alert(`🚚 <b>Dispatched</b>: ${esc(this.label(p))}\n${rowsToSave.map(r => `${r.size_label || 'no size'} × ${r.quantity}`).join(', ')} (${total} pcs)\nBy ${esc(this.user.name)} via Telegram. Ready to invoice in Accounts.`);
    return this.say(`✅ Dispatch saved: ${total} pcs of <b>${esc(this.label(p))}</b>. It shows as “to invoice” in Accounts.`, [[b('🚚 Another', 'm:dispatch'), b('🏠 Menu', 'menu')]]);
  }

  // ══ NEW ORDER ════════════════════════════════════════════════════════════
  // d: { brand, brandName, po, items: [{ name, garment_id, cover, sizes, rate, gst }], cur, due }
  async orderNext() {
    const d = this.st.d;
    d.items ||= [];
    if (!d.brand) {
      const { data: brands } = await this.db.from('brands').select('id,name').order('name');
      const { data: recent } = await this.db.from('products').select('brand_id,created_at').order('created_at', { ascending: false }).limit(200);
      const rank = new Map<string, number>(); (recent || []).forEach((r: any, i: number) => { if (!rank.has(r.brand_id)) rank.set(r.brand_id, i); });
      const list = (brands || []).sort((a: any, z: any) => (rank.get(a.id) ?? 1e9) - (rank.get(z.id) ?? 1e9));
      const shown = this.st.brandQuery ? list.filter((x: any) => words(x.name).some(w => w.startsWith(this.st.brandQuery))) : list;
      this.st.opts = shown.slice(0, 10).map((x: any) => x.id); this.st.await = 'brand'; await this.save();
      return this.say('➕ <b>New order</b>\nWhich brand? <i>(or type the name)</i>', [...rows(shown.slice(0, 10).map((x: any, i: number) => b(x.name, `b:${i}`)), 2), [b('✖ Cancel', 'x')]]);
    }
    if (d.po === undefined) {
      // PO = the next proforma number, like the app; change it on the summary if the client has their own PO
      try { const { data } = await this.ctx.acc.rpc('next_proforma_number'); d.po = data || null; } catch (_) { d.po = null; }
      await this.orderBrandHistory();
    }
    const cur = d.cur;
    if (!cur) {
      // recent styles first (from past orders: last quantity, price and sizes), then the rest of the catalog
      const { data: past } = await this.db.from('products').select('id,name,style_code,garment_id,price_per_piece,gst_rate,cover_photo_url,tech_pack_url,status,product_sizes(size_label,quantity)')
        .eq('brand_id', d.brand).neq('status', 'sampling').order('created_at', { ascending: false }).limit(40);
      // samples already turned into production orders aren't styles to repeat
      const { data: conv } = await this.db.from('products').select('converted_from').eq('brand_id', d.brand).not('converted_from', 'is', null);
      const wasSample = new Set((conv || []).map((x: any) => x.converted_from));
      const seen = new Set<string>(), recent: any[] = [];
      for (const p of past || []) {
        if (wasSample.has(p.id)) continue; const k = p.name.trim().toLowerCase(); if (!seen.has(k)) { seen.add(k); recent.push(p); } if (recent.length >= 6) break; }
      const { data: gs } = await this.db.from('garments').select('id,name,style_code,default_price_per_piece,cover_photo_url').eq('brand_id', d.brand).order('name').limit(20);
      const cat = (gs || []).filter((g: any) => !seen.has(g.name.trim().toLowerCase())).slice(0, 6);
      this.st.recent = recent.map((p: any) => p.id); this.st.cat = cat.map((g: any) => g.id); this.st.await = 'gname'; await this.save();
      const qtyOf = (p: any) => (p.product_sizes || []).reduce((a: number, z: any) => a + (Number(z.quantity) || 0), 0);
      return this.say(`<b>${esc(d.brandName)}</b>: which style?${d.items.length ? ` <i>(garment ${d.items.length + 1})</i>` : ''}\nRecent first. Or type a new style name.`,
        [...rows(recent.map((p: any, i: number) => b(`🔁 ${p.name}${qtyOf(p) ? ` · ${qtyOf(p)} pcs` : ''}${p.price_per_piece ? ` @ ₹${Number(p.price_per_piece)}` : ''}`.slice(0, 60), `rs:${i}`)), 1),
         ...rows(cat.map((g: any, i: number) => b(`${g.name}${g.style_code ? ` (${g.style_code})` : ''}`.slice(0, 40), `ga:${i}`)), 2),
         [b('✖ Cancel', 'x')]]);
    }
    if (!cur.sizes) {
      this.st.await = 'gsizes'; await this.save();
      const r = cur.ratio && Object.keys(cur.ratio).length ? cur.ratio : this.st.brandRatio;
      return this.say(`<b>${esc(cur.name)}</b>: how many?\nType the sizes like <code>m60 l100 xl80</code>${r && Object.keys(r).length ? `, or just the total like <code>240</code> (split ${cur.ratio ? 'like last time' : 'by this brand’s usual sizes'}: ${ratioText(r)})` : `, or just a number like <code>50</code>`}.`, [[b('✖ Cancel', 'x')]]);
    }
    if (cur.rate == null) {
      this.st.await = 'grate'; await this.save();
      return this.say('Rate per piece, before GST? Type the amount.', [...(cur.defaultRate ? [[b(`₹${cur.defaultRate} (catalog)`, `rt:${cur.defaultRate}`)]] : []), [b('✖ Cancel', 'x')]]);
    }
    if (cur.gst == null) {
      const sug = cur.rate > 2500 ? 18 : 5;
      this.st.await = null; await this.save();
      return this.say(`GST rate? (₹${cur.rate}/pc → usually ${sug}%)`, [[b(`${sug}% ✓`, `gst:${sug}`), b(`${sug === 5 ? 18 : 5}%`, `gst:${sug === 5 ? 18 : 5}`)], [b('✖ Cancel', 'x')]]);
    }
    if (!cur.added) {
      d.items.push({ ...cur, added: true }); d.cur = null; this.st.await = null;
      if (d.due === undefined) d.due = this.st.autoDue || null;
      await this.save();
      return this.orderConfirm();
    }
  }

  // The brand's usual sizes and lead time, from its past orders (for splitting totals and the delivery date).
  async orderBrandHistory() {
    const d = this.st.d;
    const { data: ps } = await this.db.from('products').select('due_date,created_at,status,product_sizes(size_label,quantity)')
      .eq('brand_id', d.brand).neq('status', 'sampling').order('created_at', { ascending: false }).limit(40);
    this.st.brandRatio = ratioOf((ps || []).flatMap((p: any) => p.product_sizes || []));
    const days = (ps || []).filter((p: any) => p.due_date && p.created_at)
      .map((p: any) => Math.round((new Date(p.due_date + 'T00:00:00').getTime() - new Date(String(p.created_at).slice(0, 10) + 'T00:00:00').getTime()) / 86400000))
      .filter((n: number) => n > 0 && n < 180).sort((a: number, z: number) => a - z);
    let lead = days.length ? days[Math.floor(days.length / 2)] : null;
    if (!lead) { const { data: s } = await this.db.from('ops_settings').select('value').eq('key', 'default_lead_days').maybeSingle(); lead = Number(s?.value ?? 21) || 21; }
    const t = this.now(); t.setDate(t.getDate() + lead);
    this.st.autoDue = iso(t); this.st.lead = lead;
  }

  async orderDue() {
    const d = this.st.d;
    const { data: s } = await this.db.from('ops_settings').select('value').eq('key', 'default_lead_days').maybeSingle();
    const lead = Number(s?.value ?? 21) || 21;
    this.st.await = 'due'; await this.save();
    const day = (n: number) => { const t = this.now(); t.setDate(t.getDate() + n); return iso(t); };
    const opts = [...new Set([14, lead, 30])].sort((a, z) => a - z);
    return this.say('Delivery date? Tap one, or type a date like <code>25/12</code> or <code>25 dec</code>.',
      [opts.map(n => b(`${n} days (${fmtDay(day(n))})${n === lead ? ' ✓' : ''}`, `due:${day(n)}`)), [b('No date', 'due:none')], [b('✖ Cancel', 'x')]]);
  }

  async orderConfirm() {
    const d = this.st.d;
    let linked = false;
    try {
      const { data: setting } = await this.ctx.acc.from('integration_settings').select('ops_business_id').eq('id', 1).maybeSingle();
      if (setting?.ops_business_id) {
        const { data: party } = await this.ctx.acc.from('parties').select('id').eq('business_id', setting.ops_business_id).eq('brand_id', d.brand).maybeSingle();
        linked = !!party;
      }
    } catch (_) { linked = false; }
    const lines = d.items.map((it: any) => {
      const q = Object.values(it.sizes as Record<string, number>).reduce((a, c) => a + c, 0);
      return `• ${esc(it.name)}: ${esc(sizesText(it.sizes))} = ${q} pcs × ${inr(it.rate)} + ${it.gst}% → <b>${inr(Math.round(q * it.rate * (1 + it.gst / 100)))}</b>`;
    });
    const total = d.items.reduce((s: number, it: any) => s + Math.round(Object.values(it.sizes as Record<string, number>).reduce((a, c) => a + c, 0) * it.rate * (1 + it.gst / 100)), 0);
    this.st.await = null; this.st.confirm = true; this.st.linked = linked; await this.save();
    const kb = [
      ...(linked ? [[b('✅ Create + proforma PDF', 'ok:pf')], [b('✅ Create order only', 'ok')]] : [[b('✅ Create order', 'ok')]]),
      [b('➕ Another garment', 'more'), b('📅 Date', 'next')],
      [b('🔢 PO', 'po:edit'), b('✖ Cancel', 'x')],
    ];
    return this.say(`New order for <b>${esc(d.brandName)}</b>${d.po ? ` · PO <b>${esc(d.po)}</b>` : ''}\n${lines.join('\n')}\nDelivery: ${d.due ? fmtDay(d.due) : 'not set'}${d.due && this.st.lead && d.due === this.st.autoDue ? ` <i>(usual ${this.st.lead} days)</i>` : ''}\n<b>Total ${inr(total)}</b> incl. GST${linked ? '' : '\n<i>(No proforma option: this brand isn\'t linked to a client in Accounts yet.)</i>'}`, kb);
  }

  async orderButton(k: string, v: string) {
    const d = this.st.d;
    if (k === 'b') { const id = this.st.opts?.[Number(v)]; if (!id) return this.orderNext(); const { data: br } = await this.db.from('brands').select('id,name').eq('id', id).maybeSingle(); d.brand = br.id; d.brandName = br.name; return this.orderNext(); }
    if (k === 'po') {
      if (v === 'edit') { this.st.await = 'po'; this.st.confirm = false; await this.save(); return this.say(`PO number? Type the client's PO${d.po ? `, or keep <b>${esc(d.po)}</b>` : ''}.`, [...(d.po ? [[b(`Keep ${d.po}`, 'po:keep')]] : []), [b('No PO', 'po:skip')]]); }
      if (v === 'keep') return this.orderConfirm();
      d.po = v === 'use' ? this.st.nextPo || null : null;
      return d.items?.length && !d.cur ? this.orderConfirm() : this.orderNext();
    }
    if (k === 'rs') {   // a recent style: copy name, photo, price, GST and its size spread
      const id = this.st.recent?.[Number(v)];
      const { data: p } = await this.db.from('products').select('*, product_sizes(size_label,quantity)').eq('id', id).maybeSingle();
      if (!p) return this.orderNext();
      d.cur = { name: p.name, style_code: p.style_code || null, garment_id: p.garment_id || null, cover: p.cover_photo_url || null, tech: p.tech_pack_url || null,
        defaultRate: p.price_per_piece ? Number(p.price_per_piece) : null, rate: p.price_per_piece ? Number(p.price_per_piece) : null,
        gst: p.price_per_piece ? Number(p.gst_rate ?? 5) : null, ratio: ratioOf(p.product_sizes), fromLast: true };
      return this.orderNext();
    }
    if (k === 'ga') {
      const id = this.st.cat?.[Number(v)];
      const { data: g } = await this.db.from('garments').select('*').eq('id', id).maybeSingle();
      if (!g) return this.orderNext();
      const rate = g.default_price_per_piece ? Number(g.default_price_per_piece) : null;
      d.cur = { name: g.name, style_code: g.style_code || null, garment_id: g.id, cover: g.cover_photo_url || null, tech: g.tech_pack_url || null, defaultRate: rate,
        rate, gst: rate ? (rate > 2500 ? 18 : 5) : null };
      return this.orderNext();
    }
    if (k === 'rt') { d.cur.rate = Number(v); return this.orderNext(); }
    if (k === 'gst') { d.cur.gst = Number(v); return this.orderNext(); }
    if (k === 'more') return this.orderNext();
    if (k === 'next') { this.st.confirm = false; return this.orderDue(); }
    if (k === 'due') { d.due = v === 'none' ? null : v; return this.orderConfirm(); }
    if (k === 'ok') return this.orderSave(v === 'pf');
  }

  async orderTyped(a: string, text: string) {
    const d = this.st.d;
    if (a === 'brand') {
      const q = words(text)[0] || '';
      const { data: brands } = await this.db.from('brands').select('id,name');
      const hits = (brands || []).filter((x: any) => words(x.name).some(w => w.startsWith(q)) || x.name.toLowerCase().includes(text.toLowerCase().trim()));
      if (hits.length === 1) { d.brand = hits[0].id; d.brandName = hits[0].name; return this.orderNext(); }
      this.st.brandQuery = hits.length ? q : null;
      if (!hits.length) await this.say(`No brand called “${esc(text)}”. Add new brands in the app (Brands), then come back.`);
      return this.orderNext();
    }
    if (a === 'po') { d.po = text.trim().toUpperCase().slice(0, 40); return d.items?.length && !d.cur ? this.orderConfirm() : this.orderNext(); }
    if (a === 'gname') { d.cur = { name: text.trim().slice(0, 80), style_code: null, garment_id: null, cover: null, tech: null, defaultRate: null }; return this.orderNext(); }
    if (a === 'gsizes') {
      let s = parseSizeList(text);
      if (!s) return this.say('Type like <code>m60 l100 xl80</code>, or a total like <code>240</code>.');
      const r = d.cur.ratio && Object.keys(d.cur.ratio).length ? d.cur.ratio : this.st.brandRatio;
      if (s.FREE && Object.keys(s).length === 1 && r && Object.keys(r).length) { const sp = splitTotal(s.FREE, r); if (Object.keys(sp).length) s = sp; }
      d.cur.sizes = s; return this.orderNext();
    }
    if (a === 'grate') { const n = text.replace(/[,₹\s]/g, '').match(/\d+(\.\d+)?/); if (!n) return this.say('Please type the rate, e.g. <code>450</code>.'); d.cur.rate = Number(n[0]); return this.orderNext(); }
    if (a === 'due') { const dt = parseDate(text, this.now()); if (!dt) return this.say('I couldn\'t read that date. Try <code>25/12</code> or <code>25 dec</code>.'); d.due = dt; return this.orderConfirm(); }
    return this.onFreeText(text);
  }

  async orderSave(withProforma: boolean) {
    const d = this.st.d;
    if (!this.st.confirm) return this.orderNext();
    const made: any[] = [];
    for (const it of d.items) {
      const units = Object.values(it.sizes as Record<string, number>).reduce((a, c) => a + c, 0);
      const { data: prod, error } = await this.db.from('products').insert({
        name: it.name, style_code: it.style_code, brand_id: d.brand, po_number: d.po || null, due_date: d.due || null,
        status: 'in_production', stage: 'cutting', planned_work: ['cutting', 'stitching', 'finishing'],
        cover_photo_url: it.cover, tech_pack_url: it.tech, garment_id: it.garment_id,
        price_per_piece: it.rate, gst_rate: it.gst, total_amount: Math.round(units * it.rate * (1 + it.gst / 100)),
      }).select().single();
      if (error) throw new Error(error.message);
      const sizeRows = sizeEntries(it.sizes).filter(([, q]) => q > 0).map(([size_label, quantity]) => ({ product_id: prod.id, size_label, quantity }));
      if (sizeRows.length) { const { error: e2 } = await this.db.from('product_sizes').insert(sizeRows); if (e2) throw new Error(e2.message); }
      await this.db.from('stage_history').update({ changed_by: this.user.name }).eq('product_id', prod.id).is('changed_by', null);
      made.push(prod);
    }
    // a PO groups the garments into one order; without a PO each garment is its own order
    const keys = [...new Set(made.map((p: any) => (p.po_number || '').trim() ? `PO:${p.brand_id || 'none'}|${p.po_number.trim().toUpperCase()}` : `P:${p.id}`))];
    let pfText = '';
    if (withProforma) {
      for (const key of keys) {
        const { data: pf, error } = await this.ctx.acc.rpc('create_order_proforma', { p_order_key: key });
        if (error) { pfText += `\n⚠️ Proforma not made: ${esc(error.message)}`; continue; }
        const sent = await this.sendProformaPdf(pf.id, pf.number, pf.total);
        pfText += sent ? `\n📋 Proforma <b>${esc(pf.number)}</b> (${inr(pf.total)}): PDF above 👆 Forward it to the brand.`
                       : `\n📋 Proforma <b>${esc(pf.number)}</b> made: ${inr(pf.total)}. (Couldn't attach the PDF here; download it from the order in the app.)`;
      }
    }
    const total = made.reduce((s: number, p: any) => s + Number(p.total_amount || 0), 0);
    await this.reset();
    await this.alert(`🆕 <b>New order</b> (via Telegram, ${esc(this.user.name)})\n<b>${esc(d.brandName)}</b>${d.po ? ` · PO ${esc(d.po)}` : ''}\n${d.items.map((it: any) => `• ${esc(it.name)}: ${esc(sizesText(it.sizes))}`).join('\n')}${d.due ? `\nDelivery by ${fmtDay(d.due)}` : ''}`);
    return this.say(`✅ Order created for <b>${esc(d.brandName)}</b>: ${made.length} garment${made.length > 1 ? 's' : ''}, ${inr(total)} incl. GST.${pfText}`, [[b('➕ Another order', 'm:order'), b('🏠 Menu', 'menu')]]);
  }

  // The proforma as a PDF, sent into this chat (needs pdf-lib and sendDocument from index.ts).
  async sendProformaPdf(invoiceId: string, number: string, total: number): Promise<boolean> {
    if (!this.ctx.pdfLib || !this.ctx.sendDocument) return false;
    try {
      const { data, error } = await this.ctx.acc.rpc('order_document_print', { p_invoice: invoiceId });
      if (error || !data) throw new Error(error?.message || 'no document');
      const bytes = await buildProformaPdf(this.ctx.pdfLib, data);
      await this.ctx.sendDocument(this.chatId, bytes, `${String(number).replace(/[\/\\]/g, '-')}.pdf`, `📋 Proforma <b>${esc(number)}</b> · ${inr(total)}`);
      return true;
    } catch (e) { console.warn('proforma pdf', e); return false; }
  }

  // ══ MORNING BRIEF (10 am) & EVENING CLOSE (6 pm) ═════════════════════════
  // Both read ops.np_today(), the same numbers as the Today list on the app's Home screen.
  async today() {
    const { data, error } = await this.db.rpc('np_today', {});
    if (error) throw new Error(error.message);
    return data;
  }
  isAdmin() { return this.user?.role === 'admin'; }
  appButton() { return this.ctx.appUrl ? [{ text: '📱 Open Today in the app', url: this.ctx.appUrl }] : null; }
  orderLine(o: any) {
    return `${esc(o.brand || '')} · ${esc(o.name)}${o.qty ? ` ${o.qty} pcs` : ''}`;
  }

  async sendBrief() {
    if (!this.isAdmin()) return;
    const t = await this.today();
    const first = esc(String(this.user.name || '').split(' ')[0]);
    const day = new Date(t.date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    const stage = (s: string) => STAGE_WORD[s] || s;
    const parts = [`☀️ <b>Good morning, ${first}</b> · ${day}`];
    if (t.due_week.length) parts.push(`\n📦 <b>Due this week (${t.due_week.length})</b>\n` + t.due_week.slice(0, 4).map((o: any) => `• ${this.orderLine(o)} · ${fmtDay(o.due_date)} · ${stage(o.stage)} ${o.pct}%`).join('\n') + (t.due_week.length > 4 ? `\n<i>+${t.due_week.length - 4} more</i>` : ''));
    if (t.late.length) parts.push(`\n🔴 <b>Late (${t.late.length})</b>\n` + t.late.slice(0, 3).map((o: any) => `• ${this.orderLine(o)} · ${o.days_late} day${o.days_late === 1 ? '' : 's'} late, at ${stage(o.stage)}`).join('\n') + (t.late.length > 3 ? `\n<i>+${t.late.length - 3} more</i>` : ''));
    if (t.stuck.length) parts.push(`\n🐢 <b>Not moving</b>\n` + t.stuck.slice(0, 3).map((o: any) => `• ${this.orderLine(o)} · ${o.days} days in ${stage(o.stage)}`).join('\n'));
    const money = [`In the bank <b>${inr(t.bank.balance)}</b>${t.bank.as_of ? ` <i>(statement till ${fmtDay(t.bank.as_of)})</i>` : ''}`];
    if (t.expected_week.amount > 0) money.push(`Expected this week <b>${inr(t.expected_week.amount)}</b> (${t.expected_week.count})`);
    if (t.unpaid_proformas.length) { const u = t.unpaid_proformas[0]; money.push(`<i>${esc(u.party || '')} ${inr(u.due)} is ${u.days} days unpaid (${esc(u.invoice_number)})</i>`); }
    parts.push(`\n💰 <b>Money</b>\n` + money.join('\n'));
    const waiting = [
      t.requests.length ? `${t.requests.length} order request${t.requests.length === 1 ? '' : 's'} from brands` : '',
      t.bank.to_link ? `${t.bank.to_link} bank row${t.bank.to_link === 1 ? '' : 's'} to link (${inr(t.bank.to_link_amount)})` : '',
      t.doubles ? `${t.doubles} possible double entr${t.doubles === 1 ? 'y' : 'ies'}` : '',
      t.unpaid_proformas.length > 1 ? `${t.unpaid_proformas.length} proformas unpaid 7+ days` : '',
    ].filter(Boolean);
    parts.push(waiting.length ? `\n🔎 <b>Waiting for you (${waiting.length})</b>\n` + waiting.map(w => `• ${w}`).join('\n') : `\n✅ Nothing waiting for you.`);
    const kb: any[] = [];
    const r1 = [];
    if (t.late.length) r1.push(b(`⏰ Late (${t.late.length})`, 'bf:late'));
    if (t.due_week.length) r1.push(b('📦 This week', 'bf:week'));
    if (r1.length) kb.push(r1);
    if (t.requests.length) kb.push([b(`🤝 Brand requests (${t.requests.length})`, 'bf:req')]);
    if (t.unpaid_proformas.length) kb.push([b('🧾 Unpaid proformas', 'bf:unpaid')]);
    const app = this.appButton(); if (app) kb.push(app);
    return this.say(parts.join('\n'), kb);
  }

  async sendClose() {
    if (!this.isAdmin()) return;
    const t = await this.today();
    const day = new Date(t.date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    const work = Object.entries(t.day.work || {}).sort((a: any, z: any) => z[1] - a[1]).map(([k, v]) => `${WORK_TYPE_WORD[k] || k} ${v}`).join(' · ');
    const lines = [
      `🌙 <b>Close the day</b> · ${day}`,
      `🧵 Work: ${work || 'nothing logged'}${t.day.rejected ? ` · ❌ ${t.day.rejected} rejected` : ''}`,
      `🚚 Dispatched: ${t.day.dispatched ? `${t.day.dispatched} pcs · ${t.day.dispatched_orders} order${t.day.dispatched_orders === 1 ? '' : 's'}` : 'nothing'}`,
      `💰 Money in: <b>${inr(t.day.money_in)}</b>`,
      `💸 Money out: <b>${inr(t.day.money_out)}</b>${t.day.expenses ? ` · ${t.day.expenses} expense${t.day.expenses === 1 ? '' : 's'}` : ''}`,
    ];
    const toTag = t.day.to_tag || [];
    if (!toTag.length) { lines.push('\n👍 No loose ends.'); return this.say(lines.join('\n'), [[b('✅ Close the day', 'cl:done')]]); }
    lines.push(`\n<b>${toTag.length === 1 ? 'One loose end' : `${toTag.length} loose ends`}</b>: ${toTag.length === 1 ? 'this expense has' : 'these expenses have'} no category yet. Tap one:`);
    await this.say(lines.join('\n'));
    for (const e of toTag) {
      await this.say(`${inr(e.amount)}${e.payee ? ` · <b>${esc(e.payee)}</b>` : ''}${e.logged_by ? ` <i>(${esc(e.logged_by)})</i>` : ''}`,
        [...rows(QUICK_CATS.map(c => b(`${CAT_ICON[c]} ${c}`, `cl:c:${e.id}:${EXPENSE_CATEGORIES.indexOf(c)}`)), 2), [b('🧾 Leave as Miscellaneous', `cl:c:${e.id}:${EXPENSE_CATEGORIES.indexOf('Miscellaneous')}`)]]);
    }
    return this.say('When you’re done:', [[b('✅ Close the day', 'cl:done')]]);
  }

  async dayButton(data: string) {
    if (!this.isAdmin()) return this.say('Only the admin can use this.');
    const parts = data.split(':');
    const t = parts[0] === 'bf' ? await this.today() : null;
    const stage = (s: string) => STAGE_WORD[s] || s;
    if (data === 'bf:late') return this.say(`🔴 <b>Late orders</b>\n` + (t.late.map((o: any) => `• ${this.orderLine(o)} · due ${fmtDay(o.due_date)} (${o.days_late}d late) · ${stage(o.stage)}`).join('\n') || 'None 🎉'));
    if (data === 'bf:week') return this.say(`📦 <b>Due this week</b>\n` + (t.due_week.map((o: any) => `• ${this.orderLine(o)} · ${fmtDay(o.due_date)} · ${stage(o.stage)} ${o.pct}%`).join('\n') || 'Nothing due 🎉'));
    if (data === 'bf:unpaid') return this.say(`🧾 <b>Proformas unpaid 7+ days</b>\n` + t.unpaid_proformas.map((u: any) => `• ${esc(u.party || '')} · ${esc(u.invoice_number)} · ${inr(u.due)} · ${u.days} days`).join('\n'));
    if (data === 'bf:req') {
      if (!t.requests.length) return this.say('No brand requests waiting 🎉');
      for (const r of t.requests) await this.say(`🤝 <b>${esc(r.brand || '')}</b> wants ${esc(r.name)} × ${r.qty}${r.due_date ? ` by ${fmtDay(r.due_date)}` : ''}`,
        [[b('✅ Accept + proforma PDF', `bf:acc:${r.id}:pf`)], [b('✅ Accept only', `bf:acc:${r.id}:no`)]]);
      return;
    }
    if (parts[1] === 'acc') {
      const id = parts[2];
      const { data: p, error } = await this.db.from('products').update({ client_request: false }).eq('id', id).select('id, brand_id, po_number, name').maybeSingle();
      if (error || !p) return this.say(`⚠️ ${esc(error?.message || 'That request is gone.')}`);
      let note = '';
      if (parts[3] === 'pf') {
        const key = (p.po_number || '').trim() ? `PO:${p.brand_id || 'none'}|${p.po_number.trim().toUpperCase()}` : `P:${p.id}`;
        const { data: pf, error: e2 } = await this.ctx.acc.rpc('create_order_proforma', { p_order_key: key });
        if (e2) note = `\n⚠️ Proforma not made: ${esc(e2.message)}`;
        else note = (await this.sendProformaPdf(pf.id, pf.number, pf.total)) ? `\n📋 Proforma ${esc(pf.number)}: PDF above 👆` : `\n📋 Proforma ${esc(pf.number)} made.`;
      }
      return this.say(`✅ Accepted: ${esc(p.name)}.${note}`);
    }
    if (parts[0] === 'cl' && parts[1] === 'c') {
      const cat = EXPENSE_CATEGORIES[Number(parts[3])] || 'Miscellaneous';
      const { error } = await this.ctx.acc.rpc('bot_set_expense_category', { p_id: parts[2], p_category: cat });
      if (error) return this.say(`⚠️ ${esc(error.message)}`);
      // mark it as looked at, so it doesn't come back as a loose end
      if (cat === 'Miscellaneous') await this.ctx.acc.from('expenses').update({ description: 'Checked at close' }).eq('id', parts[2]).is('description', null);
      return this.say(`${CAT_ICON[cat] || '✓'} ${esc(cat)}`);
    }
    if (data === 'cl:done') {
      const { data: r, error } = await this.db.rpc('np_close_day', { p_by: this.user.name });
      if (error) return this.say(`⚠️ ${esc(error.message)}`);
      const streak = `🔥 <b>${r.streak} day${r.streak === 1 ? '' : 's'}</b> closed in a row`;
      if (r.already_by && r.already_by !== this.user.name) return this.say(`${esc(r.already_by)} already closed today. ${streak}. Good night!`);
      return this.say(`${streak}. Good night! 🌙`);
    }
  }

  // ══ EXPENSES ═════════════════════════════════════════════════════════════
  // Send a payment screenshot (or type "paid 500 thread for cayani") → it reads
  // amount, payee, date and UTR, asks what it was for, and saves it into the
  // invoice ERP's Expenses with its journal entry. Then it asks for the bill.
  async expStart() {
    if (!this.isStaff()) return this.say('Only the admin, partners and floor managers can log expenses.', this.menuButtons());
    this.st = { flow: 'exp', d: { date: iso(this.now()) }, await: 'exp_shot' };
    await this.save();
    return this.say('💸 Send the <b>payment screenshot</b> 📸\nor type the amount and what it was for, e.g. <code>500 thread for cayani</code>\n<i>Add “cash” if it was paid in cash.</i>', [[b('✖ Cancel', 'x')]]);
  }

  pickFile(msg: any) {
    if (msg.photo?.length) {
      const fit = [...msg.photo].filter((p: any) => !p.file_size || p.file_size <= 1_000_000);   // OCR takes files up to 1 MB
      const ph = fit.length ? fit[fit.length - 1] : msg.photo[msg.photo.length - 1];
      return { file_id: ph.file_id, file_uid: ph.file_unique_id, ext: 'jpg', name: 'screenshot.jpg', size: ph.file_size || 0 };
    }
    const doc = msg.document;
    if (doc && (/^image\//.test(doc.mime_type || '') || doc.mime_type === 'application/pdf')) {
      const ext = doc.mime_type === 'application/pdf' ? 'pdf' : (String(doc.file_name || '').split('.').pop() || 'jpg').toLowerCase();
      return { file_id: doc.file_id, file_uid: doc.file_unique_id, ext, name: doc.file_name || `file.${ext}`, size: doc.file_size || 0 };
    }
    return null;
  }

  async onMedia(msg: any) {
    if (!(await this.auth())) return this.say('👋 Connect first: open the Needle Point app → <b>📲 Telegram</b> → <b>Connect</b>, then send the code here.');
    await this.load();
    const f = this.pickFile(msg);
    if (!f) return this.say('I can read photos, image files and PDFs.');
    if (this.st.flow === 'exp' && this.st.await === 'exp_bill') return this.expSaveBill(f);
    if (!this.isStaff()) return this.say('Photos here are for logging expenses, which only the admin, partners and floor managers can do.', this.menuButtons());
    if (this.st.flow && this.st.flow !== 'exp' && (this.st.confirm || this.st.await)) await this.say('ℹ️ Left the earlier entry unsaved; reading this screenshot instead.');
    await this.ctx.tg('sendChatAction', { chat_id: this.chatId, action: 'typing' }).catch(() => {});

    const d: any = { date: iso(this.now()), method: 'UPI', src: 'shot', file_id: f.file_id, file_uid: f.file_uid, ext: f.ext, fname: f.name };
    const caption = String(msg.caption || '').trim();
    if (caption) {
      const te = parseTypedExpense(caption) || parseTypedExpense('exp ' + caption);
      if (te) { d.amount = te.amount; d.note = te.note || null; if (/\b(cash|nakad)\b/i.test(caption)) d.method = 'Cash'; }
      else d.note = caption;
    }
    let r: any = null;
    if (f.size <= 1_000_000 && this.ctx.ocr && this.ctx.download) {
      try {
        const file = await this.ctx.download(f.file_id);
        const text = await this.ctx.ocr(file.bytes, f.name);
        if (text) r = readReceipt(text, this.now());
      } catch (e) { console.warn('ocr failed', e); }
    }
    if (r) {
      if (d.amount == null && r.amount) d.amount = r.amount;
      d.payee = r.payee; d.ref = r.ref; if (r.date) d.date = r.date;
      if (!d.note && r.remarks) d.note = r.remarks;   // remark typed while paying, e.g. "sunil adv"

      d.read = true;
    }
    this.st = { flow: 'exp', d };

    // already logged? (same screenshot forwarded, or same UTR)
    const { data: dup } = await this.ctx.acc.rpc('bot_find_expense_dup', { p_file_uid: d.file_uid, p_reference: d.ref || null });
    if (dup?.id) {
      await this.save();
      return this.say(`⚠️ <b>Already logged</b>${dup.logged_by ? ` by ${esc(dup.logged_by)}` : ''} on ${fmtDay(dup.expense_date)}:\n${inr(dup.amount)} · ${esc(dup.category)}${dup.description ? ` · ${esc(dup.description)}` : ''}${dup.payee ? ` · ${esc(dup.payee)}` : ''}\n\nLog it again?`,
        [[b('➕ Log again anyway', 'e:dupok')], [b('✖ No, skip it', 'x')]]);
    }
    if (r?.failed) {
      await this.save();
      return this.say('⚠️ This screenshot looks like a <b>failed or pending</b> payment. Log it anyway?', [[b('Log anyway', 'e:warnok')], [b('✖ Skip', 'x')]]);
    }
    if (r?.received) {
      await this.save();
      return this.say('⚠️ This looks like money <b>received</b>, not paid. Expenses are for money going out. Log it as an expense anyway?', [[b('Log anyway', 'e:warnok')], [b('✖ Skip', 'x')]]);
    }
    return this.expNext();
  }

  async expNext() {
    const d = this.st.d;
    if (!d.amount) {
      this.st.await = 'exp_amount'; await this.save();
      const intro = d.src === 'shot' ? (d.read ? 'I couldn\'t read the amount on that screenshot.' : 'Got the screenshot.') : '';
      return this.say(`${intro ? intro + '\n' : ''}How much was paid? Type the amount, e.g. <code>1250</code>${d.src === 'shot' ? '\n<i>You can add what it was for too: <code>1250 courier to mumbai</code></i>' : ''}`, [[b('✖ Cancel', 'x')]]);
    }
    if (!d.category) {
      d.category = guessCategory(`${d.note || ''} ${d.payee || ''}`);
      if (!d.category && d.payee) {
        const { data: last } = await this.ctx.acc.rpc('bot_last_category', { p_payee: d.payee });
        if (last) { d.category = last; d.learned = true; }
      }
    }
    if (!d.note && !d.askedNote) {
      d.askedNote = true; this.st.await = 'exp_note'; await this.save();
      return this.say(`${this.expHeadline()}\n\n<b>What was it for?</b> Type it, e.g. <code>thread for cayani</code>\n<i>or just tap a category:</i>`,
        [...rows(EXPENSE_CATEGORIES.map((c, i) => b(`${CAT_ICON[c]} ${c}`, `ec:${i}`)), 2), [b('Skip', 'e:skipnote'), b('✖ Cancel', 'x')]]);
    }
    if (!d.category) {
      this.st.await = null; await this.save();
      return this.say(`${this.expHeadline()}\nWhich category?`, [...rows(EXPENSE_CATEGORIES.map((c, i) => b(`${CAT_ICON[c]} ${c}`, `ec:${i}`)), 2), [b('✖ Cancel', 'x')]]);
    }
    return this.expConfirm();
  }

  expHeadline() {
    const d = this.st.d;
    return `💸 <b>${d.amount ? inr2(d.amount) : '₹ ?'}</b>${d.payee ? ` to <b>${esc(d.payee)}</b>` : ''} · ${fmtDay(d.date)}`;
  }

  async expConfirm() {
    const d = this.st.d;
    this.st.await = null; this.st.confirm = true; await this.save();
    const bank = d.method !== 'Cash';
    const lines = [
      `💸 <b>${inr2(d.amount)}</b> · ${bank ? '🏦 Bank / UPI' : '💵 Cash'}`,
      d.payee ? `To: <b>${esc(d.payee)}</b>` : '',
      d.note ? `For: ${esc(d.note)}` : '',
      `Category: ${CAT_ICON[d.category] || ''} <b>${esc(d.category)}</b>${d.learned ? ' <i>(same as last time)</i>' : ''}`,
      `Date: ${fmtDay(d.date)}${d.ref ? ` · UTR ${esc(d.ref)}` : ''}`,
      d.file_id ? '📎 Screenshot will be attached' : '',
    ].filter(Boolean);
    return this.say(lines.join('\n'), [
      [b('✅ Save', 'e:save')],
      [b('🏷 Category', 'e:cat'), b('✏️ Amount', 'e:amt')],
      [b('📝 Note', 'e:note'), b('📅 Date', 'e:date')],
      [b(bank ? '💵 It was cash' : '🏦 It was bank/UPI', 'e:method'), b('✖ Cancel', 'x')],
    ]);
  }

  async expTyped(a: string, text: string) {
    const d = this.st.d;
    const t = text.trim();
    if (a === 'exp_shot' || a === 'exp_amount') {
      const te = parseTypedExpense(t) || parseTypedExpense('exp ' + t);
      if (!te) return this.say('Type the amount as a number, e.g. <code>1250</code>, or tap Cancel.', [[b('✖ Cancel', 'x')]]);
      d.amount = te.amount;
      if (te.note) { d.note = te.note; d.category = null; }
      if (a === 'exp_shot') { d.method = te.method; d.src = 'typed'; }
      else if (/\b(cash|nakad)\b/i.test(t)) d.method = 'Cash';
      this.st.await = null;
      return d.confirmed ? this.expConfirm() : this.expNext();
    }
    if (a === 'exp_note') {
      d.note = t.slice(0, 200);
      const g = guessCategory(t);
      if (g) { d.category = g; d.learned = false; }
      this.st.await = null;
      return d.confirmed ? this.expConfirm() : this.expNext();
    }
    if (a === 'exp_date') {
      const day = parsePastDate(t, this.now());
      if (!day) return this.say('I couldn\'t read that date. Try <code>today</code>, <code>yesterday</code> or <code>8 dec</code>.', [[b('✖ Cancel', 'x')]]);
      d.date = day; this.st.await = null;
      return this.expConfirm();
    }
    if (a === 'exp_bill') { await this.reset(); return this.say('OK, no bill.', this.menuButtons()); }
    return this.onFreeText(text);
  }

  async expButton(k: string, v: string) {
    const d = this.st.d || {};
    if (k === 'ec') { d.category = EXPENSE_CATEGORIES[Number(v)] || 'Miscellaneous'; d.learned = false; d.askedNote = true; this.st.await = null; return this.expConfirm(); }
    if (k !== 'e') return;
    if (v === 'dupok' || v === 'warnok') return this.expNext();
    if (v === 'skipnote') { this.st.await = null; return this.expNext(); }
    d.confirmed = true;
    if (v === 'cat') { await this.save(); return this.say('Which category?', [...rows(EXPENSE_CATEGORIES.map((c, i) => b(`${CAT_ICON[c]} ${c}`, `ec:${i}`)), 2), [b('✖ Cancel', 'x')]]); }
    if (v === 'amt') { this.st.await = 'exp_amount'; await this.save(); return this.say('Type the correct amount:', [[b('✖ Cancel', 'x')]]); }
    if (v === 'note') { this.st.await = 'exp_note'; await this.save(); return this.say('Type what it was for:', [[b('✖ Cancel', 'x')]]); }
    if (v === 'date') {
      this.st.await = 'exp_date'; await this.save();
      return this.say('Which day? Tap or type, e.g. <code>8 dec</code>', [[b('Today', `e:d0`), b('Yesterday', `e:d1`)], [b('✖ Cancel', 'x')]]);
    }
    if (v === 'd0' || v === 'd1') { const t = new Date(this.now()); t.setDate(t.getDate() - Number(v[1])); d.date = iso(t); return this.expConfirm(); }
    if (v === 'method') { d.method = d.method === 'Cash' ? 'UPI' : 'Cash'; return this.expConfirm(); }
    if (v === 'save') return this.expSave();
    if (v === 'nobill') { await this.reset(); return this.say('👍 Done.', this.menuButtons()); }
    if (v === 'undo') return this.expUndo();
  }

  async bizId() {
    const { data } = await this.ctx.acc.from('integration_settings').select('ops_business_id').eq('id', 1).maybeSingle();
    if (data?.ops_business_id) return data.ops_business_id;
    const { data: bz } = await this.ctx.acc.from('businesses').select('id').order('created_at').limit(1);
    return bz?.[0]?.id || 'unknown';
  }

  async upload(fileId: string, folder: string, ext: string) {
    const file = await this.ctx.download(fileId);
    const biz = await this.bizId();
    const path = `${biz}/${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const type = ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const { error } = await this.ctx.acc.storage.from('expense-attachments').upload(path, file.bytes, { contentType: type, upsert: false });
    if (error) throw new Error(`Couldn't store the file: ${error.message}`);
    return path;
  }

  async expSave() {
    const d = this.st.d;
    if (!d?.amount) return this.say('That entry has expired.', this.menuButtons());
    let attachment_path = null;
    if (d.file_id) {
      try { attachment_path = await this.upload(d.file_id, 'telegram', d.ext || 'jpg'); }
      catch (e: any) { await this.say(`⚠️ ${esc(e.message)} Saving the expense without it.`); }
    }
    const { data: r, error } = await this.ctx.acc.rpc('bot_save_expense', { p: {
      amount: d.amount, category: d.category || 'Miscellaneous', description: d.note || '', expense_date: d.date,
      method: d.method === 'Cash' ? 'Cash' : 'UPI', reference: d.ref || '', payee: d.payee || '',
      attachment_path, attachment_name: attachment_path ? (d.fname || 'screenshot.jpg') : '', logged_by: this.user.name, tg_file_uid: d.file_uid || '',
    } });
    if (error) throw new Error(error.message);
    // If a bank import already booked this payment, the bank row now points at this expense
    // instead of counting it twice (needs the invoice ERP's 006_bank_no_double.sql; skipped without it).
    if (r.journal_posted) {
      const { data: je } = await this.ctx.acc.from('journal_entries').select('id').eq('source', 'expense').eq('source_id', r.id).maybeSingle();
      if (je?.id) await this.ctx.acc.rpc('absorb_bank_import', { p_journal_id: je.id }).then(() => {}, () => {});
    }
    this.st = { flow: 'exp', await: 'exp_bill', d: { id: r.id } };
    await this.save();
    return this.say(`✅ <b>Saved</b> · ${inr2(d.amount)} · ${CAT_ICON[d.category] || ''} ${esc(d.category)}${d.payee ? ` · ${esc(d.payee)}` : ''} · ${fmtDay(d.date)}\n<i>It's in the invoice ERP under Expenses${r.journal_posted ? ' and the books' : ''}.</i>${r.journal_posted ? '' : '\n⚠️ Journal entry not posted (an account is missing in the Chart of Accounts). Post it later from Journal Health.'}\n\n🧾 <b>Got a bill for this?</b> Send a photo or PDF of it now.`,
      [[b('No bill', 'e:nobill'), b('↩️ Undo', 'e:undo')]]);
  }

  async expSaveBill(f: any) {
    const id = this.st.d?.id;
    const path = await this.upload(f.file_id, 'bills', f.ext);
    const { error } = await this.ctx.acc.from('expenses').update({ bill_path: path, bill_name: f.name }).eq('id', id);
    if (error) throw new Error(error.message);
    await this.reset();
    return this.say('🧾 Bill saved with the expense.', this.menuButtons());
  }

  async expUndo() {
    const id = this.st.d?.id;
    const { data, error } = await this.ctx.acc.rpc('bot_delete_expense', { p_id: id });
    await this.reset();
    if (error) return this.say(`⚠️ ${esc(error.message)}`, this.menuButtons());
    const files = [data?.attachment_path, data?.bill_path].filter(Boolean);
    if (files.length) await this.ctx.acc.storage.from('expense-attachments').remove(files).catch(() => {});
    return this.say('↩️ Removed. Nothing was saved.', this.menuButtons());
  }

  async expSummary() {
    if (!this.isStaff()) return this.say('Only the admin, partners and floor managers can see expenses.', this.menuButtons());
    await this.reset();
    const { data: s, error } = await this.ctx.acc.rpc('bot_expense_summary', { p_today: iso(this.now()) });
    if (error) throw new Error(error.message);
    const month = this.now().toLocaleDateString('en-IN', { month: 'long' });
    const cats = (s.by_category || []).map((c: any) => `${CAT_ICON[c.category] || '•'} ${esc(c.category)}: ${inr(c.total)}`).join('\n');
    const ppl = (s.by_person || []).map((p: any) => `${esc(p.name)}: ${inr(p.total)}`).join(' · ');
    const last = (s.last || []).map((e: any) => `• ${fmtDay(e.expense_date)} ${inr(e.amount)} ${esc(e.description || e.payee || e.category)}${e.logged_by ? ` <i>(${esc(e.logged_by)})</i>` : ''}`).join('\n');
    return this.say(`📊 <b>Spent</b>\nToday: <b>${inr(s.today)}</b> (${s.today_count} entr${s.today_count === 1 ? 'y' : 'ies'})\n${month}: <b>${inr(s.month)}</b>${cats ? `\n\n${cats}` : ''}${ppl ? `\n\n👤 ${ppl}` : ''}${last ? `\n\n<b>Latest</b>\n${last}` : ''}`, [[b('💸 Add expense', 'm:exp'), b('🏠 Menu', 'menu')]]);
  }

  // ══ CONNECT ══════════════════════════════════════════════════════════════
  async linkAccount(code: string) {
    const { data: c } = await this.db.from('telegram_link_codes').select('*').eq('code', code).maybeSingle();
    if (!c || new Date(c.expires_at) < new Date()) return this.say('That code has expired or is wrong. Get a new one in the app: 📲 Telegram → Connect.');
    const tgName = [this.from.first_name, this.from.last_name].filter(Boolean).join(' ') || this.from.username || '';
    const { error } = await this.db.from('telegram_users').upsert({ tg_user_id: this.from.id, tg_name: tgName, name: c.name, role: c.role, employee_id: c.employee_id, access_pin_id: c.access_pin_id, active: true, linked_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    await this.db.from('telegram_link_codes').delete().eq('code', code);
    this.user = { name: c.name, role: c.role, employee_id: c.employee_id };
    return this.menu(`✅ Connected as <b>${esc(c.name)}</b>.`);
  }
}

// small helper used in several places
function sizesText(s: Record<string, number>) { return sizeEntries(s).map(([k, v]) => k === 'FREE' ? `${v}` : `${k}${v}`).join(' '); }

