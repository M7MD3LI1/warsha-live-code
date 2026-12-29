'use strict';

/* warsha-live-code client.
 *
 * Sync model (mirrors the server): the document is edited locally and
 * saved as a full replacement carrying the version it was based on.
 * The server accepts it only if that version is still current
 * (optimistic concurrency); otherwise it replies 409 with the current
 * document and this client resyncs to it, telling the user what
 * happened instead of silently losing either side's work.
 * Remote changes arrive over Server-Sent Events.
 */

const $ = (id) => document.getElementById(id);
const { highlight, escapeHtml } = window.WarshaHighlight;

const state = {
  roomCode: null,
  participant: null,
  version: null,
  language: 'javascript',
  lastSyncedDocument: '',
  eventSource: null,
  heartbeatTimer: null,
  saveTimer: null,
  typingIdleTimer: null,
  lastTypingSentAt: 0,
  saving: false,
};

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `request failed (${res.status})`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

/* ---------------- editor rendering ---------------- */

function renderEditorChrome() {
  const editor = $('editor');
  const lineCount = editor.value.split('\n').length;
  $('line-numbers').textContent = Array.from({ length: lineCount }, (_, i) => i + 1).join('\n');
  $('line-numbers').scrollTop = editor.scrollTop;
  $('preview').querySelector('code').innerHTML =
    highlight(editor.value, state.language) + '\n';
}

function setDocument(document, version, language) {
  const editor = $('editor');
  const cursor = editor.selectionStart;
  editor.value = document;
  state.version = version;
  state.language = language;
  state.lastSyncedDocument = document;
  $('language-select').value = language;
  $('version-label').textContent = `version ${version}`;
  // Keep the caret roughly where it was when a remote edit lands.
  const clamped = Math.min(cursor, document.length);
  try { editor.setSelectionRange(clamped, clamped); } catch { /* not focused */ }
  renderEditorChrome();
}

function showNotice(message) {
  const notice = $('notice');
  notice.textContent = message;
  notice.classList.remove('hidden');
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => notice.classList.add('hidden'), 7000);
}

/* ---------------- presence / snapshots ---------------- */

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0].toUpperCase()).join('') || '?';
}

function renderPresence(participants) {
  const box = $('presence');
  box.innerHTML =
    participants
      .map(
        (p) =>
          `<span class="avatar${p.typing ? ' typing' : ''}" style="background:${escapeHtml(p.color)}" ` +
          `title="${escapeHtml(p.name)}${p.id === state.participant.id ? ' (you)' : ''}">${escapeHtml(initials(p.name))}</span>`
      )
      .join('') +
    `<span class="presence-names">${participants.length} in room</span>`;

  const typingOthers = participants.filter((p) => p.typing && p.id !== state.participant.id);
  $('typing-line').textContent = typingOthers.length
    ? typingOthers
        .map((p) => `${p.name} is typing${p.cursorLine ? ` near line ${p.cursorLine}` : ''}…`)
        .join('  ')
    : '';
}

function renderSnapshots(snapshots) {
  const list = $('snapshot-list');
  if (!snapshots.length) {
    list.innerHTML = '<li class="muted">No snapshots yet</li>';
    return;
  }
  list.innerHTML = snapshots
    .slice()
    .reverse()
    .map((snap) => {
      const when = new Date(snap.createdAt).toLocaleTimeString([], {
        hour: '2-digit', minute: '2-digit',
      });
      return `<li>
        <div class="snapshot-info">
          <div class="snapshot-name">${escapeHtml(snap.name)}</div>
          <div class="snapshot-meta">${escapeHtml(snap.language)} · v${snap.version} · by ${escapeHtml(snap.createdBy)} · ${when}</div>
        </div>
        <button class="btn btn-small" type="button" data-restore="${escapeHtml(snap.id)}">Restore</button>
      </li>`;
    })
    .join('');
  list.querySelectorAll('[data-restore]').forEach((button) => {
    button.addEventListener('click', () => restoreSnapshot(button.dataset.restore));
  });
}

/* ---------------- room state from server ---------------- */

function applyRoom(room, { editedBy } = {}) {
  renderPresence(room.participants);
  renderSnapshots(room.snapshots);
  $('version-label').textContent = `version ${room.version}`;

  if (room.version === state.version && room.language === state.language) return;

  const editor = $('editor');
  const hasUnsavedLocalEdits = editor.value !== state.lastSyncedDocument;
  if (editedBy === state.participant.id) {
    // Our own save echoed back: just track the new version.
    state.version = room.version;
    state.language = room.language;
    state.lastSyncedDocument = room.document;
    $('language-select').value = room.language;
    return;
  }
  if (hasUnsavedLocalEdits && room.document !== editor.value) {
    // Do not clobber typing in progress. The next save will meet a
    // 409 and resync explicitly, with a notice to the user.
    showNotice('Someone else just saved a change. Your next save will resync to their version.');
    return;
  }
  setDocument(room.document, room.version, room.language);
}

