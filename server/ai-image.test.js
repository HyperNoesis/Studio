'use strict';
// Offline tests for the AI image gateway: a fake upstream stands in for Cloudflare, so no token and no network are used.
const assert = require('assert');
const http = require('http');
const G = require('./ai-image');

/* a PNG header with a given size (enough for the size check) padded past the minimum length */
const png = (w, h) => { const b = Buffer.alloc(120); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b.toString('base64'); };
const jpeg = (w, h) => { const b = Buffer.alloc(120); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xc0; b.writeUInt16BE(17, 4); b[6] = 8; b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9); return b.toString('base64'); };

/* pure helpers */
assert.strictEqual(G.snap(1000, 1024), 1008, 'sizes snap to 16');
assert.strictEqual(G.snap(50, 1024), 256, 'minimum side');
assert.strictEqual(G.snap(99999, 1024), 1920, 'maximum side');
assert.strictEqual(G.snap('x', 1024), 1024, 'bad size uses the default');
assert.strictEqual(G.tiles(1024, 1024), 4); assert.strictEqual(G.tiles(1024, 576), 4); assert.strictEqual(G.tiles(1536, 864), 6);
assert.strictEqual(G.neuronsFor(1024, 1024, 0), 105, '4 tiles x 26.05, rounded up');
assert(G.neuronsFor(1024, 1024, 2) > G.neuronsFor(1024, 1024, 0), 'reference pictures cost a little');
assert.deepStrictEqual(G.imageInfo(Buffer.from(png(300, 200), 'base64')), { mime: 'image/png', w: 300, h: 200 });
assert.deepStrictEqual(G.imageInfo(Buffer.from(jpeg(480, 270), 'base64')), { mime: 'image/jpeg', w: 480, h: 270 });
assert.strictEqual(G.imageInfo(Buffer.from('not an image at all, just text padding padding padding')), null);
assert.strictEqual(G.sniffOut('/9j/4AAQ'), 'image/jpeg'); assert.strictEqual(G.sniffOut('iVBORw0K'), 'image/png');
assert(G.parseRequest({ prompt: 'a' }).error, 'too short');
assert.strictEqual(G.parseRequest({ prompt: 'a nude child' }).code, 'policy', 'blocked on purpose');
assert.strictEqual(G.parseRequest({ prompt: 'a calm gold studio' }).width, 1024);
assert.strictEqual(G.parseRequest({ prompt: 'x y z', refs: [1, 2, 3, 4, 5] }).code, 'too_many_refs');
assert.strictEqual(G.parseRequest({ prompt: 'make it blue', refs: [png(900, 900)] }).code, 'ref_too_big', 'reference must be 512 or less');
assert.strictEqual(G.parseRequest({ prompt: 'make it blue', refs: ['not base64 !!'] }).code, 'bad_ref');
const okReq = G.parseRequest({ prompt: 'make it blue', refs: ['data:image/jpeg;base64,' + jpeg(500, 300)], seed: 12, width: 1000, height: 600 });
assert(!okReq.error && okReq.refs.length === 1 && okReq.refs[0].mime === 'image/jpeg' && okReq.seed === 12 && okReq.width === 1008);

function boot(cfg) {
  const calls = [];
  const handler = G.createImageHandler(Object.assign({
    accountId: 'acct', apiToken: 'cf-test-not-real', requireAuth: true, usageFile: null, dailyNeurons: 400, dailyPerUser: 2, allowedOrigins: ['https://app.example'],
    verify: async (t) => (t === 'good-token-good-token-1' ? 'user-1' : t === 'good-token-good-token-2' ? 'user-2' : null),
    upstream: async (o) => { calls.push(o); return { image: Buffer.from('fakepng').toString('base64') }; }
  }, cfg || {}));
  const server = http.createServer((q, s) => { if (!handler(q, s)) { s.writeHead(404); s.end(); } });
  return new Promise((ok) => server.listen(0, () => ok({ server, calls, port: server.address().port })));
}
const call = (port, path, o) => new Promise((ok, no) => {
  const body = o && o.body != null ? (typeof o.body === 'string' ? o.body : JSON.stringify(o.body)) : null;
  const r = http.request({ port, path, method: (o && o.method) || (body ? 'POST' : 'GET'), headers: Object.assign({ 'content-type': 'application/json', origin: 'https://app.example' }, (o && o.headers) || {}) }, (resp) => {
    const p = []; resp.on('data', (d) => p.push(d)); resp.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(p).toString()); } catch (_) {} ok({ status: resp.statusCode, json: j }); });
  });
  r.on('error', no); if (body) r.write(body); r.end();
});
const A = { authorization: 'Bearer good-token-good-token-1' }, B = { authorization: 'Bearer good-token-good-token-2' };

