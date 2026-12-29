# warsha-live-code

«ورشة» كود جماعية على الويب: اعمل غرفة، ابعت الكود أو اللينك لصحابك، واكتبوا في نفس الملف في نفس اللحظة — مع قائمة حضور بأسماء وألوان، مؤشر «بيكتب دلوقتي»، ولقطات (snapshots) تقدروا ترجعوا لها في أي وقت. المشروع مكتوب بـ Node.js من غير أي مكتبات خارجية: السيرفر والتزامن اللحظي (Server-Sent Events) وملوّن الكود (syntax highlighter) كلها مبنية من الصفر على المكتبة القياسية والـ vanilla JavaScript. أنا محمد علي، وبنيته عشان أجرّب بنفسي أصعب سؤال في أدوات التعاون: إيه اللي يحصل لما اتنين يعدّلوا في نفس اللحظة؟

A collaborative code room built with the Node.js standard library only — no frameworks, no npm install, no CDN. Create a room, share the code or invite link, and edit one shared document together with presence, typing indicators, snapshots, and a hand-written syntax highlighter.

## Features

- **Rooms by code** — create a room and get a 6-character code (unambiguous alphabet, easy to read aloud) plus a shareable `?room=CODE` invite link. A demo room `DEMO42` is seeded on startup.
- **Presence** — join with a name, get a colour and avatar; heartbeat keeps you listed, silence for 30 seconds (or an explicit leave / tab close) removes you.
- **Live document sync** — edits are saved as full-document replacements guarded by a version number and broadcast to everyone over SSE. Typing indicators with cursor line are included.
- **Snapshots** — save named checkpoints, list them, and restore any of them; a restore becomes a new version rather than rewinding history.
- **Language selector + highlighter** — JavaScript, Python, HTML and CSS, coloured by a small tokenizer-based highlighter written for this project (`public/highlight.js`), shown in a preview pane next to the editor with line numbers.

## Architecture

```
server.js            HTTP server: API routing, static files, SSE broadcasts
src/rooms.js         Room store: presence, versioned document, snapshots
public/index.html    Lobby + room UI
public/app.js        Client sync logic (debounced saves, 409 resync, SSE)
public/highlight.js  Tokenizer-based syntax highlighter (browser + Node)
public/styles.css    Styling, including token colours
test/                node:test suites (store, highlighter, HTTP + SSE)
```

Each room is an in-memory object: document text, a monotonically increasing `version`, a presence map, and a snapshot list. Mutations go through `src/rooms.js`, which throws typed `RoomError`s carrying HTTP statuses; `server.js` translates them to JSON and broadcasts the new room state to SSE subscribers.

## Design decisions

- **Optimistic concurrency instead of OT/CRDT — deliberately.** Real-time editors like Google Docs merge concurrent keystrokes with Operational Transformation or CRDTs. That is the right tool at scale, but it is a large amount of subtle machinery. This project instead versions the whole document: a save must name the version it was based on, and a stale save is rejected with `409` plus the current document, so the client resyncs and tells the user instead of silently overwriting a teammate. The honest trade-off: two people typing in the same second will see one edit bounce and resync, rather than both edits merging character-by-character. For a small shared scratchpad, "never lose work silently" beats seamless merging, and the protocol stays simple enough to explain in one paragraph.
- **SSE for broadcasts, POST for edits.** Updates flow server → clients only, so Server-Sent Events (with free auto-reconnect) fit better than WebSockets; edits are ordinary HTTP POSTs.
- **Presence by heartbeat + TTL.** Clients heartbeat every 10s; the store prunes anyone silent for 30s, and typing flags self-expire after 3s. A crashed tab therefore cannot haunt the room. The clock is injectable, so expiry is unit-tested without waiting.
- **A lexer, not a parser, for highlighting.** `highlight.js` scans once with per-language token patterns (comments and strings win over keywords inside them) and always emits escaped HTML. Exotic constructs may colour imperfectly; the output is never unsafe.
- **In-memory rooms.** Rooms vanish on restart — acceptable for ephemeral workshops, and the store is isolated in one module if persistence is ever needed.

## Setup / run

Requires Node.js 18 or newer. No install step.

```bash
node server.js          # or: npm start
# open http://localhost:3000
```

Join the seeded demo room with code `DEMO42`, or create your own and share the invite link. Open the same room in two browser windows to see presence, typing and sync working.

Environment variables:

| Variable    | Default | Meaning                                  |
|-------------|---------|------------------------------------------|
| `PORT`      | `3000`  | Port to listen on.                       |
| `SEED_DEMO` | `1`     | Set to `0` to skip the `DEMO42` room.    |

## API

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `POST` | `/api/rooms` | Create a room. Body: `{name?, language?, code?}` — with `name`, you also join immediately. Returns `201 {room, participant}`. |
| `GET` | `/api/rooms/:code` | Current room state (document, version, presence, snapshot metadata). |
| `POST` | `/api/rooms/:code/join` | Join with `{name}`. Returns `{room, participant}`. |
| `POST` | `/api/rooms/:code/heartbeat` | Keep presence alive: `{participantId}`. |
| `POST` | `/api/rooms/:code/leave` | Leave the room: `{participantId}`. |
| `POST` | `/api/rooms/:code/document` | Save an edit: `{participantId, code, version}`. `409 {currentVersion, currentDocument, language}` if `version` is stale. |
| `POST` | `/api/rooms/:code/language` | Change language: `{participantId, language}` (`javascript` \| `python` \| `html` \| `css`). |
| `POST` | `/api/rooms/:code/typing` | Typing indicator: `{participantId, isTyping, cursorLine}`. |
| `POST` | `/api/rooms/:code/snapshots` | Save a snapshot: `{participantId, name?}`. |
| `GET` | `/api/rooms/:code/snapshots` | List snapshot metadata. |
| `POST` | `/api/rooms/:code/snapshots/:id/restore` | Restore: `{participantId, version?}` (stale `version` → `409`). |
| `GET` | `/api/rooms/:code/stream` | SSE stream: `room`, `presence`, `document`, `typing`, `snapshots` events, each carrying the full room state. |
| `GET` | `/api/health` | `{status: "ok", rooms}`. |

## Testing

```bash
npm test
```

Suites cover the room lifecycle, version-conflict rejection (the losing edit never clobbers the winner), snapshot save/list/restore, presence and typing expiry with an injected clock, the highlighter (token round-trip, keyword-vs-string precedence, HTML escaping), and end-to-end HTTP + SSE behaviour.

## License

MIT — see [LICENSE](LICENSE). © 2026 Muhammad Ali.
