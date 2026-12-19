'use strict';
// Genesis AI image gateway: FLUX.2 [klein] 4B (Apache 2.0) hosted by Cloudflare Workers AI. Zero dependencies (Node 18+).
//
// The Cloudflare token lives only here (CF_API_TOKEN), never in a browser, an APK or js/config.js. The model does three jobs with one call:
//   create   prompt only                         -> a new picture
//   edit     prompt + 1 reference picture        -> change that picture (restyle, new background, add or remove something)
//   combine  prompt + 2 to 4 reference pictures  -> "take the subject of image 1 and style it like image 0"
//
//   GET  /api/ai/image/health  -> { ok, ready, neuronsLeft, limits }       (no auth: lets the app say "off" honestly)
//   POST /api/ai/image         -> { ok, image(base64), mime, width, height, seed, neurons, remainingToday, neuronsLeft }  (signed in)
//        body: { prompt, width?, height?, seed?, guidance?, refs?: [dataUrl|base64 x up to 4, each at most 512 px on a side] }
//
// Environment:
//   CF_ACCOUNT_ID, CF_API_TOKEN   required (token needs "Workers AI: Read" only)
//   CF_IMAGE_MODEL                default @cf/black-forest-labs/flux-2-klein-4b
//   AI_IMAGE_DAILY_NEURONS        default 9000. Cloudflare's free allowance is 10,000 neurons a day, so this stops BEFORE paid use.
//   AI_IMAGE_DAILY_PER_USER       default 6 pictures per person per UTC day (so one person cannot use the whole allowance)
//   SUPABASE_URL, SUPABASE_ANON_KEY, AI_ALLOWED_ORIGINS, AI_REQUIRE_AUTH   same meaning as in ai-gateway.js
//   AI_IMAGE_USAGE_FILE           default /tmp/genesis-image-usage.json (free hosts wipe it on restart: the Cloudflare dashboard is the hard stop)
const crypto = require('crypto');
const fs = require('fs');

const ACCOUNT_URL = 'https://api.cloudflare.com/client/v4/accounts/';
const DEFAULT_MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
const MAX_BODY = 1800 * 1024;
const MAX_REFS = 4, REF_SIDE = 512, MAX_REF_BYTES = 420 * 1024;
const MIN_SIDE = 256, MAX_SIDE = 1920, DEF_W = 1024, DEF_H = 576;
const NEURONS_PER_OUT_TILE = 26.05, NEURONS_PER_IN_TILE = 5.4;   /* Cloudflare's published prices per 512 x 512 tile */
const POLICY = /(?:\b(?:nude|naked|nsfw|sexual|porn\w*|explicit)\b[\s\S]{0,60}\b(?:child|children|kid|kids|minor|minors|teen|teens|underage|schoolgirl|schoolboy|toddler|baby)\b|\b(?:child|children|kid|kids|minor|minors|teen|teens|underage|schoolgirl|schoolboy|toddler|baby)\b[\s\S]{0,60}\b(?:nude|naked|nsfw|sexual|porn\w*|explicit)\b)/i;

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const day = (t) => new Date(t).toISOString().slice(0, 10);
const snap = (v, def) => { v = Math.round(Number(v)); if (!isFinite(v)) v = def; v = Math.min(MAX_SIDE, Math.max(MIN_SIDE, v)); return Math.round(v / 16) * 16; };
const tiles = (w, h) => Math.ceil(w / 512) * Math.ceil(h / 512);
/** What one picture costs in Cloudflare "neurons" (rounded up, so the daily stop errs on the early side). */
const neuronsFor = (w, h, refs) => Math.ceil(tiles(w, h) * NEURONS_PER_OUT_TILE + (refs || 0) * NEURONS_PER_IN_TILE);

