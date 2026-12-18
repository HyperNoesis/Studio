'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const gateway = require('./ccmixter-gateway');

const originalFetch = global.fetch;
const audioBytes = Buffer.from('GENESIS-CCMIXTER-AUDIO');

const upload = {
  upload_id: '71569',
  upload_name: '3 Kings',
  user_name: 'JeffSpeed68',
  user_real_name: 'Stefan Kartenberg',
  file_page_url: 'https://ccmixter.org/files/JeffSpeed68/71569',
  upload_tags: ',holiday,traditional,attribution,audio,mp3,',
  license_name: 'Attribution',
  license_url: 'http://creativecommons.org/licenses/by/2.5/',
  files: [{
    file_id: '131394',
    file_name: 'JeffSpeed68_-_3_Kings.mp3',
    file_nicname: 'mp3',
    file_format_info: { 'media-type': 'audio', 'format-name': 'audio-mp3-mp3', 'default-ext': 'mp3', mime_type: 'audio/mpeg', ps: '3:32' },
    download_url: 'https://ccmixter.org/content/JeffSpeed68/JeffSpeed68_-_3_Kings.mp3'
  }]
};
const nonCommercial = {
  ...upload,
  upload_id: '71570',
  upload_name: 'Not For Commercial',
  file_page_url: 'https://ccmixter.org/files/JeffSpeed68/71570',
  license_url: 'http://creativecommons.org/licenses/by-nc/3.0/'
};

global.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
    return originalFetch(input, options);
  }
  if (url.hostname === 'ccmixter.org' && url.pathname === '/api/query') {
    const view = url.searchParams.get('dataview');
    if (view === 'links_by_dl') {
      const rows = url.searchParams.get('search') && !/3 kings/i.test(url.searchParams.get('search'))
        ? [] : [upload, nonCommercial];
      return new Response(JSON.stringify(rows), {
        status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    }
    if (view === 'info') {
      const ids = (url.searchParams.get('ids') || '').split(',');
      const rows = [upload, nonCommercial].filter(row => ids.includes(row.upload_id));
      return new Response(JSON.stringify(rows), {
        status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }
      });
    }
    throw new Error('Unexpected ccMixter API view: ' + view);
  }
  if (url.hostname === 'ccmixter.org' && url.pathname.includes('/content/')) {
    const range = options.headers && (options.headers.Range || options.headers.range);
    if (range) {
      return new Response(audioBytes.subarray(0, 4), {
        status: 206,
        headers: {
          'content-type': 'audio/mpeg',
          'content-length': '4',
          'content-range': 'bytes 0-3/' + audioBytes.length
        }
      });
    }
    return new Response(audioBytes, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': String(audioBytes.length) }
    });
  }
  throw new Error('Unexpected upstream request: ' + url.href);
};

async function run() {
  const server = http.createServer(async (req, res) => {
    const handled = await gateway.handle(req, res);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const oldPublicBase = process.env.CCMIXTER_PUBLIC_BASE_URL;
  process.env.CCMIXTER_PUBLIC_BASE_URL = base;
  try {
    let response = await fetch(base + '/healthz');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).musicProvider, 'ccMixter');

    response = await fetch(base + '/api/tracks?limit=10', {
      headers: { Origin: 'https://genesis-studio.onrender.com' }
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://genesis-studio.onrender.com');
    const payload = await response.json();
    assert.equal(payload.provider, 'ccMixter');
    assert.equal(payload.data.length, 1, 'non-commercial upload must be excluded');
    const track = payload.data[0];
    assert.equal(track.upload_id, '71569');
    assert.equal(track.upload_name, '3 Kings');
    assert.equal(track.user_real_name, 'Stefan Kartenberg');
    assert.equal(track.license_version, '2.5');
    assert.equal(track.license_url, 'https://creativecommons.org/licenses/by/2.5/');
    assert.equal(track.download_url, base + '/api/audio/71569');
    assert.equal(track.duration, '3:32');

    response = await fetch(track.download_url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^audio\/mpeg/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), audioBytes);

    response = await fetch(track.download_url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 0-3/' + audioBytes.length);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), audioBytes.subarray(0, 4));

    response = await fetch(base + '/api/tracks?search=not-a-match');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.length, 0);

    response = await fetch(base + '/api/tracks', {
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(response.status, 403);

    console.log('PASS ccMixter gateway: live catalogue contract, CC BY 2.5 exact licence, NC exclusion, CORS, audio streaming and Range support');
  } finally {
    await new Promise(resolve => server.close(resolve));
    global.fetch = originalFetch;
    if (oldPublicBase == null) delete process.env.CCMIXTER_PUBLIC_BASE_URL;
    else process.env.CCMIXTER_PUBLIC_BASE_URL = oldPublicBase;
  }
}

run().catch(error => {
  global.fetch = originalFetch;
  console.error(error);
  process.exitCode = 1;
});