/* ---------------- saving ---------------- */

async function saveDocument() {
  if (state.saving) {
    scheduleSave(300);
    return;
  }
  const editor = $('editor');
  const codeToSave = editor.value;
  if (codeToSave === state.lastSyncedDocument) return;
  state.saving = true;
  $('save-state').textContent = 'saving…';
  try {
    const { room } = await api(`/api/rooms/${state.roomCode}/document`, {
      participantId: state.participant.id,
      code: codeToSave,
      version: state.version,
    });
    state.version = room.version;
    state.lastSyncedDocument = codeToSave;
    $('version-label').textContent = `version ${room.version}`;
    $('save-state').textContent = 'saved ✓';
    // Typed more while the request was in flight? Save again.
    if (editor.value !== codeToSave) scheduleSave(400);
  } catch (err) {
    if (err.status === 409 && err.data.currentDocument !== undefined) {
      setDocument(err.data.currentDocument, err.data.currentVersion, err.data.language);
      $('save-state').textContent = 'resynced';
      showNotice(
        'A teammate saved first, so your conflicting edit was not applied. ' +
        'The editor now shows the current shared version.'
      );
    } else {
      $('save-state').textContent = 'save failed — retrying';
      scheduleSave(2000);
    }
  } finally {
    state.saving = false;
  }
}

function scheduleSave(delay = 500) {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveDocument, delay);
}

function cursorLine() {
  const editor = $('editor');
  return editor.value.slice(0, editor.selectionStart).split('\n').length;
}

function notifyTyping() {
  const now = Date.now();
  if (now - state.lastTypingSentAt > 1500) {
    state.lastTypingSentAt = now;
    api(`/api/rooms/${state.roomCode}/typing`, {
      participantId: state.participant.id,
      isTyping: true,
      cursorLine: cursorLine(),
    }).catch(() => {});
  }
  clearTimeout(state.typingIdleTimer);
  state.typingIdleTimer = setTimeout(() => {
    api(`/api/rooms/${state.roomCode}/typing`, {
      participantId: state.participant.id,
      isTyping: false,
      cursorLine: cursorLine(),
    }).catch(() => {});
  }, 2500);
}

/* ---------------- snapshots & language ---------------- */

async function saveSnapshot() {
  const name = $('snapshot-name').value.trim();
  try {
    const { snapshots } = await api(`/api/rooms/${state.roomCode}/snapshots`, {
      participantId: state.participant.id,
      name: name || undefined,
    });
    $('snapshot-name').value = '';
    renderSnapshots(snapshots);
    showNotice('Snapshot saved.');
  } catch (err) {
    showNotice(`Could not save snapshot: ${err.message}`);
  }
}

async function restoreSnapshot(snapshotId) {
  try {
    const { room, snapshot } = await api(
      `/api/rooms/${state.roomCode}/snapshots/${snapshotId}/restore`,
      { participantId: state.participant.id, version: state.version }
    );
    setDocument(room.document, room.version, room.language);
    renderSnapshots(room.snapshots);
    showNotice(`Restored snapshot "${snapshot.name}" as version ${room.version}.`);
  } catch (err) {
    if (err.status === 409 && err.data.currentDocument !== undefined) {
      setDocument(err.data.currentDocument, err.data.currentVersion, err.data.language);
      showNotice('The document changed first; resynced. Try restoring again.');
    } else {
      showNotice(`Could not restore snapshot: ${err.message}`);
    }
  }
}

async function changeLanguage(language) {
  try {
    const { room } = await api(`/api/rooms/${state.roomCode}/language`, {
      participantId: state.participant.id,
      language,
    });
    state.version = room.version;
    state.language = room.language;
    $('version-label').textContent = `version ${room.version}`;
    renderEditorChrome();
  } catch (err) {
    $('language-select').value = state.language;
    showNotice(`Could not change language: ${err.message}`);
  }
}

/* ---------------- joining / leaving ---------------- */

