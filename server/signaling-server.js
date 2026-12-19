// Genesis signaling server — WebRTC signaling plus the restricted ccMixter music gateway.
// WebRTC media remains peer-to-peer. The music HTTP routes only discover licensed tracks
// and stream selected CC BY files; they never touch WebRTC media.
'use strict';

const http = require('node:http');
const { WebSocketServer } = require('ws');
const musicGateway = require('./ccmixter-gateway');
const { createImageHandler } = require('./ai-image');
const imageGateway = createImageHandler();

const PORT = Number(process.env.PORT || 8787);
const MAX_PEERS_PER_ROOM = 6;

const rooms = new Map();

function roomOf(code) {
  if (!rooms.has(code)) rooms.set(code, new Map());
  return rooms.get(code);
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, fromId, msg) {
  for (const [peerId, peer] of room) {
    if (peerId !== fromId) send(peer.ws, msg);
  }
}

let nextPeerId = 1;

// One HTTP listener serves health/catalogue/audio endpoints and upgrades WebSocket
// requests on the same port. The existing websocket message protocol is unchanged.
const server = http.createServer(async (req, res) => {
  if (imageGateway(req, res)) return;
  let handled = false;
  try { handled = await musicGateway.handle(req, res); }
  catch (error) {
    if (!res.headersSent) {
      const body = Buffer.from(JSON.stringify({ error: 'Gateway request failed.' }));
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store'
      });
      res.end(body);
    } else res.destroy(error);
    return;
  }
  if (handled) return;
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'Not found.' }));
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  // Preserve the existing signaling URL (wss://host/) and accept its normal
  // WebSocket upgrade without introducing a new path requirement.
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

wss.on('connection', (ws) => {
  let joinedRoom = null;
  let peerId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'join') {
      const room = roomOf(msg.room);
      if (room.size >= MAX_PEERS_PER_ROOM) {
        send(ws, { type: 'room-full', max: MAX_PEERS_PER_ROOM });
        return;
      }
      peerId = 'p' + (nextPeerId++);
      joinedRoom = msg.room;

      const existingPeers = [...room.entries()].map(([id, peer]) => ({ id, name: peer.name }));
      send(ws, { type: 'joined', peerId, existingPeers });

      broadcast(room, peerId, { type: 'peer-joined', peerId, name: msg.name });

      room.set(peerId, { ws, name: msg.name });
      return;
    }

    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    if (!room) return;
    const target = room.get(msg.to);
    if (target) send(target.ws, { ...msg, from: peerId });
  });

  ws.on('close', () => {
    if (!joinedRoom) return;
    const room = rooms.get(joinedRoom);
    if (!room) return;
    room.delete(peerId);
    broadcast(room, peerId, { type: 'peer-left', peerId });
    if (room.size === 0) rooms.delete(joinedRoom);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write('Genesis signaling and ccMixter gateway listening on port ' + PORT + '\n');
  process.stdout.write('WebRTC signaling rooms cap at ' + MAX_PEERS_PER_ROOM + ' peers.\n');
});