/** Width and height of a PNG or JPEG from its bytes; null when it is neither. */
function imageInfo(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: 'image/png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { mime: 'image/jpeg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + len;
    }
    return { mime: 'image/jpeg', w: 0, h: 0 };
  }
  return null;
}
function sniffOut(b64) { return /^\/9j\//.test(b64) ? 'image/jpeg' : /^UklGR/.test(b64) ? 'image/webp' : 'image/png'; }

/** Checks and tidies a request body. Returns { error, code } or the values the model is called with. */
function parseRequest(body) {
  body = body && typeof body === 'object' ? body : {};
  const prompt = clean(body.prompt, 1000);
  if (prompt.length < 3) return { error: 'Describe the picture you want (at least a few words).', code: 'bad_request' };
  if (POLICY.test(prompt)) return { error: 'That description is not something Genesis can make.', code: 'policy' };
  const width = snap(body.width, DEF_W), height = snap(body.height, DEF_H);
  const raw = Array.isArray(body.refs) ? body.refs : [];
  if (raw.length > MAX_REFS) return { error: 'Use at most ' + MAX_REFS + ' reference pictures.', code: 'too_many_refs' };
  const refs = [];
  for (const r of raw) {
    const b64 = String(r || '').replace(/^data:image\/[a-z+.-]+;base64,/i, '');
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64) || b64.length < 64) return { error: 'A reference picture could not be read.', code: 'bad_ref' };
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > MAX_REF_BYTES) return { error: 'A reference picture is too large. Genesis shrinks them first, so try again.', code: 'ref_too_big' };
    const info = imageInfo(buf);
    if (!info) return { error: 'Reference pictures must be PNG or JPEG.', code: 'bad_ref' };
    if (info.w > REF_SIDE || info.h > REF_SIDE) return { error: 'A reference picture is bigger than ' + REF_SIDE + ' pixels. Genesis shrinks them first, so try again.', code: 'ref_too_big' };
    refs.push({ buf, mime: info.mime });
  }
  const seed = body.seed != null && isFinite(Number(body.seed)) ? Math.abs(Math.floor(Number(body.seed))) % 2147483647 : null;
  const g = Number(body.guidance);
  return { prompt, width, height, refs, seed, guidance: isFinite(g) && g > 0 ? Math.min(g, 20) : null };
}

