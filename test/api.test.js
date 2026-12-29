'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');

async function boot(t) {
  const { server, store } = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}`, store };
}

const postJson = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('full flow: create room, join, edit, conflict, snapshot, restore', async (t) => {
  const { base } = await boot(t);

  const created = await postJson(`${base}/api/rooms`, { name: 'Muhammad', language: 'javascript' });
  assert.equal(created.status, 201);
  const { room, participant: owner } = await created.json();
  assert.match(room.code, /^[A-Z2-9]{6}$/);
  assert.equal(room.participants.length, 1);

  const joined = await postJson(`${base}/api/rooms/${room.code}/join`, { name: 'Friend' });
  assert.equal(joined.status, 200);
  const { participant: friend } = await joined.json();

  const edited = await postJson(`${base}/api/rooms/${room.code}/document`, {
    participantId: owner.id, code: 'console.log("v2");\n', version: room.version,
  });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).room.version, room.version + 1);

  // Friend saves against the version they loaded before the edit: 409.
  const conflict = await postJson(`${base}/api/rooms/${room.code}/document`, {
    participantId: friend.id, code: 'console.log("clobber");\n', version: room.version,
  });
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.currentVersion, room.version + 1);
  assert.equal(conflictBody.currentDocument, 'console.log("v2");\n');

  const snap = await postJson(`${base}/api/rooms/${room.code}/snapshots`, {
    participantId: owner.id, name: 'checkpoint',
  });
  assert.equal(snap.status, 201);
  const { snapshot } = await snap.json();

  const state = await (await fetch(`${base}/api/rooms/${room.code}`)).json();
  assert.equal(state.room.participants.length, 2);
  assert.equal(state.room.snapshots.length, 1);

  const restored = await postJson(
    `${base}/api/rooms/${room.code}/snapshots/${snapshot.id}/restore`,
    { participantId: friend.id, version: state.room.version }
  );
  assert.equal(restored.status, 200);
  const restoredRoom = (await restored.json()).room;
  assert.equal(restoredRoom.document, 'console.log("v2");\n');
  assert.equal(restoredRoom.version, state.room.version + 1);
});

test('unknown room returns 404 and the homepage is served', async (t) => {
  const { base } = await boot(t);
  assert.equal((await fetch(`${base}/api/rooms/ZZZZZZ`)).status, 404);
  assert.equal(
    (await postJson(`${base}/api/rooms/ZZZZZZ/join`, { name: 'Lost' })).status,
    404
  );

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /warsha-live-code/);

  const traversal = await fetch(`${base}/../server.js`);
  assert.equal(traversal.status, 404);
});

test('SSE stream sends the room state on connect and on edits', async (t) => {
  const { base } = await boot(t);
  const { room, participant } = await (
    await postJson(`${base}/api/rooms`, { name: 'Streamer' })
  ).json();

  const controller = new AbortController();
  const res = await fetch(`${base}/api/rooms/${room.code}/stream`, {
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readUntil = async (needle) => {
    while (!buffer.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    return buffer;
  };

  await readUntil('event: room');
  await postJson(`${base}/api/rooms/${room.code}/document`, {
    participantId: participant.id, code: '// streamed edit\n', version: room.version,
  });
  const frames = await readUntil('streamed edit');
  assert.match(frames, /event: document/);
  controller.abort();
});