function enterRoom(room, participant) {
  state.roomCode = room.code;
  state.participant = participant;
  $('lobby').classList.add('hidden');
  $('room').classList.remove('hidden');
  $('room-meta').classList.remove('hidden');
  $('room-code').textContent = room.code;
  setDocument(room.document, room.version, room.language);
  renderPresence(room.participants);
  renderSnapshots(room.snapshots);
  history.replaceState(null, '', `?room=${room.code}`);

  const badge = $('connection');
  state.eventSource = new EventSource(`/api/rooms/${room.code}/stream`);
  const onRoomEvent = (message) => {
    badge.textContent = '● live';
    badge.className = 'badge badge-live';
    try {
      const data = JSON.parse(message.data);
      if (data.room) applyRoom(data.room, { editedBy: data.editedBy });
      if (data.restoredSnapshot) showNotice(`Snapshot "${data.restoredSnapshot}" was restored.`);
    } catch { /* ignore malformed frame */ }
  };
  ['room', 'presence', 'document', 'typing', 'snapshots'].forEach((eventName) =>
    state.eventSource.addEventListener(eventName, onRoomEvent)
  );
  state.eventSource.onerror = () => {
    badge.textContent = 'reconnecting…';
    badge.className = 'badge badge-down';
  };

  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = setInterval(() => {
    api(`/api/rooms/${state.roomCode}/heartbeat`, {
      participantId: state.participant.id,
    }).catch(() => {});
  }, 10000);
}

async function leaveRoom() {
  try {
    await api(`/api/rooms/${state.roomCode}/leave`, {
      participantId: state.participant.id,
    });
  } catch { /* leaving anyway */ }
  if (state.eventSource) state.eventSource.close();
  clearInterval(state.heartbeatTimer);
  state.roomCode = null;
  state.participant = null;
  $('room').classList.add('hidden');
  $('room-meta').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  history.replaceState(null, '', location.pathname);
}

function lobbyError(message) {
  const box = $('lobby-error');
  box.textContent = message;
  box.classList.remove('hidden');
}

function chosenName() {
  const name = $('name-input').value.trim() || 'Guest';
  localStorage.setItem('warsha-name', name);
  return name;
}

async function createRoom() {
  $('lobby-error').classList.add('hidden');
  try {
    const { room, participant } = await api('/api/rooms', {
      name: chosenName(),
      language: $('create-language').value,
    });
    enterRoom(room, participant);
  } catch (err) {
    lobbyError(`Could not create room: ${err.message}`);
  }
}

async function joinRoom(code) {
  $('lobby-error').classList.add('hidden');
  const roomCode = (code || $('join-code').value).trim().toUpperCase();
  if (!roomCode) return lobbyError('Enter a room code first (try DEMO42).');
  try {
    const { room, participant } = await api(`/api/rooms/${roomCode}/join`, {
      name: chosenName(),
    });
    enterRoom(room, participant);
  } catch (err) {
    lobbyError(
      err.status === 404
        ? `Room ${roomCode} was not found. Check the code, or create a new room.`
        : `Could not join room: ${err.message}`
    );
  }
}

/* ---------------- wiring ---------------- */

$('create-room').addEventListener('click', createRoom);
$('join-room').addEventListener('click', () => joinRoom());
$('join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
$('leave-room').addEventListener('click', leaveRoom);
$('save-snapshot').addEventListener('click', saveSnapshot);
$('language-select').addEventListener('change', (e) => changeLanguage(e.target.value));

$('copy-link').addEventListener('click', async () => {
  const link = `${location.origin}${location.pathname}?room=${state.roomCode}`;
  try {
    await navigator.clipboard.writeText(link);
    $('copy-link').textContent = 'Copied ✓';
    setTimeout(() => { $('copy-link').textContent = 'Copy invite link'; }, 2000);
  } catch {
    window.prompt('Copy this invite link:', link);
  }
});

const editor = $('editor');
editor.addEventListener('input', () => {
  renderEditorChrome();
  $('save-state').textContent = 'editing…';
  scheduleSave(500);
  notifyTyping();
});
editor.addEventListener('scroll', () => {
  $('line-numbers').scrollTop = editor.scrollTop;
});
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart, selectionEnd, value } = editor;
    editor.value = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`;
    editor.setSelectionRange(selectionStart + 2, selectionStart + 2);
    editor.dispatchEvent(new Event('input'));
  }
});

// Best-effort goodbye so presence clears immediately on tab close.
window.addEventListener('beforeunload', () => {
  if (state.roomCode && state.participant) {
    navigator.sendBeacon(
      `/api/rooms/${state.roomCode}/leave`,
      new Blob([JSON.stringify({ participantId: state.participant.id })], {
        type: 'application/json',
      })
    );
  }
});

// Prefill name + room code from storage / invite link.
$('name-input').value = localStorage.getItem('warsha-name') || '';
const invitedRoom = new URLSearchParams(location.search).get('room');
if (invitedRoom) $('join-code').value = invitedRoom.toUpperCase();
