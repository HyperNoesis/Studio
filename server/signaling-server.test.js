'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { WebSocket } = require('ws');

function onceMessage(ws, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket message timed out.')), timeout);
    ws.once('message', raw => {
      clearTimeout(timer);
      try { resolve(JSON.parse(raw.toString())); }
      catch (error) { reject(error); }
    });
  });
}
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}
async function waitHealth(url, child) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (child.exitCode != null) throw new Error('Signaling server exited early.');
    try {
      const response = await fetch(url + '/healthz');
      if (response.ok) return;
    } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Signaling server did not become healthy.');
}
async function run() {
  const port = 18000 + Math.floor(Math.random() * 20000);
  const httpUrl = 'http://127.0.0.1:' + port;
  const wsUrl = 'ws://127.0.0.1:' + port + '/';
  const child = spawn(process.execPath, ['signaling-server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  let first, second;
  try {
    await waitHealth(httpUrl, child);
    const health = await (await fetch(httpUrl + '/healthz')).json();
    assert.equal(health.ok, true);
    assert.equal(health.musicProvider, 'ccMixter');

    first = await openSocket(wsUrl);
    first.send(JSON.stringify({ type: 'join', room: 'preserve-existing-websocket', name: 'first' }));
    const firstJoined = await onceMessage(first);
    assert.equal(firstJoined.type, 'joined');

    second = await openSocket(wsUrl);
    second.send(JSON.stringify({ type: 'join', room: 'preserve-existing-websocket', name: 'second' }));
    const secondJoined = await onceMessage(second);
    assert.equal(secondJoined.type, 'joined');
    assert.equal(secondJoined.existingPeers.length, 1);

    const peerJoined = await onceMessage(first);
    assert.equal(peerJoined.type, 'peer-joined');
    assert.equal(peerJoined.peerId, secondJoined.peerId);

    const relayed = onceMessage(first);
    second.send(JSON.stringify({
      type: 'offer', to: firstJoined.peerId, sdp: { type: 'offer', sdp: 'test-sdp' }
    }));
    const message = await relayed;
    assert.equal(message.type, 'offer');
    assert.equal(message.from, secondJoined.peerId);
    assert.equal(message.sdp.sdp, 'test-sdp');

    console.log('PASS existing WebSocket signaling remains intact alongside HTTP music routes');
  } finally {
    if (first && first.readyState < WebSocket.CLOSING) first.close();
    if (second && second.readyState < WebSocket.CLOSING) second.close();
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode != null) return resolve();
      child.once('exit', resolve);
      setTimeout(resolve, 1500);
    });
  }
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