function createImageHandler(cfg) {
  cfg = cfg || {};
  const env = cfg.env || process.env;
  const now = cfg.now || (() => Date.now());
  const account = () => String(cfg.accountId != null ? cfg.accountId : env.CF_ACCOUNT_ID || '').trim();
  const token = () => String(cfg.apiToken != null ? cfg.apiToken : env.CF_API_TOKEN || '').trim();
  const model = String(cfg.model || env.CF_IMAGE_MODEL || DEFAULT_MODEL);
  const origins = new Set(String(cfg.allowedOrigins ? cfg.allowedOrigins.join(',') : env.AI_ALLOWED_ORIGINS || env.ALLOWED_ORIGINS || 'https://hypernoesis.github.io,https://localhost,capacitor://localhost,http://localhost:8765').split(',').map((s) => s.trim()).filter(Boolean));
  const dailyNeurons = Number(cfg.dailyNeurons != null ? cfg.dailyNeurons : env.AI_IMAGE_DAILY_NEURONS || 9000);
  const perUser = Number(cfg.dailyPerUser != null ? cfg.dailyPerUser : env.AI_IMAGE_DAILY_PER_USER || 6);
  const requireAuth = cfg.requireAuth != null ? cfg.requireAuth : env.AI_REQUIRE_AUTH !== '0';
  const usageFile = cfg.usageFile === undefined ? (env.AI_IMAGE_USAGE_FILE || '/tmp/genesis-image-usage.json') : cfg.usageFile;
  const upstream = cfg.upstream || callCloudflare;
  const verify = cfg.verify || verifySupabase;

  let ledger = { day: day(now()), neurons: 0, calls: 0, users: {} };
  if (usageFile) { try { const j = JSON.parse(fs.readFileSync(usageFile, 'utf8')); if (j && j.day === ledger.day && typeof j.neurons === 'number') ledger = Object.assign(ledger, j); } catch (_) { /* first run */ } }
  const save = () => { if (usageFile) { try { fs.writeFileSync(usageFile, JSON.stringify(ledger)); } catch (_) { /* best effort */ } } };
  const roll = () => { const d = day(now()); if (ledger.day !== d) ledger = { day: d, neurons: 0, calls: 0, users: {} }; };
  const left = () => { roll(); return Math.max(0, dailyNeurons - ledger.neurons); };
  const used = (uid) => { roll(); return ledger.users[uid] || 0; };
  const tokenCache = new Map();
  const minute = { start: 0, n: 0 };

  function cors(req, res) {
    const o = req.headers.origin;
    if (o && origins.has(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  function send(req, res, code, body) { cors(req, res); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); }
  const fail = (req, res, code, error, extra) => send(req, res, code, Object.assign({ ok: false, error }, extra || {}));
  function readBody(req) {
    return new Promise((ok, no) => {
      let n = 0; const parts = [];
      req.on('data', (d) => { n += d.length; if (n > MAX_BODY) { no(Object.assign(new Error('too big'), { big: true })); req.destroy(); } else parts.push(d); });
      req.on('end', () => ok(Buffer.concat(parts).toString('utf8')));
      req.on('error', no);
    });
  }
  async function verifySupabase(t) {
    const base = String(env.SUPABASE_URL || '').replace(/\/+$/, ''), anon = env.SUPABASE_ANON_KEY || '';
    if (!base || !anon) { const e = new Error('auth not configured'); e.notConfigured = true; throw e; }
    const r = await fetch(base + '/auth/v1/user', { headers: { apikey: anon, Authorization: 'Bearer ' + t } });
    if (!r.ok) return null;
    const u = await r.json(); return u && u.id ? String(u.id) : null;
  }
  async function who(req) {
    if (!requireAuth) return 'anonymous';
    const m = /^Bearer\s+(\S{20,4000})$/.exec(String(req.headers.authorization || ''));
    if (!m) return null;
    const h = crypto.createHash('sha256').update(m[1]).digest('hex'), hit = tokenCache.get(h);
    if (hit && hit.until > now()) return hit.uid;
    const uid = await verify(m[1]);
    if (uid) { tokenCache.set(h, { uid, until: now() + 5 * 60 * 1000 }); if (tokenCache.size > 2000) tokenCache.clear(); }
    return uid || null;
  }

  async function callCloudflare(o) {
    const form = new FormData();
    form.append('prompt', o.prompt); form.append('width', String(o.width)); form.append('height', String(o.height));
    if (o.seed != null) form.append('seed', String(o.seed));
    if (o.guidance != null) form.append('guidance', String(o.guidance));
    o.refs.forEach((r, i) => form.append('input_image_' + i, new Blob([r.buf], { type: r.mime }), 'ref' + i + (r.mime === 'image/png' ? '.png' : '.jpg')));
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 60000);
    let resp;
    try { resp = await (cfg.fetch || fetch)(ACCOUNT_URL + encodeURIComponent(account()) + '/ai/run/' + model, { method: 'POST', headers: { Authorization: 'Bearer ' + token() }, body: form, signal: ac.signal }); }
    catch (e) { throw Object.assign(new Error('network'), { status: e && e.name === 'AbortError' ? 504 : 503 }); }
    finally { clearTimeout(timer); }
    let j = null; try { j = await resp.json(); } catch (_) { /* not json */ }
    const image = j && j.result && j.result.image;
    if (!resp.ok || !image) throw Object.assign(new Error('upstream ' + resp.status), { status: resp.status, detail: j && j.errors && j.errors[0] && j.errors[0].message });
    return { image };
  }

  async function generate(req, res) {
    if (!account()) return fail(req, res, 503, 'The Genesis image service needs its Cloudflare account ID. Set CF_ACCOUNT_ID in the server environment.', { code: 'missing_account_id' });
    if (!token()) return fail(req, res, 503, 'The Genesis image service needs its Cloudflare API token. Set CF_API_TOKEN in the server environment.', { code: 'missing_api_token' });
    let uid;
    try { uid = await who(req); } catch (e) { return fail(req, res, e.notConfigured ? 503 : 502, e.notConfigured ? 'AI sign-in check is not set up.' : 'Could not check your sign-in. Try again.', { code: 'auth_unavailable' }); }
    if (!uid) return fail(req, res, 401, 'Sign in to make AI pictures.', { code: 'sign_in' });
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { return fail(req, res, e.big ? 413 : 400, e.big ? 'That is too much data.' : 'Request was not valid JSON.', { code: 'bad_request' }); }
    const p = parseRequest(body);
    if (p.error) return fail(req, res, p.code === 'ref_too_big' ? 413 : 400, p.error, { code: p.code });
    const cost = neuronsFor(p.width, p.height, p.refs.length);
    if (left() < cost) return fail(req, res, 402, 'Today\'s free AI picture allowance for this app is used up. It comes back tomorrow.', { code: 'budget' });
    if (used(uid) >= perUser) return fail(req, res, 429, 'You have used today\'s AI pictures (' + perUser + '). They come back tomorrow.', { code: 'daily_limit', limit: perUser });
    const t = now(); if (t - minute.start > 60000) { minute.start = t; minute.n = 0; }
    if (++minute.n > 30) return fail(req, res, 429, 'AI is busy. Try again in a minute.', { code: 'busy' });
    const seed = p.seed != null ? p.seed : crypto.randomInt(1, 2147483646);
    let out;
    try { out = await upstream({ prompt: p.prompt, width: p.width, height: p.height, seed, guidance: p.guidance, refs: p.refs, model }); }
    catch (e) {
      const st = e && e.status, d = String(e && e.detail || '');
      if (/free allocation|daily|neurons|quota/i.test(d)) return fail(req, res, 402, 'Today\'s free AI picture allowance for this app is used up. It comes back tomorrow.', { code: 'budget' });
      if (st === 429) return fail(req, res, 429, 'AI is busy. Try again in a minute.', { code: 'busy' });
      if (st === 401 || st === 403) { console.error('ai-image: Cloudflare rejected the token (' + st + ')'); return fail(req, res, 502, 'AI pictures are not set up correctly. The owner has been told.', { code: 'upstream_auth' }); }
      if (st === 400 || st === 422) return fail(req, res, 422, 'The picture model could not use that request. Try different words or pictures.', { code: 'rejected' });
      return fail(req, res, 503, 'AI did not answer. Nothing was used. Try again.', { code: 'upstream' });
    }
    roll(); ledger.neurons += cost; ledger.calls++; ledger.users[uid] = used(uid) + 1; save();
    send(req, res, 200, { ok: true, image: out.image, mime: sniffOut(out.image), width: p.width, height: p.height, seed, neurons: cost, remainingToday: Math.max(0, perUser - used(uid)), neuronsLeft: left(), mode: p.refs.length === 0 ? 'create' : p.refs.length === 1 ? 'edit' : 'combine' });
  }

  return function handle(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (path !== '/api/ai/image' && path !== '/api/ai/image/health') return false;
    if (req.method === 'OPTIONS') { cors(req, res); res.writeHead(204); res.end(); return true; }
    if (req.headers.origin && !origins.has(req.headers.origin)) { fail(req, res, 403, 'Origin not allowed.'); return true; }
    if (path === '/api/ai/image/health' && req.method === 'GET') {
      const accountReady = !!account();
      const tokenReady = !!token();
      const ready = accountReady && tokenReady;
      const reason = !accountReady ? 'missing_account_id' : !tokenReady ? 'missing_api_token' : ready ? 'ready' : 'off';
      send(req, res, 200, { ok: true, ready, reason, model, configured: { accountId: accountReady, apiToken: tokenReady }, neuronsLeft: ready ? left() : 0, budgetLeft: ready && left() >= neuronsFor(512, 512, 0), limits: { maxRefs: MAX_REFS, refSide: REF_SIDE, minSide: MIN_SIDE, maxSide: MAX_SIDE, perUser } });
      return true;
    }
    if (path === '/api/ai/image' && req.method === 'POST') { generate(req, res).catch((e) => { console.error('ai-image:', e && e.message); if (!res.headersSent) fail(req, res, 500, 'Something went wrong.'); }); return true; }
    fail(req, res, 404, 'Not found.'); return true;
  };
}

module.exports = { createImageHandler, parseRequest, neuronsFor, tiles, snap, imageInfo, sniffOut, DEFAULT_MODEL, MAX_REFS, REF_SIDE };
