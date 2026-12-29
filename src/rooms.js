'use strict';

/**
 * Room store for warsha-live-code.
 *
 * A room holds one shared document, a presence list, and named
 * snapshots. Document sync uses optimistic concurrency: every edit
 * carries the version the client based it on, and the server rejects
 * stale edits instead of silently overwriting someone else's work.
 * See the README for why this trade-off was chosen over OT/CRDT.
 *
 * The clock is injectable so presence expiry is testable without
 * real waiting.
 */

const crypto = require('node:crypto');

const LANGUAGES = ['javascript', 'python', 'html', 'css'];
const MAX_CODE_LENGTH = 100 * 1000; // 100k characters of source
const MAX_NAME_LENGTH = 40;
const MAX_SNAPSHOTS_PER_ROOM = 50;
// Unambiguous alphabet: no 0/O, 1/I/L confusion when reading a code aloud.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PRESENCE_COLORS = [
  '#e11d48', '#2563eb', '#059669', '#d97706',
  '#7c3aed', '#db2777', '#0891b2', '#65a30d',
];

const STARTER_CODE = {
  javascript: [
    '// Welcome to your warsha room.',
    '// Everyone here edits the same document, live.',
    '',
    'function greet(name) {',
    '  return `Hello, ${name}!`;',
    '}',
    '',
    'console.log(greet("world"));',
    '',
  ].join('\n'),
  python: [
    '# Welcome to your warsha room.',
    '# Everyone here edits the same document, live.',
    '',
    'def greet(name):',
    '    return f"Hello, {name}!"',
    '',
    '',
    'print(greet("world"))',
    '',
  ].join('\n'),
  html: [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8">',
    '  <title>Warsha room</title>',
    '</head>',
    '<body>',
    '  <h1>Hello, world!</h1>',
    '</body>',
    '</html>',
    '',
  ].join('\n'),
  css: [
    '/* Welcome to your warsha room. */',
    'body {',
    '  font-family: system-ui, sans-serif;',
    '  margin: 2rem;',
    '  color: #1f2937;',
    '}',
    '',
    'h1 { color: #2563eb; }',
    '',
  ].join('\n'),
};

class RoomError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

function cleanName(name) {
  const cleaned = typeof name === 'string' ? name.trim().slice(0, MAX_NAME_LENGTH) : '';
  return cleaned || 'Guest';
}

class RoomStore {
  constructor({ now = () => Date.now(), presenceTtlMs = 30 * 1000 } = {}) {
    this.now = now;
    this.presenceTtlMs = presenceTtlMs;
    this.rooms = new Map(); // code -> room
  }

