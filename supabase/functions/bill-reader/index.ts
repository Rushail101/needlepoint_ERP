// bill-reader — OCR for scanned supplier bills and photos, used by the invoice app's
// "Read a supplier bill" on Purchase Bills. PDFs made by billing software are read in the
// browser and never come here.
//
// Uses the same OCR_SPACE_API_KEY secret as the Telegram expense bot. Deploy:
//   supabase functions deploy bill-reader
// (keeps JWT checking on: the invoice app calls it with its signed-in Supabase key)
//
// POST { file: <base64>, filetype: 'JPG' | 'PNG' | 'PDF' }  →  { text } or { error }

const OCR_KEY = Deno.env.get('OCR_SPACE_API_KEY') || '';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST a bill' }, 405);
  if (!OCR_KEY) return json({ error: 'Scanned bills need the OCR key: run  supabase secrets set OCR_SPACE_API_KEY=…  (the same one the Telegram bot uses).' });
  let body: { file?: string; filetype?: string };
  try { body = await req.json(); } catch { return json({ error: 'Send JSON: { file, filetype }' }, 400); }
  const b64 = String(body.file || '');
  const type = String(body.filetype || 'JPG').toUpperCase();
  if (!b64) return json({ error: 'No file sent.' }, 400);
  if (b64.length > 1_400_000) return json({ error: 'The file is over 1 MB, which the OCR service can\'t take. Try a smaller photo.' });
  if (!['JPG', 'PNG', 'PDF', 'WEBP'].includes(type)) return json({ error: 'Send a JPG, PNG or PDF.' }, 400);

  const mime = type === 'PDF' ? 'application/pdf' : type === 'PNG' ? 'image/png' : type === 'WEBP' ? 'image/webp' : 'image/jpeg';
  const form = new FormData();
  form.append('base64Image', `data:${mime};base64,${b64}`);
  form.append('filetype', type === 'WEBP' ? 'JPG' : type);
  form.append('language', 'eng');
  form.append('OCREngine', '2');
  form.append('scale', 'true');
  form.append('isTable', 'true');            // keeps each printed row on one line
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45000);
  try {
    const r = await fetch('https://api.ocr.space/parse/image', { method: 'POST', headers: { apikey: OCR_KEY }, body: form, signal: ctl.signal });
    const j = await r.json().catch(() => null);
    if (!j) return json({ error: 'The OCR service didn\'t answer. Try again in a minute.' });
    if (j.IsErroredOnProcessing) return json({ error: `Couldn't read it: ${[].concat(j.ErrorMessage || []).join(' ') || 'unknown error'}` });
    const text = (j.ParsedResults || []).map((p: { ParsedText?: string }) => p.ParsedText || '').join('\n').trim();
    return json({ text });
  } catch (e) {
    return json({ error: (e as Error).name === 'AbortError' ? 'Reading the bill took too long. Try a clearer or smaller picture.' : 'Couldn\'t reach the OCR service.' });
  } finally { clearTimeout(timer); }
});
