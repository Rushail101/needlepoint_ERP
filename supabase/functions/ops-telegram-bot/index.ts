// Telegram bot webhook. Deploy:  supabase functions deploy ops-telegram-bot --no-verify-jwt
// Secrets: NP_TELEGRAM_BOT_TOKEN (same bot as the alerts), NP_TG_WEBHOOK_SECRET (any long random text).
// Optional: OCR_SPACE_API_KEY (free key from ocr.space/ocrapi) so payment screenshots are read
// automatically. Without it the bot still saves screenshots and just asks for the amount.
// One-time setup: open  https://<project-ref>.supabase.co/functions/v1/ops-telegram-bot?setup=<NP_TG_WEBHOOK_SECRET>
// in a browser. That points Telegram at this function and saves the bot's username for the app.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { handleUpdate, runScheduled } from './bot.ts';
import * as pdfLib from 'npm:pdf-lib@1.17.1';
import { sendTelegram } from '../_shared.ts';

const TOKEN = Deno.env.get('NP_TELEGRAM_BOT_TOKEN') ?? '';
const SECRET = Deno.env.get('NP_TG_WEBHOOK_SECRET') ?? '';
const SB_URL = Deno.env.get('SUPABASE_URL')!;
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const OCR_KEY = Deno.env.get('OCR_SPACE_API_KEY') ?? '';

const db = createClient(SB_URL, SB_KEY, { db: { schema: 'ops' }, auth: { persistSession: false } });
const acc = createClient(SB_URL, SB_KEY, { db: { schema: 'accounts_erp' }, auth: { persistSession: false } });

// Send a file (e.g. a proforma PDF) into a chat.
async function sendDocument(chatId: number | string, bytes: Uint8Array, filename: string, caption = '') {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', new Blob([bytes], { type: 'application/pdf' }), filename);
  if (caption) { form.append('caption', caption); form.append('parse_mode', 'HTML'); }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: form });
  const j = await r.json().catch(() => null);
  if (!j?.ok) throw new Error(j?.description || `sendDocument failed (${r.status})`);
  return j;
}

async function tg(method: string, body: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.warn(`telegram ${method} failed`, j.description);
  return j;
}

// Download a file someone sent the bot (photos, PDFs). Telegram allows up to 20 MB.
async function download(fileId: string) {
  const f = await tg('getFile', { file_id: fileId });
  const path = f?.result?.file_path;
  if (!path) throw new Error('Telegram did not return the file');
  const r = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${path}`);
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  return { bytes: new Uint8Array(await r.arrayBuffer()), path };
}

// Read the text on a screenshot with OCR.space (free: 25,000 a month, files up to 1 MB).
async function ocr(bytes: Uint8Array, filename: string): Promise<string | null> {
  if (!OCR_KEY) return null;
  const ext = (filename.split('.').pop() || 'jpg').toUpperCase();
  const form = new FormData();
  form.append('file', new Blob([bytes]), filename);
  form.append('filetype', ext === 'JPEG' ? 'JPG' : ext);
  form.append('language', 'eng');
  form.append('OCREngine', '2');
  form.append('scale', 'true');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch('https://api.ocr.space/parse/image', { method: 'POST', headers: { apikey: OCR_KEY }, body: form, signal: ctl.signal });
    const j = await r.json().catch(() => null);
    if (!j || j.IsErroredOnProcessing) { console.warn('ocr error', j?.ErrorMessage); return null; }
    return (j.ParsedResults || []).map((p: any) => p.ParsedText || '').join('\n').trim() || null;
  } catch (e) { console.warn('ocr failed', e); return null; }
  finally { clearTimeout(timer); }
}

const page = (title: string, text: string, ok = true) => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;max-width:560px;margin:40px auto;padding:0 16px">
   <h2>${ok ? '✅' : '⚠️'} ${title}</h2><p style="line-height:1.6">${text}</p></body>`,
  { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

Deno.serve(async (req) => {
  const url = new URL(req.url);

  // ── one-time setup from a browser ──
  if (req.method === 'GET') {
    if (!TOKEN || !SECRET) return page('Secrets missing', 'Set NP_TELEGRAM_BOT_TOKEN and NP_TG_WEBHOOK_SECRET with <code>supabase secrets set</code>, then open this link again.', false);
    if (url.searchParams.get('setup') !== SECRET) return new Response('Not found', { status: 404 });
    const hook = `${SB_URL}/functions/v1/ops-telegram-bot`;
    const set = await tg('setWebhook', { url: hook, secret_token: SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    if (!set.ok) return page('Telegram refused the webhook', String(set.description || 'Check NP_TELEGRAM_BOT_TOKEN.'), false);
    const me = await tg('getMe', {});
    const username = me?.result?.username || '';
    if (username) await db.from('ops_settings').upsert({ key: 'telegram_bot_username', value: username, updated_at: new Date().toISOString() });
    await tg('setMyCommands', { commands: [
      { command: 'menu', description: 'What can I do?' },
      { command: 'log', description: 'Log work' },
      { command: 'order', description: 'New order' },
      { command: 'expense', description: 'Log an expense (or just send a payment screenshot)' },
      { command: 'spent', description: 'Expenses today and this month' },
      { command: 'cancel', description: 'Cancel what I was doing' },
    ] });
    return page('Bot connected', `@${username} now answers messages. Each person connects from the Needle Point app → <b>📲 Telegram</b>.`);
  }

  // ── 10 am brief / 6 pm close, from the schedule (supabase/today_schedule.sql) ──
  const digestSecret = Deno.env.get('NP_DIGEST_SECRET') ?? '';
  if (req.method === 'POST' && digestSecret && req.headers.get('x-digest-secret') === digestSecret) {
    const body = await req.json().catch(() => ({}));
    const job = String(body?.job || '');
    if (!['brief', 'close'].includes(job)) return new Response('Unknown job', { status: 400 });
    const result = await runScheduled(job, { db, acc, tg, download, ocr, sendDocument, pdfLib, appUrl: Deno.env.get('NP_APP_URL') || '', alert: (t: string) => sendTelegram(t, 'HTML') });
    return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
  }

  // ── updates from Telegram ──
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!SECRET || req.headers.get('x-telegram-bot-api-secret-token') !== SECRET) return new Response('Forbidden', { status: 403 });
  const update = await req.json().catch(() => null);
  if (!update) return new Response('ok');
  // "/log" and "/order" are shortcuts for the menu buttons
  const text = update.message?.text;
  if (typeof text === 'string') {
    if (/^\/log(@\w+)?$/i.test(text.trim())) update.callback_query = { id: '0', from: update.message.from, message: { chat: update.message.chat }, data: 'm:log' };
    if (/^\/order(@\w+)?$/i.test(text.trim())) update.callback_query = { id: '0', from: update.message.from, message: { chat: update.message.chat }, data: 'm:order' };
    if (update.callback_query) delete update.message;
  }
  await handleUpdate(update, { db, acc, tg, download, ocr, sendDocument, pdfLib, appUrl: Deno.env.get('NP_APP_URL') || '', alert: (t: string) => sendTelegram(t, 'HTML') });
  return new Response('ok');
});
