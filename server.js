'use strict';

/**
 * warsha-live-code — collaborative code room.
 *
 * Node.js standard library only: node:http for the API and static
 * files, Server-Sent Events for room broadcasts. Run with
 * `node server.js` (or `npm start`), then open http://localhost:3000.
 *
 * A demo room with the fixed code DEMO42 is seeded on startup so the
 * app can be tried immediately (share the link /?room=DEMO42).
 * Set SEED_DEMO=0 to skip it. PORT changes the listen port.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { RoomStore, RoomError } = require('./src/rooms');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 256 * 1024;
const SSE_PING_MS = 15000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RoomError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new RoomError(400, 'body must be valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Build the HTTP server. Exported so integration tests can boot it
 * on an ephemeral port with their own store.
 */
function createServer(options = {}) {
  const store = options.store || new RoomStore();
  // roomCode -> Set of SSE response objects
  const subscribers = new Map();

  function broadcast(roomCode, event, data) {
    const clients = subscribers.get(roomCode);
    if (!clients || clients.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(frame);
  }

  function broadcastRoom(room, event = 'room', extra = {}) {
    broadcast(room.code, event, { room: store.serialize(room), ...extra });
  }

  function handleStream(req, res, roomCode) {
    const room = store.getRoom(roomCode); // 404s for unknown rooms
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: room\ndata: ${JSON.stringify({ room: store.serialize(room) })}\n\n`);
    if (!subscribers.has(room.code)) subscribers.set(room.code, new Set());
    subscribers.get(room.code).add(res);

    const ping = setInterval(() => res.write(': ping\n\n'), SSE_PING_MS);
    ping.unref();

    req.on('close', () => {
      clearInterval(ping);
      const clients = subscribers.get(room.code);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) subscribers.delete(room.code);
      }
    });
  }

  function serveStatic(res, urlPath) {
    const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const filePath = path.join(PUBLIC_DIR, relative);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
      return sendJson(res, 404, { error: 'not found' });
    }
    fs.readFile(filePath, (err, content) => {
      if (err) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(content);
    });
  }

  async function handleApi(req, res, pathname) {
    const parts = pathname.split('/').filter(Boolean); // ['api','rooms',...]

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { status: 'ok', rooms: store.rooms.size });
    }

    // POST /api/rooms — create (and optionally join in the same call)
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readJsonBody(req);
      const room = store.createRoom({ language: body.language, code: body.code });
      let participant = null;
      if (body.name !== undefined) {
        ({ participant } = store.join(room.code, { name: body.name }));
      }
      return sendJson(res, 201, { room: store.serialize(room), participant });
    }

    if (parts[0] !== 'api' || parts[1] !== 'rooms' || !parts[2]) {
      return sendJson(res, 404, { error: 'not found' });
    }
    const roomCode = decodeURIComponent(parts[2]).toUpperCase();
    const action = parts[3];

    if (req.method === 'GET' && !action) {
      return sendJson(res, 200, { room: store.serialize(store.getRoom(roomCode)) });
    }
    if (req.method === 'GET' && action === 'stream') {
      return handleStream(req, res, roomCode);
    }
    if (req.method === 'GET' && action === 'snapshots') {
      return sendJson(res, 200, { snapshots: store.listSnapshots(roomCode) });
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }

    const body = await readJsonBody(req);

    switch (action) {
      case 'join': {
        const { room, participant } = store.join(roomCode, { name: body.name });
        broadcastRoom(room, 'presence', { joined: participant.name });
        return sendJson(res, 200, { room: store.serialize(room), participant });
      }
      case 'heartbeat': {
        const { room } = store.heartbeat(roomCode, body.participantId);
        return sendJson(res, 200, { ok: true, version: room.version });
      }
      case 'leave': {
        const { room } = store.leave(roomCode, body.participantId);
        broadcastRoom(room, 'presence');
        return sendJson(res, 200, { ok: true });
      }
      case 'document': {
        const { room, participant } = store.updateDocument(roomCode, body);
        broadcastRoom(room, 'document', { editedBy: participant.id });
        return sendJson(res, 200, { room: store.serialize(room) });
      }
      case 'language': {
        const { room, participant } = store.setLanguage(roomCode, body);
        broadcastRoom(room, 'document', { editedBy: participant.id });
        return sendJson(res, 200, { room: store.serialize(room) });
      }
      case 'typing': {
        const { room, participant } = store.setTyping(roomCode, body.participantId, body);
        broadcastRoom(room, 'typing', { participantId: participant.id });
        return sendJson(res, 200, { ok: true });
      }
      case 'snapshots': {
        // POST /api/rooms/:code/snapshots/:id/restore
        if (parts[4] && parts[5] === 'restore') {
          const { room, snapshot } = store.restoreSnapshot(roomCode, parts[4], body);
          broadcastRoom(room, 'document', { restoredSnapshot: snapshot.name });
          return sendJson(res, 200, { room: store.serialize(room), snapshot: { id: snapshot.id, name: snapshot.name } });
        }
        const { room, snapshot } = store.saveSnapshot(roomCode, body);
        broadcastRoom(room, 'snapshots');
        return sendJson(res, 201, {
          snapshot: { id: snapshot.id, name: snapshot.name, version: snapshot.version },
          snapshots: store.listSnapshots(roomCode),
        });
      }
      default:
        return sendJson(res, 404, { error: 'not found' });
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(req, res, url.pathname);
      }
      if (req.method === 'GET') return serveStatic(res, url.pathname);
      return sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      const status = err.status || 500;
      const payload = { error: err.message || 'internal error' };
      // Version conflicts carry the current document so clients resync.
      if (err.currentVersion !== undefined) {
        payload.currentVersion = err.currentVersion;
        payload.currentDocument = err.currentDocument;
        payload.language = err.language;
      }
      return sendJson(res, status, payload);
    }
  });

  server.on('close', () => {
    for (const clients of subscribers.values()) {
      for (const res of clients) res.end();
    }
    subscribers.clear();
  });

  return { server, store };
}

if (require.main === module) {
  const { server, store } = createServer();
  if (process.env.SEED_DEMO !== '0') {
    store.createRoom({ language: 'javascript', fixedCode: 'DEMO42' });
    console.log('Seeded demo room DEMO42 (set SEED_DEMO=0 to skip).');
  }
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, () => {
    console.log(`warsha-live-code listening on http://localhost:${port}`);
  });
}

module.exports = { createServer };
