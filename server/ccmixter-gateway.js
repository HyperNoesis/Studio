'use strict';

const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const API = 'https://ccmixter.org/api/query';
const SITE = 'https://ccmixter.org';
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const PAGE_MAX = 40;
const LICENSES = new Map([
  ['2.5', 'https://creativecommons.org/licenses/by/2.5/'],
  ['3.0', 'https://creativecommons.org/licenses/by/3.0/'],
  ['4.0', 'https://creativecommons.org/licenses/by/4.0/']
]);
const DEFAULT_ORIGINS = [
  'https://hypernoesis.github.io',
  'https://genesis-studio.onrender.com',
  'https://genesis-studio-live.onrender.com',
  'https://genesis-ultramatte-test.onrender.com',
  'https://genesis-dawn.onrender.com',
  'http://localhost:8765',
  'http://127.0.0.1:8765'
];
const allowedOrigins = new Set(
  String(process.env.CCMIXTER_ALLOWED_ORIGINS || DEFAULT_ORIGINS.join(','))
    .split(',').map(value => value.trim()).filter(Boolean)
);
const infoCache = new Map();
const browseCache = new Map();

function clean(value, max = 200) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function getRows(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['data', 'results', 'rows', 'items', 'uploads', 'records', 'result']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function trackId(row) {
  return String(row && (row.upload_id || row.id || row.track_id) || '');
}

function safeCcUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value.trim(), SITE + '/');
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !(host === 'ccmixter.org' || host.endsWith('.ccmixter.org'))) return '';
    return url.href;
  } catch (_) {
    return '';
  }
}

function licenceFor(row) {
  const raw = clean(row && (row.license_url || row.licenseUrl || row.upload_license_url || row.license_uri), 300);
  const match = raw.match(/creativecommons\.org\/licenses\/by\/(2\.5|3\.0|4\.0)\/?/i);
  if (!match) return null;
  const version = match[1];
  return { version, url: LICENSES.get(version), name: 'Attribution' };
}

function isSuitableForLibrary(row) {
  const extra = row && row.upload_extra || {};
  const flag = extra.nsfw;
  if (flag === true || String(flag).toLowerCase() === 'true' || flag === 1 || flag === '1') return false;
  const tags = clean(row && (row.upload_tags || extra.usertags || ''), 800).toLowerCase();
  return !/(^|[,;\\s])(nsfw|explicit|adult)([,;\\s]|$)/.test(tags);
}

function fileMime(file) {
  const format = file && file.file_format_info || {};
  const mime = String(format.mime_type || '').toLowerCase();
  if (/^audio\/[a-z0-9.+-]+$/.test(mime)) return mime;
  const filename = String(file && (file.file_name || file.file_nicname) || '').toLowerCase();
  const ext = filename.match(/\.([a-z0-9]{2,5})(?:$|\?)/);
  const map = {
    mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav',
    ogg: 'audio/ogg', oga: 'audio/ogg', aac: 'audio/aac', m4a: 'audio/mp4'
  };
  return ext ? (map[ext[1]] || '') : '';
}

function fileScore(file) {
  const mime = fileMime(file);
  if (mime === 'audio/mpeg') return 0;
  if (mime === 'audio/mp4') return 1;
  if (mime === 'audio/aac') return 2;
  if (mime === 'audio/wav') return 3;
  if (mime === 'audio/ogg') return 4;
  if (mime === 'audio/flac') return 5;
  return 99;
}

function selectFile(row) {
  const files = Array.isArray(row && row.files) ? row.files.slice() : [];
  files.sort((a, b) => fileScore(a) - fileScore(b));
  return files.find(file => fileScore(file) < 99 && safeCcUrl(file.download_url)) || null;
}

function apiUrl(params) {
  const url = new URL(API);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== '') url.searchParams.set(key, String(value));
  });
  return url;
}