  _generateCode() {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let code = '';
      const bytes = crypto.randomBytes(6);
      for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      if (!this.rooms.has(code)) return code;
    }
    throw new RoomError(500, 'could not allocate a room code');
  }

  createRoom({ language = 'javascript', code: initialCode, fixedCode } = {}) {
    if (!LANGUAGES.includes(language)) {
      throw new RoomError(400, `language must be one of: ${LANGUAGES.join(', ')}`);
    }
    if (initialCode !== undefined && (typeof initialCode !== 'string' || initialCode.length > MAX_CODE_LENGTH)) {
      throw new RoomError(400, `code must be a string of at most ${MAX_CODE_LENGTH} characters`);
    }
    const code = fixedCode || this._generateCode();
    if (this.rooms.has(code)) throw new RoomError(409, `room ${code} already exists`);
    const room = {
      code,
      language,
      document: initialCode !== undefined ? initialCode : STARTER_CODE[language],
      version: 1,
      participants: new Map(), // id -> participant
      snapshots: [],
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.rooms.set(code, room);
    return room;
  }

  getRoom(code) {
    const room = this.rooms.get(String(code || '').toUpperCase());
    if (!room) throw new RoomError(404, `room ${code} not found`);
    this.prunePresence(room);
    return room;
  }

  /** Remove participants whose heartbeat has gone quiet. Returns count removed. */
  prunePresence(room) {
    const cutoff = this.now() - this.presenceTtlMs;
    let removed = 0;
    for (const [id, participant] of room.participants) {
      if (participant.lastSeenAt < cutoff) {
        room.participants.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  join(code, { name } = {}) {
    const room = this.getRoom(code);
    const usedColors = new Set([...room.participants.values()].map((p) => p.color));
    const color =
      PRESENCE_COLORS.find((c) => !usedColors.has(c)) ||
      PRESENCE_COLORS[room.participants.size % PRESENCE_COLORS.length];
    const participant = {
      id: crypto.randomUUID(),
      name: cleanName(name),
      color,
      joinedAt: this.now(),
      lastSeenAt: this.now(),
      typing: false,
      typingUntil: 0,
      cursorLine: null,
    };
    room.participants.set(participant.id, participant);
    return { room, participant };
  }

  _participant(room, participantId) {
    const participant = room.participants.get(participantId);
    if (!participant) throw new RoomError(404, 'participant not found (join the room first)');
    return participant;
  }

  heartbeat(code, participantId) {
    const room = this.getRoom(code);
    const participant = this._participant(room, participantId);
    participant.lastSeenAt = this.now();
    return { room, participant };
  }

  leave(code, participantId) {
    const room = this.getRoom(code);
    const existed = room.participants.delete(participantId);
    return { room, existed };
  }

  setTyping(code, participantId, { isTyping, cursorLine } = {}) {
    const room = this.getRoom(code);
    const participant = this._participant(room, participantId);
    participant.lastSeenAt = this.now();
    participant.typing = Boolean(isTyping);
    // Typing flags self-expire so a crashed tab cannot "type" forever.
    participant.typingUntil = isTyping ? this.now() + 3000 : 0;
    participant.cursorLine =
      Number.isInteger(cursorLine) && cursorLine >= 1 ? cursorLine : null;
    return { room, participant };
  }

  /**
   * Replace the document, guarded by optimistic concurrency.
   * The client sends the version its edit was based on; if the room
   * has moved on, the edit is rejected with the current document so
   * the client can resync instead of clobbering newer work.
   */
  updateDocument(code, { participantId, code: nextDocument, version } = {}) {
    const room = this.getRoom(code);
    const participant = this._participant(room, participantId);
    if (typeof nextDocument !== 'string' || nextDocument.length > MAX_CODE_LENGTH) {
      throw new RoomError(400, `code must be a string of at most ${MAX_CODE_LENGTH} characters`);
    }
    if (!Number.isInteger(version)) {
      throw new RoomError(400, 'version (integer) is required');
    }
    if (version !== room.version) {
      throw new RoomError(409, 'stale version: the document changed since you loaded it', {
        currentVersion: room.version,
        currentDocument: room.document,
        language: room.language,
      });
    }
    room.document = nextDocument;
    room.version += 1;
    room.updatedAt = this.now();
    participant.lastSeenAt = this.now();
    return { room, participant };
  }

  setLanguage(code, { participantId, language } = {}) {
    const room = this.getRoom(code);
    const participant = this._participant(room, participantId);
    if (!LANGUAGES.includes(language)) {
      throw new RoomError(400, `language must be one of: ${LANGUAGES.join(', ')}`);
    }
    room.language = language;
    room.version += 1; // language is part of the shared state
    room.updatedAt = this.now();
    participant.lastSeenAt = this.now();
    return { room, participant };
  }

  saveSnapshot(code, { participantId, name } = {}) {
    const room = this.getRoom(code);
    const participant = this._participant(room, participantId);
    if (room.snapshots.length >= MAX_SNAPSHOTS_PER_ROOM) {
      throw new RoomError(400, `snapshot limit reached (${MAX_SNAPSHOTS_PER_ROOM} per room)`);
    }
    const snapshot = {
      id: crypto.randomUUID(),
      name: cleanName(name) === 'Guest' && !name ? `Snapshot ${room.snapshots.length + 1}` : cleanName(name),
      language: room.language,
      document: room.document,
      version: room.version,
      createdBy: participant.name,
      createdAt: this.now(),
    };
    room.snapshots.push(snapshot);
    participant.lastSeenAt = this.now();
    return { room, snapshot };
  }

  listSnapshots(code) {
    const room = this.getRoom(code);
    // Metadata only; documents can be large and the panel does not need them.
    return room.snapshots.map(({ document, ...meta }) => ({
      ...meta,
      size: document.length,
    }));
  }

  restoreSnapshot(code, snapshotId, { participantId, version } = {}) {
    const room = this.getRoom(code);
    const participant = this._participant(room, participantId);
    const snapshot = room.snapshots.find((s) => s.id === snapshotId);
    if (!snapshot) throw new RoomError(404, 'snapshot not found');
    if (version !== undefined && version !== room.version) {
      throw new RoomError(409, 'stale version: the document changed since you loaded it', {
        currentVersion: room.version,
        currentDocument: room.document,
        language: room.language,
      });
    }
    room.document = snapshot.document;
    room.language = snapshot.language;
    room.version += 1; // restore is a new version, never a rewind
    room.updatedAt = this.now();
    participant.lastSeenAt = this.now();
    return { room, snapshot, participant };
  }

  /** Public, JSON-safe view of a room (presence pruned, typing expired). */
  serialize(room) {
    this.prunePresence(room);
    const nowMs = this.now();
    return {
      code: room.code,
      language: room.language,
      document: room.document,
      version: room.version,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      participants: [...room.participants.values()].map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        joinedAt: p.joinedAt,
        typing: p.typing && p.typingUntil > nowMs,
        cursorLine: p.cursorLine,
      })),
      snapshots: this.listSnapshots(room.code),
    };
  }
}

module.exports = {
  RoomStore,
  RoomError,
  LANGUAGES,
  STARTER_CODE,
  MAX_CODE_LENGTH,
};