(async () => {
  let t = await boot();
  const p = t.port;
  let r = await call(p, '/api/ai/image/health'); assert(r.json.ready && r.json.limits.maxRefs === 4 && r.json.neuronsLeft === 400, 'health shows the allowance');
  r = await call(p, '/api/ai/other'); assert.strictEqual(r.status, 404, 'other AI paths are not ours');
  r = await call(p, '/api/ai/image', { body: { prompt: 'a calm studio' } }); assert.strictEqual(r.status, 401, 'needs a sign-in');
  r = await call(p, '/api/ai/image', { headers: Object.assign({ origin: 'https://evil.example' }, A), body: { prompt: 'a calm studio' } }); assert.strictEqual(r.status, 403, 'wrong origin');
  r = await call(p, '/api/ai/image', { headers: A, body: { prompt: 'a calm gold studio', width: 1024, height: 576, seed: 5 } });
  assert(r.status === 200 && r.json.ok && r.json.seed === 5 && r.json.neurons === 105 && r.json.mode === 'create' && r.json.remainingToday === 1 && r.json.neuronsLeft === 295, 'a picture is made and counted');
  assert.strictEqual(t.calls[0].refs.length, 0); assert.strictEqual(t.calls[0].width, 1024);
  r = await call(p, '/api/ai/image', { headers: A, body: { prompt: 'make it blue', refs: [jpeg(500, 300)] } }); assert(r.status === 200 && r.json.mode === 'edit' && typeof r.json.seed === 'number', 'edit mode, seed chosen by the server');
  r = await call(p, '/api/ai/image', { headers: A, body: { prompt: 'a third picture today' } }); assert(r.status === 429 && r.json.code === 'daily_limit', 'per person limit');
  r = await call(p, '/api/ai/image', { headers: B, body: { prompt: 'another person, still allowed' } }); assert.strictEqual(r.status, 200, 'other people are not affected');
  r = await call(p, '/api/ai/image', { headers: B, body: { prompt: 'the allowance is almost gone' } }); assert(r.status === 402 && r.json.code === 'budget', 'stops before the free allowance is gone');
  assert.strictEqual(t.calls.length, 3, 'blocked requests never reach Cloudflare');
  t.server.close();

  t = await boot({ apiToken: '' }); r = await call(t.port, '/api/ai/image', { headers: A, body: { prompt: 'a calm studio' } }); assert(r.status === 503 && r.json.code === 'not_ready', 'off without a token'); r = await call(t.port, '/api/ai/image/health'); assert.strictEqual(r.json.ready, false); t.server.close();
  t = await boot({ upstream: async () => { throw Object.assign(new Error('x'), { status: 401 }); } }); r = await call(t.port, '/api/ai/image', { headers: A, body: { prompt: 'a calm studio' } }); assert(r.status === 502 && r.json.code === 'upstream_auth' && !JSON.stringify(r.json).includes('cf-test'), 'token is never echoed'); r = await call(t.port, '/api/ai/image/health'); assert.strictEqual(r.json.neuronsLeft, 400, 'a failed call costs nothing'); t.server.close();
  t = await boot({ upstream: async () => { throw Object.assign(new Error('x'), { status: 400, detail: 'You have used your daily free allocation' }); } }); r = await call(t.port, '/api/ai/image', { headers: A, body: { prompt: 'a calm studio' } }); assert(r.status === 402 && r.json.code === 'budget', 'Cloudflare says allowance is gone'); t.server.close();
  console.log('PASS ai-image gateway');
})().catch((e) => { console.error(e); process.exit(1); });