async function fetchRows(params) {
  const response = await fetch(apiUrl(params), {
    method: 'GET',
    headers: {
      Accept: 'application/json, text/plain',
      'User-Agent': 'GenesisMusicLibrary/1.0 (+https://hypernoesis.github.io/dawn)'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(18000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error('ccMixter returned HTTP ' + response.status);
  let payload;
  try { payload = JSON.parse(body); }
  catch (_) { throw new Error('ccMixter returned invalid catalogue data.'); }
  if (payload && (payload.error || payload.error_message)) {
    throw new Error(clean(payload.error || payload.error_message));
  }
  return getRows(payload);
}

async function infoForIds(ids) {
  const missing = ids.filter(id => {
    const cached = infoCache.get(id);
    return !cached || Date.now() - cached.at > 120000;
  });
  if (missing.length) {
    // Query in modest batches because the legacy ccMixter API has practical URL limits.
    for (let i = 0; i < missing.length; i += 15) {
      const batch = missing.slice(i, i + 15);
      const result = await fetchRows({
        f: 'json', dataview: 'info', lic: 'by',
        ids: batch.join(','), limit: batch.length, sort: 'date', ord: 'DESC'
      });
      for (const row of result) {
        const id = trackId(row);
        if (id) infoCache.set(id, { at: Date.now(), row });
      }
    }
  }
  return ids.map(id => {
    const entry = infoCache.get(id);
    return entry ? entry.row : null;
  }).filter(Boolean);
}

async function infoForId(id) {
  const rows = await infoForIds([String(id)]);
  if (rows.length) return rows[0];
  const fallback = await fetchRows({
    f: 'json', dataview: 'info', lic: 'by', ids: String(id), limit: 1
  });
  const row = fallback.find(item => trackId(item) === String(id)) || fallback[0] || null;
  if (row) infoCache.set(String(id), { at: Date.now(), row });
  return row;
}

function requestBase(req) {
  if (process.env.CCMIXTER_PUBLIC_BASE_URL) {
    return process.env.CCMIXTER_PUBLIC_BASE_URL.replace(/\/+$/, '');
  }
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return proto + '://' + req.headers.host;
}

function normaliseRow(browse, info, base) {
  const id = trackId(browse);
  if (!id || !info || trackId(info) !== id || !isSuitableForLibrary(info)) return null;
  const licence = licenceFor(info);
  if (!licence) return null;
  const files = Array.isArray(info.files) && info.files.length ? info.files : (browse.files || []);
  const file = selectFile({ files });
  if (!file) return null;
  const page = safeCcUrl(info.file_page_url || browse.file_page_url) ||
    (SITE + '/files/' + encodeURIComponent(info.user_name || browse.user_name || 'unknown') + '/' + encodeURIComponent(id));
  const duration = file.file_format_info && file.file_format_info.ps || '';
  const tags = info.upload_tags || info.upload_extra && info.upload_extra.usertags || '';
  return {
    ...browse,
    ...info,
    upload_id: id,
    file_page_url: page,
    upload_url: page,
    license_name: 'Attribution',
    license_url: licence.url,
    license_version: licence.version,
    upload_tags: tags,
    duration,
    file_name: file.file_name || (clean(info.upload_name || browse.upload_name, 100) + '.mp3'),
    download_url: base + '/api/audio/' + encodeURIComponent(id),
    files: files.map(item => ({
      ...item,
      download_url: item === file ? (base + '/api/audio/' + encodeURIComponent(id)) : ''
    }))
  };
}

async function searchTracks(url, req) {
  const params = url.searchParams;
  const requestedIds = (params.get('ids') || '').split(',').map(value => value.trim())
    .filter(value => /^\\d+$/.test(value)).slice(0, PAGE_MAX);
  if (requestedIds.length) {
    const found = await infoForIds(requestedIds);
    const foundMap = new Map(found.map(row => [trackId(row), row]));
    for (const id of requestedIds) {
      if (!foundMap.has(id)) {
        const fallback = await infoForId(id);
        if (fallback) foundMap.set(id, fallback);
      }
    }
    const base = requestBase(req);
    return requestedIds.map(id => {
      const row = foundMap.get(id);
      return row ? normaliseRow(row, row, base) : null;
    }).filter(Boolean);
  }
  const limit = Math.max(1, Math.min(PAGE_MAX, Number(params.get('limit')) || 20));
  const offset = Math.max(0, Math.min(100000, Number(params.get('offset')) || 0));
  const query = clean(params.get('search'), 100);
  const tag = clean(params.get('tags'), 48);
  const cacheKey = JSON.stringify([query, tag, limit, offset]);
  const hit = browseCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 30000) {
    return hit.rows.map(row => ({ ...row, download_url: requestBase(req) + '/api/audio/' + row.upload_id,
      files: (row.files || []).map(file => ({ ...file, download_url: file.download_url ? requestBase(req) + '/api/audio/' + row.upload_id : '' })) }));
  }

  const browseRows = await fetchRows({
    f: 'json', dataview: 'links_by_dl', lic: 'by',
    limit, offset, sort: 'date', ord: 'DESC',
    ...(query ? { search: query, search_type: 'any' } : {}),
    ...(tag ? { tags: tag, type: 'any' } : {})
  });
  const ids = browseRows.map(trackId).filter(id => /^\d+$/.test(id)).slice(0, PAGE_MAX);
  const infoRows = await infoForIds(ids);
  const infoMap = new Map(infoRows.map(row => [trackId(row), row]));
  for (const id of ids) {
    if (!infoMap.has(id)) {
      const fallback = await infoForId(id);
      if (fallback) infoMap.set(id, fallback);
    }
  }
  const base = requestBase(req);
  const output = browseRows.map(row => normaliseRow(row, infoMap.get(trackId(row)), base)).filter(Boolean);
  browseCache.set(cacheKey, { at: Date.now(), rows: output });
  if (browseCache.size > 200) browseCache.delete(browseCache.keys().next().value);
  return output;
}

async function resolveAudio(id) {
  if (!/^\d+$/.test(String(id))) throw new Error('Invalid ccMixter track ID.');
  const info = await infoForId(id);
  if (!info || trackId(info) !== String(id)) throw new Error('ccMixter could not verify this track.');
  if (!isSuitableForLibrary(info)) throw new Error('This upload is marked as explicit or not suitable for this library.');
  const licence = licenceFor(info);
  if (!licence) throw new Error('This upload is not verified as a CC BY 2.5, 3.0 or 4.0 track.');
  let file = selectFile(info);
  if (!file) {
    const fallback = await fetchRows({ f: 'json', dataview: 'files', lic: 'by', ids: id, limit: 10 });
    file = selectFile(fallback.find(row => trackId(row) === String(id)) || fallback[0] || {});
  }
  if (!file) {
    const m3uUrl = apiUrl({ f: 'm3u', ids: id });
    const response = await fetch(m3uUrl, {
      headers: {
        Accept: 'audio/x-mpegurl, audio/mpegurl, text/plain',
        'User-Agent': 'GenesisMusicLibrary/1.0',
        Referer: safeCcUrl(info.file_page_url) || SITE + '/'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(18000)
    });
    const body = await response.text();
    if (!response.ok) throw new Error('ccMixter file lookup failed (HTTP ' + response.status + ').');
    const first = body.split(/\r?\n/).map(value => value.trim()).find(value => value && !value.startsWith('#'));
    const safe = safeCcUrl(first);
    if (safe) file = { download_url: safe, file_name: 'ccmixter-' + id + '.mp3', file_format_info: { mime_type: 'audio/mpeg' } };
  }
  if (!file) throw new Error('No downloadable audio file was found for this CC BY track.');
  return {
    info,
    licence,
    file,
    page: safeCcUrl(info.file_page_url) || SITE + '/'
  };
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!allowedOrigins.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Type');
  return true;
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

async function streamAudio(req, res, id) {
  const resolved = await resolveAudio(id);
  const source = safeCcUrl(resolved.file.download_url);
  if (!source) throw new Error('The ccMixter audio URL is not trusted.');
  const headers = {
    'User-Agent': 'Mozilla/5.0 (compatible; GenesisMusicLibrary/1.0)',
    Referer: resolved.page,
    Accept: 'audio/*, application/octet-stream'
  };
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = await fetch(source, {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(45000)
  });
  if (!upstream.ok && upstream.status !== 206) {
    throw new Error('ccMixter audio delivery failed (HTTP ' + upstream.status + ').');
  }
  if (!safeCcUrl(upstream.url || source)) {
    await upstream.body?.cancel().catch(() => {});
    throw new Error('ccMixter redirected the audio to an untrusted host.');
  }
  const mime = upstream.headers.get('content-type') ||
    (resolved.file.file_format_info && resolved.file.file_format_info.mime_type) || 'application/octet-stream';
  if (!/^audio\//i.test(mime) && !/octet-stream/i.test(mime)) {
    await upstream.body?.cancel().catch(() => {});
    throw new Error('ccMixter did not return an audio file.');
  }
  const size = Number(upstream.headers.get('content-length') || 0);
  if (size > MAX_AUDIO_BYTES) {
    await upstream.body?.cancel().catch(() => {});
    throw new Error('This track is too large to import.');
  }
  const headersOut = {
    'Content-Type': mime,
    'Cache-Control': 'private, max-age=300',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline; filename="' +
      clean(resolved.file.file_name || ('ccmixter-' + id + '.mp3'), 140).replace(/["\r\n]/g, '') + '"'
  };
  if (size) headersOut['Content-Length'] = String(size);
  const range = upstream.headers.get('content-range');
  if (range) headersOut['Content-Range'] = range;
  res.writeHead(upstream.status, headersOut);
  if (req.method === 'HEAD') {
    await upstream.body?.cancel().catch(() => {});
    res.end();
    return;
  }
  if (!upstream.body) { res.end(); return; }
  let total = 0;
  const limiter = new (require('node:stream').Transform)({
    transform(chunk, encoding, callback) {
      total += chunk.length;
      if (total > MAX_AUDIO_BYTES) return callback(new Error('Audio file exceeded the size limit.'));
      callback(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(upstream.body), limiter, res);
}

async function handle(req, res) {
  if (!setCors(req, res)) {
    sendJson(res, 403, { error: 'Origin is not allowed.' });
    return true;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  let url;
  try { url = new URL(req.url, 'http://gateway.local'); }
  catch (_) { sendJson(res, 400, { error: 'Invalid request URL.' }); return true; }

  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { ok: true, service: 'genesis-signaling-and-ccmixter', musicProvider: 'ccMixter' });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/tracks') {
    try {
      const data = await searchTracks(url, req);
      sendJson(res, 200, { data, provider: 'ccMixter', licenceFilter: 'CC BY 2.5/3.0/4.0' });
    } catch (error) {
      sendJson(res, 502, { error: clean(error.message || 'ccMixter catalogue unavailable.', 240) });
    }
    return true;
  }
  const audio = url.pathname.match(/^\/api\/audio\/(\d+)$/);
  if ((req.method === 'GET' || req.method === 'HEAD') && audio) {
    try { await streamAudio(req, res, audio[1]); }
    catch (error) {
      if (!res.headersSent) sendJson(res, 502, { error: clean(error.message || 'ccMixter audio unavailable.', 240) });
      else res.destroy(error);
    }
    return true;
  }
  return false;
}

module.exports = { handle, safeCcUrl, licenceFor, isSuitableForLibrary, fileMime, selectFile, getRows };
