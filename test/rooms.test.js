'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RoomStore, RoomError } = require('../src/rooms');

test('room lifecycle: create, join, edit, leave', () => {
  const store = new RoomStore();
  const room = store.createRoom({ language: 'python' });
  assert.match(room.code, /^[A-Z2-9]{6}$/);
  assert.equal(room.version, 1);
  assert.match(room.document, /def greet/);

  const { participant: alice } = store.join(room.code, { name: 'Alice' });
  const { participant: bob } = store.join(room.code, { name: 'Bob' });
  assert.notEqual(alice.id, bob.id);
  assert.notEqual(alice.color, bob.color); // distinct presence colours

  const { room: edited } = store.updateDocument(room.code, {
    participantId: alice.id,
    code: 'print("edited")\n',
    version: 1,
  });
  assert.equal(edited.version, 2);
  assert.equal(edited.document, 'print("edited")\n');

  const view = store.serialize(store.getRoom(room.code));
  assert.equal(view.participants.length, 2);
  assert.deepEqual(view.participants.map((p) => p.name).sort(), ['Alice', 'Bob']);

  store.leave(room.code, bob.id);
  assert.equal(store.serialize(store.getRoom(room.code)).participants.length, 1);
});

test('unknown rooms and bad languages are rejected with useful errors', () => {
  const store = new RoomStore();
  assert.throws(
    () => store.getRoom('NOPE99'),
    (err) => err instanceof RoomError && err.status === 404
  );
  assert.throws(
    () => store.createRoom({ language: 'cobol' }),
    (err) => err.status === 400 && /language/.test(err.message)
  );
});

test('stale edits are rejected with 409 and the current document', () => {
  const store = new RoomStore();
  const room = store.createRoom({ language: 'javascript' });
  const { participant: alice } = store.join(room.code, { name: 'Alice' });
  const { participant: bob } = store.join(room.code, { name: 'Bob' });

  // Alice saves first: version 1 -> 2.
  store.updateDocument(room.code, {
    participantId: alice.id, code: '// alice was here\n', version: 1,
  });

  // Bob's edit is still based on version 1: must not clobber Alice's.
  assert.throws(
    () =>
      store.updateDocument(room.code, {
        participantId: bob.id, code: '// bob overwrites\n', version: 1,
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.currentVersion, 2);
      assert.equal(err.currentDocument, '// alice was here\n');
      return true;
    }
  );
  assert.equal(store.getRoom(room.code).document, '// alice was here\n');

  // After resyncing to version 2, Bob can save normally.
  const { room: after } = store.updateDocument(room.code, {
    participantId: bob.id, code: '// bob, round two\n', version: 2,
  });
  assert.equal(after.version, 3);
});

test('snapshots: save, list (metadata only), restore as a new version', () => {
  const store = new RoomStore();
  const room = store.createRoom({ language: 'css' });
  const { participant } = store.join(room.code, { name: 'Sara' });

  store.updateDocument(room.code, {
    participantId: participant.id, code: 'h1 { color: red; }\n', version: 1,
  });
  const { snapshot } = store.saveSnapshot(room.code, {
    participantId: participant.id, name: 'red heading',
  });
  assert.equal(snapshot.version, 2);

  store.updateDocument(room.code, {
    participantId: participant.id, code: 'h1 { color: blue; }\n', version: 2,
  });

  const listed = store.listSnapshots(room.code);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'red heading');
  assert.equal(listed[0].document, undefined); // metadata only
  assert.ok(listed[0].size > 0);

  const { room: restored } = store.restoreSnapshot(room.code, snapshot.id, {
    participantId: participant.id, version: 3,
  });
  assert.equal(restored.document, 'h1 { color: red; }\n');
  assert.equal(restored.version, 4); // restore moves forward, never rewinds

  // Restoring against a stale version conflicts like a stale edit.
  assert.throws(
    () =>
      store.restoreSnapshot(room.code, snapshot.id, {
        participantId: participant.id, version: 3,
      }),
    (err) => err.status === 409
  );
});

test('presence expires without a heartbeat (injected clock)', () => {
  let now = 1_000_000;
  const store = new RoomStore({ now: () => now, presenceTtlMs: 30_000 });
  const room = store.createRoom({});
  const { participant: quiet } = store.join(room.code, { name: 'Quiet' });
  const { participant: active } = store.join(room.code, { name: 'Active' });

  now += 20_000;
  store.heartbeat(room.code, active.id); // Active checks in
  now += 20_000; // Quiet has been silent for 40s, Active for 20s

  const view = store.serialize(store.getRoom(room.code));
  assert.deepEqual(view.participants.map((p) => p.name), ['Active']);

  // The expired participant must rejoin before editing again.
  assert.throws(
    () =>
      store.updateDocument(room.code, {
        participantId: quiet.id, code: 'x', version: view.version,
      }),
    (err) => err.status === 404
  );
});

test('typing flags expire on their own and carry the cursor line', () => {
  let now = 500_000;
  const store = new RoomStore({ now: () => now });
  const room = store.createRoom({});
  const { participant } = store.join(room.code, { name: 'Typer' });

  store.setTyping(room.code, participant.id, { isTyping: true, cursorLine: 7 });
  let view = store.serialize(store.getRoom(room.code));
  assert.equal(view.participants[0].typing, true);
  assert.equal(view.participants[0].cursorLine, 7);

  now += 4000; // typing TTL is 3s
  view = store.serialize(store.getRoom(room.code));
  assert.equal(view.participants[0].typing, false);
});

test('language changes are versioned shared state', () => {
  const store = new RoomStore();
  const room = store.createRoom({ language: 'javascript' });
  const { participant } = store.join(room.code, { name: 'Polyglot' });
  const { room: changed } = store.setLanguage(room.code, {
    participantId: participant.id, language: 'python',
  });
  assert.equal(changed.language, 'python');
  assert.equal(changed.version, 2);
  assert.throws(
    () => store.setLanguage(room.code, { participantId: participant.id, language: 'rust' }),
    (err) => err.status === 400
  );
});
