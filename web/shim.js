'use strict'

/**
 * The preload bridge, rewritten for the browser.
 *
 * The renderer (src/renderer/js/*) reaches its host through exactly one object,
 * window.tcpchat, and knows nothing about Electron. This file installs the same
 * object over HTTP and a WebSocket, so the whole view layer — markdown, KaTeX,
 * the UI sets, search, the composer, the settings dialog — runs unchanged in a
 * page served by the Worker, with messages and files living in Cloudflare.
 *
 * What differs from the desktop bridge, and why:
 *
 *   transport  one WebSocket to /ws instead of IPC, plus REST for history,
 *              uploads and downloads. That socket is the "TCP connection": a
 *              single long-lived connection that the server pushes down, rather
 *              than a client polling a file listing.
 *   accounts   a login is a nickname and a password, and a room is a password the
 *              Worker hashes into a room id. The account token is used only to
 *              list, open and leave rooms; the room token it buys is what every
 *              chat request carries. Both live in memory only.
 *   rooms      the account's rooms are a server-side list (the Worker keeps one
 *              membership row per account and room), so the same list is there
 *              on every browser. The sidebar draws it; switching rooms replaces
 *              the shim's message store and reconnects the socket, without
 *              reloading the page.
 *   settings   localStorage, because there is no main process to own a file.
 *   glass      reported as unsupported so the renderer dims the controls that
 *              need the native panel instead of failing on them.
 *   desktop-only calls (window buttons, data directory, taskbar flash, zoom
 *   plumbing) answer with a no-op result rather than throwing, so the renderer
 *   keeps one code path.
 */

import {
  confirmDanger,
  confirmRemoveRoom,
  displayTitleOf,
  mountRoomsUI,
  openAddRoomDialog,
  openAnnouncementDialog,
  openDirectDialog,
  openNotificationPrompt,
  openRoomManageDialog,
  renderRoomList,
  setAccountName,
  setActiveRoom,
  setManageVisible,
  showNoRoom as setNoRoomOverlay,
} from './rooms.js'
import { createBotCore } from './bot-core.js'

const SETTINGS_KEY = 'tcpchat.web.settings'
/*
 * Accounts, not a room password.
 *
 * Every visit starts with 登录 or 注册: one nickname, one password, and the Worker
 * hands back a session token that authorises this page while it is open. The
 * Worker also sets an HttpOnly browser-session cookie, so a reload trades it for
 * a fresh in-memory token through /api/auth/restore instead of asking again —
 * 刷新页面保持登录 is always on. The token this script holds never touches
 * storage; the cookie expires when the browser closes.
 */

/* The field set the renderer reads. A few of them (chatFolder, pollSeconds) only
   exist so the renderer can hold the same shape everywhere; the web client does
   its own sync and never polls. */
const DEFAULTS = {
  nwUrl: '',
  chatFolder: 'nw集训/学生资料临存/tcp_chat',
  nickname: '',
  pollSeconds: 1,
  historyDays: 7,
  autoScroll: true,
  theme: 0,
  uiStyle: 'site',
  fontFamily: '',
  glassEnabled: false,
  glassQuality: 0,
  zoomLevel: 0,
  notifyOnMessage: true,
  /*
   * 刷新页面保持登录 is always on: the Worker installs its browser-session
   * restore cookie on every login/register, and there is no setting to turn it
   * off any more. This copy exists only for the settings shape the renderer
   * reads; it is not a client-side persistence switch.
   */
  keepSignedIn: true,
  launchAtLogin: false,
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus'])

const CONTENT_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/ogg',
  pdf: 'application/pdf', txt: 'text/plain', json: 'application/json',
  zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const extensionOf = (name) => {
  const hit = /\.([A-Za-z0-9]+)$/.exec(String(name || ''))
  return hit ? hit[1].toLowerCase() : ''
}

/**
 * Is this an iPhone/iPad browser/web app?
 *
 * Audio is the one attachment kind where Safari is picky about a streamed
 * response while a same-origin blob with the declared type always decodes.
 * See attachmentUrl for the iOS-only blob path.
 */
const isIOSDevice = () => {
  const ua = String((typeof navigator !== 'undefined' && navigator.userAgent) || '')
  if (/iPad|iPhone|iPod/.test(ua)) return true
  // iPadOS 13+ reports MacIntel with touch points; a real Mac has 0.
  const platform = String((typeof navigator !== 'undefined' && navigator.platform) || '')
  return platform === 'MacIntel' && Number(navigator.maxTouchPoints) > 1
}

const guessKind = (name) => {
  const ext = extensionOf(name)
  if (IMAGE_EXT.has(ext)) return 2
  if (VIDEO_EXT.has(ext)) return 3
  if (AUDIO_EXT.has(ext)) return 4
  return 1
}

/** The attachment kind a clipboard file's MIME type implies, or 0. */
const kindFromType = (type) => {
  const value = String(type || '').toLowerCase()
  if (value.startsWith('image/')) return 2
  if (value.startsWith('video/')) return 3
  if (value.startsWith('audio/')) return 4
  return 0
}

/**
 * Resolve the kind for an upload.
 *
 * An explicit kind always wins. Otherwise the file name's extension decides,
 * and only when there is no extension at all does the MIME type get a say: a
 * clipboard screenshot can arrive as "image.png" (extension works) or as a
 * generic "image" (type works), and a pasted .txt must stay a generic file even
 * if some browser reports a text/* MIME.
 */
const resolveKind = (kind, name, type) => {
  const explicit = Number(kind) > 0 ? Number(kind) : 0
  if (explicit > 0) return explicit
  if (extensionOf(name) !== '') return guessKind(name)
  const byType = kindFromType(type)
  return byType > 0 ? byType : 1
}

/**
 * The name the chat shows and the browser saves.
 *
 * The Worker's `isSafeDisplayName` rule, but the client sanitises before sending
 * so a crafted File name can never reach a saved-file dialog looking like a path:
 * control characters (CR/LF are header-injection material), quotes, backslashes
 * and slashes are stripped; everything else Unicode is kept — 中文, spaces,
 * parentheses and dots are exactly what a file name may contain. The cap keeps a
 * name readable in the chat card; the fallback keeps an empty name from becoming
 * an unnamed attachment.
 *
 * @param {unknown} name
 * @returns {string}
 */
function safeDisplayName(name) {
  const cleaned = String(name == null ? '' : name)
    .replace(/[\u0000-\u001F\u007F"\\/]+/g, '')
    .trim()
  const capped = cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned
  return capped === '' || capped === '.' || capped === '..' ? 'file' : capped
}

/*
 * MIME type -> object-key extension, for a file whose name carries no usable
 * extension (a pasted clipboard image is often just "image"). The key needs an
 * extension because the Worker answers Content-Type from it.
 */
const MIME_KEY_EXTENSIONS = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/heic': 'heic',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/ogg': 'ogv',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
  'audio/webm': 'weba', 'audio/aac': 'aac', 'audio/flac': 'flac',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'application/json': 'json',
  'application/zip': 'zip',
}

/**
 * The ASCII half of an attachment's object key.
 *
 * The Worker stores attachment bytes under a key that may only use
 * [A-Za-z0-9._-] — the display name can never be the key — so the key keeps a
 * safe extension (which is also what the Worker derives Content-Type from) and
 * nothing else. The message's attach.name is what the chat shows and what
 * ?name= carries, so 中文名.png is stored as att_<epoch>_<hex>_png while every
 * surface (card, download dialog, header) still says 中文名.png.
 *
 * @param {string} displayName
 * @param {string} [type] MIME type, used when the name has no usable extension
 * @returns {string}
 */
function objectKeyExtension(displayName, type) {
  const ext = extensionOf(displayName)
  if (/^[a-z0-9]{1,10}$/.test(ext)) return '.' + ext
  const mime = String(type || '').split(';')[0].trim().toLowerCase()
  const derived = MIME_KEY_EXTENSIONS[mime]
  return derived ? '.' + derived : '.bin'
}

const randomHex = (bytes) => {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

/* ------------------------------------------------------------------ */
/* Settings — localStorage instead of %LOCALAPPDATA%                   */
/* ------------------------------------------------------------------ */

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

const settings = Object.assign({}, DEFAULTS, readJson(SETTINGS_KEY, {}))

/*
 * Only the DeepSeek official site UI set remains. A settings object saved by an
 * older build may still name one of the removed sets; rewrite it once here so
 * the store agrees with what the renderer now always applies (site.css).
 */
if (settings.uiStyle !== 'site') {
  settings.uiStyle = 'site'
  saveSettings()
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch (err) {
    console.warn('[tcpchat] could not persist settings', err)
  }
}

/** The snapshot the renderer keeps, which is not the same as the store. */
function settingsSnapshot() {
  return Object.assign({}, settings, {
    hasNwPassword: Boolean(account),
  })
}

/** The signed-in account, { token, name, admin }, for this page load only. */
let account = null

/**
 * The room session a room open bought: { token, name, admin }.
 *
 * This is the credential every chat request carries, and it belongs to one room.
 * Switching rooms replaces it; clearing the last room clears it.
 */
let session = null

/** The account's rooms, exactly as GET /api/rooms listed them. */
let rooms = []

/**
 * Group announcements by room id, filled from GET /api/rooms, room opens and
 * announcement-changed socket frames. Keeping it per room means painting a
 * cached room never flashes the previous room's announcement under a new title.
 */
const roomAnnouncements = new Map()

/**
 * Join applications this page submitted (or learned about), by room id.
 *
 * An approval room answers /api/rooms/add with {pending:true} and no token, so
 * the room cannot be listed in the sidebar; this is what lets the client say
 * "waiting for approval" without asking the server again. rooms.joinStatus()
 * refreshes and updates it.
 */
const pendingJoins = new Map()

/** The room the chat pane is showing, or '' when there is none yet. */
let activeRoom = ''

/** The open room's title, kept as a fallback for a room missing from rooms[]. */
let activeRoomTitle = ''

/**
 * What the signed-in account may do to the open room.
 *
 * canManage is the server's own answer (admin flag OR room creator); the client
 * only uses it to decide which controls to show. Every mutation is re-checked by
 * the Worker against the room session, so a tampered page grants nothing.
 */
let roomCanManage = false
let roomIsOwner = false
let roomOwnerName = ''

/** True while a switch is in flight, so a double click cannot start two. */
let roomSwitching = false

/**
 * Bumped whenever the room the pane is showing changes (open, clear, leave).
 *
 * A history fetch is an async read of one room, and a switch can happen while
 * it is in flight — a socket hello reload, or the open that wins a double
 * click. loadHistory compares this counter before it writes the store so a
 * late answer for the room that just went away cannot land on the new one.
 */
let roomEpoch = 0

/**
 * New-member history gating for the open room.
 *
 * The Worker filters the log to the rows newer than the membership's join
 * watermark and says so additively (historyGated/hiddenCount on state, hello and
 * open/add answers); the client only draws the hint that explains the gap. An
 * owner or a global admin is never gated by the server, and the hint is hidden
 * for them anyway. `historyHintDismissed` is per room entry: switching rooms (or
 * re-entering one) brings the hint back, dismissing it only silences this visit.
 */
let historyGated = false
let historyHidden = 0
let historyHintDismissed = false

/** The id of the injected hint bar; the element is created here, not in HTML. */
const HISTORY_HINT_ID = 'web-history-hint'

/**
 * Recent pages per room, so a switch back can paint the room before the open
 * answers. Bounded: the browser should not hold every room's history forever.
 */
const ROOM_PAGE_CACHE_LIMIT = 6
const roomPageCache = new Map()

/** The account token, and the room token, are both memory-only. */
function sessionToken() {
  return session ? session.token : ''
}

function setSession(next) {
  roomEpoch += 1
  /* A new room session: an upload that was still running belongs to the room
     being replaced, so it must not finish and post its message here. */
  abortCurrentUpload()
  /* A new room token invalidates every attachment URL the viewers hold. */
  clearAttachmentUrls()
  session = next && next.token
    ? { token: next.token, name: next.name || '', admin: Boolean(next.admin) }
    : null
  if (session) {
    /* The account name is the identity the renderer compares against to decide
       which bubbles are "mine", so it replaces the old free-text nickname. */
    settings.nickname = session.name
    saveSettings()
  }
}

function clearSession() {
  roomEpoch += 1
  abortCurrentUpload()
  session = null
  /* The next account has its own room, so the old room's quota state is not
     carried over; enabled by default until the next status read. */
  filesState = defaultFilesState()
  filesSignature = ''
  filesFetchedAt = 0
}

/**
 * What the open room lets this account do, as the renderer and the manage
 * dialog read it. The server is the authority; this is display state.
 */
function permissionsSnapshot() {
  if (botMode) {
    return { room: BOT_ROOM_ID, canManage: false, isOwner: false, globalAdmin: false, roomOwner: '' }
  }
  return {
    room: activeRoom,
    canManage: Boolean(activeRoom && roomCanManage),
    isOwner: Boolean(activeRoom && roomIsOwner),
    globalAdmin: Boolean(session && session.admin),
    roomOwner: activeRoom ? roomOwnerName : '',
  }
}

/** Tell the renderer and the title bar that the open room's powers changed. */
function emitPermissions() {
  emit('permissions-changed', permissionsSnapshot())
  /* The gating hint is a member-only notice; an owner/admin flag landing after
     the page must remove it (and a demotion can bring it back). */
  renderHistoryHint()
}

/* ------------------------------------------------------------------ */
/* Event bus — the renderer subscribes with api.on(channel, handler)    */
/* ------------------------------------------------------------------ */

const listeners = new Map()

function emit(channel, payload) {
  const handlers = listeners.get(channel)
  if (!handlers) return
  for (const handler of handlers) {
    try {
      handler(payload)
    } catch (err) {
      console.error('[tcpchat] listener for "' + channel + '" threw', err)
    }
  }
}

function on(channel, handler) {
  if (typeof handler !== 'function') return () => {}
  const set = listeners.get(channel) || new Set()
  set.add(handler)
  listeners.set(channel, set)
  return () => set.delete(handler)
}

/* ------------------------------------------------------------------ */
/* The room — history in memory, a socket for what happens next         */
/* ------------------------------------------------------------------ */

/** remoteName -> internal message. */
const byRemoteName = new Map()
let ordered = []

let lastSync = null
let connection = { ok: false, message: '正在连接…', connected: false }
let hasMore = false
/*
 * The highest message seq the local store has seen.
 *
 * The socket's hello used to re-send its newest page on every connect, even
 * though the page had just fetched the same rows from /api/state. Sending this
 * cursor with the upgrade lets the room object seed only what is actually
 * missing — normally nothing on an open, and just the gap on a reconnect.
 */
let historySeq = 0
let stats = {}

/**
 * The open room's live state, as the socket last reported it.
 *
 * presence: who is connected right now ({name, admin, owner}, one row per
 * account even with several tabs). callMembers: who is in the room's voice call
 * ({name, muted}, ordered by join time). Both are pushed by the Room object on
 * every change, so no client poll is involved; the first snapshot arrives in the
 * socket's hello frame.
 */
let presenceMembers = []
let callMembers = []

function normalizePresence(list) {
  const rows = Array.isArray(list) ? list : []
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (!row || typeof row.name !== 'string' || row.name === '') continue
    const key = row.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name: row.name, admin: row.admin === true, owner: row.owner === true })
  }
  return out
}

function normalizeCallMembers(list) {
  const rows = Array.isArray(list) ? list : []
  return rows
    .filter((row) => row && typeof row.name === 'string' && row.name !== '')
    .map((row) => ({ name: row.name, muted: row.muted === true, camera: row.camera === true }))
}

function presenceSignature(list) {
  return list.map((row) => row.name + (row.admin ? 'a' : '') + (row.owner ? 'o' : '')).join('\u0000')
}

function callSignature(list) {
  return list.map((row) => row.name + (row.muted ? 'm' : '') + (row.camera ? 'c' : '')).join('\u0000')
}

function setPresence(next) {
  const list = normalizePresence(next)
  if (presenceSignature(list) === presenceSignature(presenceMembers)) return
  presenceMembers = list
  emit('presence', presenceMembers.slice())
}

function setCallMembers(next) {
  const list = normalizeCallMembers(next)
  if (callSignature(list) === callSignature(callMembers) && list.length === callMembers.length) return
  callMembers = list
  emit('call-state', callMembers.slice())
}

function sortAndStore() {
  ordered = Array.from(byRemoteName.values()).sort((a, b) => {
    if (a.time === b.time) return a.remoteName < b.remoteName ? -1 : 1
    return a.time < b.time ? -1 : 1
  })
}

/** Normalise the optional origin record carried by a forwarded message. */
function forwardFromWire(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const from = typeof value.from === 'string' ? value.from : ''
  const room = typeof value.room === 'string' ? value.room : ''
  const time = typeof value.time === 'string' ? value.time : ''
  if (from === '' && room === '') return null
  return { from, room, time }
}

/**
 * Turn one stored/wire message into the object the renderer draws.
 *
 * The shape is built explicitly and is the full set of fields the renderer may
 * see. Deliberately absent: pending/status. The desktop host's optimistic send
 * marked a local echo with `pending: true` and the renderer draws 发送中… for it;
 * the web bridge never does an optimistic send (the message appears when the
 * server broadcasts it), so a web message must never carry that flag — including
 * one restored from a row written by an older client that did. The renderer's
 * render key also ignores the flag (fixed upstream separately).
 */
function internalFromWire(wire, remoteName) {
  const forward = forwardFromWire(wire.forward)
  return {
    v: Number(wire.v) || 1,
    id: typeof wire.id === 'string' ? wire.id : '',
    from: typeof wire.from === 'string' ? wire.from : '',
    time: typeof wire.time === 'string' ? wire.time : new Date().toISOString(),
    text: typeof wire.text === 'string' ? wire.text : '',
    quote: typeof wire.quote === 'string' ? wire.quote : null,
    attach: wire.attach && typeof wire.attach === 'object'
      ? {
          name: typeof wire.attach.name === 'string' ? wire.attach.name : '',
          path: typeof wire.attach.path === 'string' ? wire.attach.path : '',
          size: Number(wire.attach.size) || 0,
          kind: Number(wire.attach.kind) || 1,
          durationMs: Number(wire.attach.dur) || 0,
        }
      : null,
    ...(forward ? { forward } : {}),
    remoteName,
  }
}

/** Note a message's seq so a later socket connect can ask for only what is new. */
function noteSeq(wire) {
  const seq = Number(wire && wire.seq)
  if (Number.isSafeInteger(seq) && seq > historySeq) historySeq = seq
}

/**
 * Store one record without re-sorting the whole list.
 *
 * A page load is the one caller that adds hundreds of rows at once. Running
 * sortAndStore() per row there made a 500-row history sort a growing array 500
 * times (quadratic); these callers store every row and sort once at the end.
 */
function storeMessage(wire, remoteName) {
  const name = remoteName || 'msg_' + wire.id + '.json'
  const message = internalFromWire(wire, name)
  byRemoteName.set(name, message)
  noteSeq(wire)
  return message
}

/** Turn one stored record into something the renderer can draw. */
function ingest(wire, remoteName, options) {
  const silent = Boolean(options && options.silent)
  const message = storeMessage(wire, remoteName)
  sortAndStore()
  if (!silent) {
    emit('message-added', message)
    notifyIncoming(message)
    refreshRoomListSoon()
  }
  return message
}

function setConnection(next) {
  connection = Object.assign({}, connection, next)
  emit('connection', connection)
}

/* ------------------------------------------------------------------ */
/* Transport — REST for history and files, one socket for what is new   */
/* ------------------------------------------------------------------ */

let statusText = '正在同步…'

function authHeaders(extra, tokenOverride) {
  const headers = Object.assign({}, extra || {})
  const value = tokenOverride || sessionToken()
  if (value) headers.Authorization = 'Bearer ' + value
  return headers
}

/**
 * One JSON API request, with an abort-based timeout.
 *
 * A stalled connection used to leave an action (and often the composer's 发送中
 * state) waiting forever: fetch has no default timeout. Every JSON call now
 * fails within JSON_TIMEOUT_MS with a readable Chinese error, so the caller's
 * catch/finally can re-enable its UI.
 *
 * @param {string} path
 * @param {RequestInit} [options]
 * @returns {Promise<any>}
 */
async function apiJson(path, options) {
  const opts = Object.assign({}, options || {})
  /* A forward writes to rooms other than the open one, so it can supply that
     target room's token explicitly instead of this page's current session. */
  const tokenOverride = typeof opts.token === 'string' ? opts.token : ''
  delete opts.token
  opts.headers = authHeaders(opts.headers, tokenOverride)
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : JSON_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  opts.signal = controller.signal
  delete opts.timeoutMs
  let response
  try {
    response = await fetch(path, opts)
  } catch (err) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error('请求超时，请检查网络后重试'), { name: 'TimeoutError', timeout: true })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    const error = new Error((body && body.error) || 'HTTP ' + response.status)
    error.status = response.status
    throw error
  }
  return body || {}
}

/* ------------------------------------------------------------------ */
/* Files — R2 free-tier state for the composer and attachment views     */
/* ------------------------------------------------------------------ */

/*
 * The Worker owns the R2 quota ledger; the page only displays it. The default
 * says "enabled" so a failed status call never blocks file sending on its own —
 * the Worker is the authority and answers 503 with the reason when it is near
 * the limit. The renderer uses these flags to disable the attach/voice buttons
 * and to explain why.
 */

/**
 * Multipart part sizing.
 *
 * R2 requires every part except the last to be at least 5 MiB, and Cloudflare
 * caps one Worker request body (100 MB on Free/Pro, more on higher plans). The
 * old client used the 5 MiB minimum for every file, so a 100 MiB upload was 20
 * requests and 40 serialised ledger round-trips. The default part is now 8 MiB
 * (13 parts for 100 MiB), which cuts that overhead while keeping each part small
 * enough for the Worker to buffer it comfortably. For extremely large files the
 * part grows (up to 64 MiB) so the total never exceeds R2's 10,000 part limit;
 * the Worker streams those rare oversized parts instead of buffering them.
 */
const UPLOAD_CHUNK_MIN_BYTES = 5 * 1024 * 1024
const UPLOAD_CHUNK_TARGET_BYTES = 8 * 1024 * 1024
const UPLOAD_CHUNK_MAX_BYTES = 64 * 1024 * 1024
const UPLOAD_MAX_PARTS = 10000

/**
 * Files above this size use R2 multipart so several parts are in flight at
 * once (and WebKit, whose single-PUT path made big uploads look frozen, always
 * uses multipart). Smaller files keep the one durable deduped PUT: one request
 * is faster than init + one part + complete, and the e2e suites assert exactly
 * one PUT for them.
 */
const MULTIPART_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024

/** A JSON API call that has not answered by then is reported as a timeout. */
const JSON_TIMEOUT_MS = 20000

/** One upload part that has not finished by then is reported as a timeout.
    Sized for an 8 MiB part on a slow link (the old 5 MiB ceiling was 120 s). */
const UPLOAD_TIMEOUT_MS = 180000

/** How often an upload progress callback may fire, at most (Safari layout storms). */
const UPLOAD_PROGRESS_INTERVAL_MS = 250

/** The error shape the upload paths use for "the user cancelled this". */
function abortError(message) {
  const err = new Error(message || '已取消发送')
  err.name = 'AbortError'
  err.canceled = true
  return err
}

/** Detach an abort listener once the request settled. */
function detachAbort(signal, listener) {
  if (!signal || !listener) return
  try {
    signal.removeEventListener('abort', listener)
  } catch {
    /* an already-aborted controller has no listeners left */
  }
}

/**
 * PUT a body over XMLHttpRequest so the caller gets upload progress and speed.
 *
 * `fetch` cannot report the progress of a streaming body, so uploads go through
 * XHR here. `onProgress(loaded, total, speedBytesPerSec)` is called as bytes
 * move; `onProgress` may be omitted for callers that do not need it.
 *
 * `options.signal` cancels the request (rejecting with the AbortError shape), and
 * `options.timeoutMs` bounds it so a stalled connection cannot leave the
 * composer's 发送中 state up forever.
 *
 * @param {string} url
 * @param {Blob|File|string} body
 * @param {Record<string,string>} headers
 * @param {((loaded: number, total: number, speed: number) => void)|null} onProgress
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
 * @returns {Promise<{status: number, body: any}>}
 */
function xhrPut(url, body, headers, onProgress, options) {
  const opts = options || {}
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      detachAbort(opts.signal, onAbort)
      fn(value)
    }
    const onAbort = () => {
      try {
        xhr.abort()
      } catch {
        /* already finished */
      }
      finish(reject, abortError())
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            xhr.abort()
          } catch {
            /* already finished */
          }
          finish(reject, Object.assign(new Error('上传超时，请检查网络后重试'), { name: 'TimeoutError', timeout: true }))
        }, opts.timeoutMs)
      : null
    if (opts.signal) {
      if (opts.signal.aborted) {
        finish(reject, abortError())
        return
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    xhr.open('PUT', url, true)
    for (const key of Object.keys(headers || {})) xhr.setRequestHeader(key, headers[key])
    let lastLoaded = 0
    let lastTime = performance.now()
    xhr.upload.onprogress = (event) => {
      if (!onProgress) return
      if (event.lengthComputable) {
        const now = performance.now()
        const dt = now - lastTime
        const speed = dt > 0 ? ((event.loaded - lastLoaded) / dt) * 1000 : 0
        lastLoaded = event.loaded
        lastTime = now
        onProgress(event.loaded, event.total, speed)
      }
    }
    xhr.onload = () => {
      let parsed = null
      try {
        parsed = JSON.parse(xhr.responseText)
      } catch {
        parsed = null
      }
      finish(resolve, { status: xhr.status, body: parsed })
    }
    xhr.onerror = () => finish(reject, new Error('网络错误，上传失败'))
    xhr.onabort = () => finish(reject, abortError())
    xhr.send(body)
  })
}

/**
 * GET one file's bytes.
 *
 * Deliberately silent: attachments load lazily as their viewer scrolls into
 * view, so reporting progress from here turned merely opening a room into a
 * bottom-right stream of "下载 xxx / 下载完成" popups — one per image. The only
 * user-visible transfer progress belongs to the browser's own downloader, which
 * is what 另存为 uses.
 *
 * Resolves to { status, arrayBuffer }.
 *
 * responseType must be "arraybuffer" before send(): with the default "" the
 * response is a decoded string, and `new Uint8Array(string)` is a zero-length
 * view (a string is not an array-like object to the typed-array constructor), so
 * every fetched attachment used to come out as an empty Blob — the "下载下来是
 * 0 B" bug.
 *
 * @param {string} url
 * @param {Record<string,string>} headers
 * @param {{timeoutMs?: number}} [options]
 */
function xhrGet(url, headers, options) {
  const opts = options || {}
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            xhr.abort()
          } catch {
            /* already finished */
          }
          finish(reject, Object.assign(new Error('下载超时，请检查网络后重试'), { name: 'TimeoutError', timeout: true }))
        }, opts.timeoutMs)
      : null
    xhr.open('GET', url, true)
    xhr.responseType = 'arraybuffer'
    for (const key of Object.keys(headers || {})) xhr.setRequestHeader(key, headers[key])
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        finish(resolve, { status: xhr.status, arrayBuffer: xhr.response })
      } else {
        finish(reject, Object.assign(new Error('HTTP ' + xhr.status), { status: xhr.status }))
      }
    }
    xhr.onerror = () => finish(reject, new Error('网络错误，下载失败'))
    xhr.onabort = () => finish(reject, abortError('下载已取消'))
    xhr.send()
  })
}

/* ------------------------------------------------------------------ */
/* Uploads — one cancellable upload at a time                          */
/* ------------------------------------------------------------------ */

/*
 * The upload the user can cancel, and the room it belongs to.
 *
 * sendFiles uploads one file at a time (the composer's progress toast names the
 * file), so there is never more than one live upload. It is remembered here for
 * two reasons: chat.cancelSendFiles() aborts exactly this one, and a room switch
 * aborts it too — a file upload that finishes after the pane moved to another
 * room must never post its message there.
 *
 * Shape: { controller, roomEpoch, uploadId, path, kind, token, deduped, mode }.
 */
let currentUpload = null

/** Start tracking one file upload; returns the record its flow reads. */
function beginUpload(details) {
  const record = {
    controller: new AbortController(),
    roomEpoch,
    uploadId: '',
    path: '',
    kind: 1,
    token: sessionToken(),
    deduped: false,
    mode: 'single',
    ...(details || {}),
  }
  currentUpload = record
  return record
}

/** Stop tracking a finished upload (only if it is still the current one). */
function endUpload(record) {
  if (currentUpload === record) currentUpload = null
}

/** Is this upload no longer allowed to continue? */
function uploadIsStale(record) {
  /* A forwarded attachment belongs to a target room session, not to the open
     room: a room switch while it uploads must not discard it. Its own abort
     controller is the only cancellation that applies. */
  if (record && record.pinned === true) return record.controller.signal.aborted
  return Boolean(record && (record.controller.signal.aborted || record.roomEpoch !== roomEpoch))
}

/**
 * Abort the live upload, if any.
 *
 * The abort rejects whatever request is in flight; its own flow does the cleanup
 * (multipart abort request, deleting a PUT that succeeded before the cancel was
 * seen). Called by chat.cancelSendFiles(), a room switch and beforeunload.
 *
 * @returns {object|null} the aborted record
 */
function abortCurrentUpload() {
  const record = currentUpload
  if (!record) return null
  currentUpload = null
  try {
    record.controller.abort()
  } catch {
    /* already aborted */
  }
  return record
}

/**
 * Best-effort remove an object uploaded for a message that will never be posted.
 *
 * Only ever called for an object this page's PUT stored itself (never for a
 * deduplicated answer, whose bytes belong to another message). `token` is the
 * room token captured when the upload started: after a room switch the current
 * session is a different room, but the old one is normally still live for this
 * one delete. The request is keepalive so a page unload does not lose it.
 *
 * @param {string} path object key
 * @param {string} token room token the upload started with
 * @param {{keepalive?: boolean}} [options]
 */
function discardUploadedAttachment(path, token, options) {
  if (typeof path !== 'string' || path === '') return
  try {
    void fetch('/api/files/' + encodeURIComponent(path), {
      method: 'DELETE',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      keepalive: Boolean(options && options.keepalive),
    }).catch(() => {})
  } catch {
    /* best effort: the ledger overcounts rather than leaking forever */
  }
}

/**
 * Coalesce upload progress to a human-visible rate.
 *
 * Safari re-layouts its progress UI per callback; an upload calling back every
 * few hundred bytes made a large file look hung. The wrapper passes the latest
 * values at most every UPLOAD_PROGRESS_INTERVAL_MS, always passes the last one
 * (loaded === total), and `flush()` guarantees a final 100% report even when the
 * upload finished between ticks.
 *
 * @param {(loaded: number, total: number, speed: number) => void} onProgress
 * @returns {{report: Function, flush: Function}}
 */
function throttledProgress(onProgress) {
  if (typeof onProgress !== 'function') {
    return { report: () => {}, flush: () => {} }
  }
  let lastAt = 0
  let pending = null
  const emit = (values) => {
    lastAt = performance.now()
    pending = null
    try {
      onProgress(values[0], values[1], values[2])
    } catch {
      /* the caller's UI must not break the upload */
    }
  }
  return {
    report(loaded, total, speed) {
      pending = [loaded, total, speed]
      const now = performance.now()
      const done = Number.isFinite(total) && total > 0 && loaded >= total
      if (done || now - lastAt >= UPLOAD_PROGRESS_INTERVAL_MS) emit(pending)
    },
    flush() {
      if (pending) emit(pending)
    },
  }
}

/** The size of one part: 8 MiB, scaled up only for files over 80 GB. */
function uploadPartBytesFor(total) {
  let size = UPLOAD_CHUNK_TARGET_BYTES
  if (total > UPLOAD_MAX_PARTS * size) {
    size = Math.ceil(total / UPLOAD_MAX_PARTS)
    size = Math.ceil(size / (1024 * 1024)) * 1024 * 1024
  }
  return Math.min(UPLOAD_CHUNK_MAX_BYTES, Math.max(UPLOAD_CHUNK_MIN_BYTES, size))
}

/** The multipart parts of one upload. */
function uploadPartsOf(total) {
  const chunkBytes = uploadPartBytesFor(total)
  const parts = []
  for (let offset = 0; offset < total; offset += chunkBytes) {
    parts.push({ start: offset, end: Math.min(offset + chunkBytes, total) })
  }
  return parts
}

/**
 * How many multipart parts may be in flight at once.
 *
 * Four parallel streams keep a high-latency link busy without opening enough
 * HTTP/2 streams (or browser XHRs) to risk edge throttling; iOS stays at two.
 */
function uploadPartConcurrency() {
  return isIosWebKit() ? 2 : 4
}

/**
 * Should this file use R2 multipart?
 *
 * Large files, and Safari/WebKit (which has no File System Access API and whose
 * single-PUT path made big uploads look frozen), go multipart. Everything else
 * keeps the one durable deduped PUT.
 *
 * @param {Blob|File} file
 * @returns {boolean}
 */
function prefersMultipartUpload(file) {
  const size = Number(file && file.size) || 0
  if (size > MULTIPART_UPLOAD_THRESHOLD_BYTES) return true
  if (size <= 0) return false
  if (typeof window.showSaveFilePicker === 'function' || typeof window.showDirectoryPicker === 'function') {
    return false
  }
  const ua = String(navigator.userAgent || '')
  const webkit = isIosWebKit() || (/AppleWebKit\//.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR/.test(ua))
  return webkit
}

function defaultFilesState() {
  return {
    available: false,
    month: '',
    uploadEnabled: true,
    downloadEnabled: true,
    reason: '',
    reasons: [],
    percent: 0,
    storage: { used: 0, limit: 0, cap: 0, percent: 0 },
    files: { live: 0, pending: 0, orphan: 0 },
    classA: { used: 0, limit: 0, cap: 0, percent: 0 },
    classB: { used: 0, limit: 0, cap: 0, percent: 0 },
  }
}

let filesState = defaultFilesState()
let filesFetching = null
let filesFetchedAt = 0
let filesSignature = ''

function mapQuota(part) {
  const value = part && typeof part === 'object' ? part : {}
  return {
    used: Number(value.used) || 0,
    limit: Number(value.limit) || 0,
    cap: Number(value.cap) || 0,
    percent: Number(value.percent) || 0,
  }
}

/** Worker /api/files-status answer -> the shape the renderer reads. */
function filesStateFromStats(stats) {
  if (!stats || typeof stats !== 'object' || stats.ok !== true) return null
  const reasons = Array.isArray(stats.reasons)
    ? stats.reasons.filter((reason) => typeof reason === 'string' && reason !== '')
    : []
  return {
    available: true,
    month: typeof stats.month === 'string' ? stats.month : '',
    uploadEnabled: stats.uploadsEnabled !== false,
    downloadEnabled: stats.downloadsEnabled !== false,
    reason: reasons[0] || '',
    reasons,
    percent: Number(stats.percent) || 0,
    storage: {
      used: Number(stats.storageBytes) || 0,
      limit: Number(stats.storageLimit) || 0,
      cap: Number(stats.storageCap) || Number(stats.storageRoll) || 0,
      percent: Number(stats.storagePercent) || 0,
    },
    files: {
      live: Number(stats.files && stats.files.live) || 0,
      pending: Number(stats.files && stats.files.pending) || 0,
      orphan: Number(stats.files && stats.files.orphan) || 0,
      expired: Number(stats.files && stats.files.expired) || 0,
    },
    classA: mapQuota(stats.classA),
    classB: mapQuota(stats.classB),
  }
}

function filesSignatureOf(files) {
  return JSON.stringify([
    files.available,
    files.uploadEnabled,
    files.downloadEnabled,
    files.reason,
    files.percent,
    files.storage.used,
    files.files.live,
    files.classA.used,
    files.classB.used,
  ])
}

/**
 * Refresh the cached R2 state. Never throws and never blocks a chat action: the
 * composer only uses the cached answer, and every file request re-checks the
 * ledger on the Worker side anyway.
 *
 * @param {boolean} force skip the 2 s dedupe
 * @returns {Promise<object>} the latest state
 */
async function refreshFilesState(force) {
  /* The friend chat has no attachments; leave the room budget untouched while
     it is open and let the next room switch restore it. */
  if (botMode) return filesState
  if (!session) return filesState
  if (!force && Date.now() - filesFetchedAt < 2000) return filesState
  if (filesFetching) return filesFetching
  filesFetching = (async () => {
    try {
      const body = await apiJson('/api/files-status')
      const next = filesStateFromStats(body)
      filesFetchedAt = Date.now()
      if (!next) return filesState
      const signature = filesSignatureOf(next)
      const changed = filesSignature !== signature
      filesState = next
      filesSignature = signature
      if (changed) emit('files-state', filesState)
      return filesState
    } catch {
      filesFetchedAt = Date.now()
      return filesState
    } finally {
      filesFetching = null
    }
  })()
  return filesFetching
}

/** The server's Chinese error text, with the status only as a fallback. */
async function responseErrorText(response, fallback) {
  try {
    const body = await response.clone().json()
    if (body && typeof body.error === 'string' && body.error !== '') return body.error
  } catch {
    /* not a JSON answer */
  }
  return fallback + ' (HTTP ' + response.status + ')'
}

let socket = null
let reconnectTimer = null
let reconnectDelay = 1000

function socketUrl() {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  let url = scheme + '//' + location.host + '/ws?token=' + encodeURIComponent(sessionToken())
  /* The hello seeds only rows newer than this, instead of re-sending the page
     /api/state just returned. On a first connect historySeq is 0 and the
     default newest page still comes down, so a socket that arrives before any
     history is complete on its own. */
  if (historySeq > 0) url += '&after=' + encodeURIComponent(String(historySeq))
  return url
}

function scheduleReconnect() {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, reconnectDelay)
  reconnectDelay = Math.min(reconnectDelay * 2, 30000)
}

function connect() {
  /* No room, no socket: a room token is the whole credential, so an account
     that has not opened one has nothing to connect with. Without this guard an
     "online" event for such a page would open a socket with token= and retry
     the rejected upgrade forever. */
  if (!sessionToken()) return
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return
  setConnection({ ok: false, message: '正在连接…', connected: false })
  let ws
  try {
    ws = new WebSocket(socketUrl())
  } catch (err) {
    setConnection({ ok: false, message: '连接失败：' + err.message, connected: false })
    scheduleReconnect()
    return
  }
  socket = ws
  ws.addEventListener('open', () => {
    /* A socket closed on purpose during a room switch can still deliver its
       events after the new one is installed; only the current socket may
       speak for the connection. */
    if (socket !== ws) return
    reconnectDelay = 1000
    setConnection({ ok: true, message: '已连接', connected: true })
    /* connect() announces 正在连接… to the renderer, and for a room with no
       messages that announcement is the empty-state copy (setEmptyText only
       writes while the list is empty). The connected event never rewrites it, so
       an empty room would keep saying 正在连接… until the next message. One
       re-render with the real (empty) history restores the right copy. */
    if (ordered.length === 0) emit('messages-loaded', [])
  })
  ws.addEventListener('message', (event) => {
    if (socket !== ws) return
    let frame = null
    try {
      frame = JSON.parse(event.data)
    } catch {
      return
    }
    void handleFrame(frame)
  })
  ws.addEventListener('close', (event) => {
    if (socket !== ws) return
    socket = null
    /* The socket carried the room's live state too: once it is gone nobody is
       known to be online and no call membership can be trusted, so clear both
       (the call UI hangs up on an empty call-state) until a hello says
       otherwise. */
    setPresence([])
    setCallMembers([])
    /* The two application close codes are the room ending under this page: the
       account was removed from it, or the room was dissolved. Neither is a
       network problem to reconnect through — the room token is dead — so the
       workspace is rebuilt and the room list refreshed instead. */
    if (event.code === 4003) {
      void handleRoomGone('你已被移出该房间')
      return
    }
    if (event.code === 4004) {
      void handleRoomGone('房间已被解散')
      return
    }
    setConnection({ ok: false, message: '连接已断开，正在重连…', connected: false })
    scheduleReconnect()
  })
  ws.addEventListener('error', () => {
    /* close always follows; the reconnect is scheduled there. */
  })
}

/**
 * Hang up on purpose, without the reconnect the close handler would schedule.
 *
 * Setting socket to null before close() is what marks the close as deliberate:
 * the handler's `socket !== ws` guard sees a stale socket and stays quiet.
 */
function closeSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  if (!socket) return
  const ws = socket
  socket = null
  try {
    ws.close()
  } catch {
    /* already gone */
  }
}

/**
 * Send one JSON frame over the room socket.
 *
 * The voice call and its signalling live on the same socket as chat, so a
 * refused action has to come back in the bridge's usual { ok, error } shape
 * instead of throwing into the caller's click handler.
 *
 * @param {object} frame
 * @returns {{ok: boolean, error?: string}}
 */
function sendSocketFrame(frame) {
  if (botMode) return { ok: false, error: BOT_ONLY_TEXT }
  if (!sessionToken()) return { ok: false, error: '还没有进入房间' }
  if (!socket || socket.readyState !== WebSocket.OPEN) return { ok: false, error: '还没有连接到房间' }
  try {
    socket.send(JSON.stringify(frame))
  } catch (err) {
    return { ok: false, error: '发送失败：' + (err && err.message ? err.message : String(err)) }
  }
  return { ok: true }
}

async function handleFrame(frame) {
  if (!frame || typeof frame !== 'object') return
  if (frame.type === 'hello') {
    /* Whether this connect asked for only the rows it was missing. If it did
       and the room could not fit the whole gap in one seed, the full page is
       fetched below instead of leaving a silent hole in the history. */
    const hadCursor = historySeq > 0
    const added = []
    for (const item of frame.messages || []) {
      const name = item.remoteName || ('msg_' + item.id + '.json')
      if (byRemoteName.has(name)) continue
      added.push(storeMessage(item, name))
    }
    /* Stored in one pass and sorted once; the seed can carry a whole page and
       sorting the growing store per row would make it quadratic. */
    if (added.length > 0) sortAndStore()
    /*
     * One add per newly seen message, never a reset.
     *
     * To the renderer "messages-reset" means *clear the list* — it ignores the
     * payload — so seeding the window that way emptied it about a tenth of a
     * second after boot. message-added is upsert-by-remoteName, so re-sending
     * one it already holds is a no-op rather than a duplicate.
     */
    for (const message of added) emit('message-added', message)
    /* The hello also carries the room's live state: who is online and who is
       already in the voice call. */
    setPresence(frame.presence)
    setCallMembers(frame.call)
    /* A hello is also a gating answer: the room object filters its seed to what
       this member may see and counts the hidden rows. The open response normally
       told us already; a reconnect hello re-confirms it (and a room that grew
       new hidden history for a fresh member cannot drift). */
    setHistoryGating(frame.historyGated === true, frame.hiddenCount)
    if (hadCursor && frame.hasMore === true) {
      /* The page was away long enough that more than one seed page arrived;
         re-read the history so the middle of the gap is not lost. */
      void loadHistory().catch(() => {})
    }
    return
  }
  if (frame.type === 'presence') {
    setPresence(frame.members)
    return
  }
  if (frame.type === 'call-state') {
    setCallMembers(frame.members)
    return
  }
  if (frame.type === 'call-signal') {
    if (typeof frame.from !== 'string' || frame.from === '') return
    emit('call-signal', { from: frame.from, data: frame.data && typeof frame.data === 'object' ? frame.data : {} })
    return
  }
  if (frame.type === 'message-added') {
    const name = frame.remoteName || ('msg_' + frame.message.id + '.json')
    await ingest(frame.message, name)
    return
  }
  if (frame.type === 'message-removed') {
    removeLocal(frame.remoteName)
    return
  }
  if (frame.type === 'messages-reset') {
    /* The room was emptied (an admin clearing it). The renderer treats this event
       as "clear the list", which is exactly what happened. */
    byRemoteName.clear()
    ordered = []
    historySeq = 0
    emit('messages-reset', [])
    return
  }
  if (frame.type === 'announcement-changed') {
    if (!activeRoom) return
    roomAnnouncements.set(activeRoom, {
      text: typeof frame.announcement === 'string' ? frame.announcement : '',
      updatedAt: typeof frame.announcementUpdatedAt === 'string' ? frame.announcementUpdatedAt : null,
      updatedBy: typeof frame.announcementUpdatedBy === 'string' ? frame.announcementUpdatedBy : null,
    })
    renderAnnouncement()
    return
  }
  if (frame.type === 'error') {
    emit('error', frame.message || '服务器返回了一个错误')
  }
}

function removeLocal(remoteName) {
  if (!remoteName) return
  const existed = byRemoteName.delete(remoteName)
  if (!existed) return
  sortAndStore()
  emit('message-removed', remoteName)
}

/**
 * A deterministic signature of one message for the room-page cache.
 *
 * Used both on wire pages (open/state answers) and on the in-memory store, so it
 * must read fields both shapes have: internalFromWire copies everything the
 * renderer draws and drops server-only extras.
 */
function messageSignature(message) {
  const attach = message && message.attach ? message.attach : null
  /* A wire page (open/state answers) carries a message's id but not its remote
     file name; the store adds the file name while ingesting. Use the same
     derivation for both shapes or every cached page would look different. */
  const remoteName = message
    ? typeof message.remoteName === 'string' && message.remoteName !== ''
      ? message.remoteName
      : typeof message.id === 'string' && message.id !== ''
        ? 'msg_' + message.id + '.json'
        : ''
    : ''
  const signature = [
    remoteName,
    message && typeof message.from === 'string' ? message.from : '',
    message && typeof message.time === 'string' ? message.time : '',
    message && typeof message.text === 'string' ? message.text : '',
    message && typeof message.quote === 'string' ? message.quote : '',
    attach
      ? [
          typeof attach.name === 'string' ? attach.name : '',
          typeof attach.path === 'string' ? attach.path : '',
          Number(attach.size) || 0,
          Number(attach.kind) || 1,
          /* A wire attachment names the voice duration `dur`; the in-memory
             shape the shim draws uses durationMs. Both signatures must agree. */
          Number(attach.durationMs) || Number(attach.dur) || 0,
        ]
      : null,
  ]
  const forward = message ? forwardFromWire(message.forward) : null
  if (forward) signature.push([forward.from, forward.room, forward.time])
  return signature
}

/** A signature of one page (messages + hasMore + gating) for the switch-back skip. */
function pageSignatureOf(page) {
  const messages = Array.isArray(page && page.messages) ? page.messages : []
  return JSON.stringify([
    Boolean(page && page.hasMore === true),
    Boolean(page && page.historyGated === true),
    Number(page && page.hiddenCount) || 0,
    messages.map(messageSignature),
  ])
}

/** The signature of what the store is currently drawing. */
function storeSignature() {
  return pageSignatureOf({
    messages: ordered,
    hasMore,
    historyGated,
    hiddenCount: historyHidden,
  })
}

/** Keep one room's drawn page for an instant paint when the user comes back. */
function cacheRoomPage(roomId, signature) {
  if (!roomId || botMode) return
  roomPageCache.delete(roomId)
  roomPageCache.set(roomId, {
    messages: ordered.slice(),
    hasMore,
    serverTime: lastSync,
    historySeq,
    gated: historyGated,
    hidden: historyHidden,
    signature: typeof signature === 'string' ? signature : storeSignature(),
  })
  while (roomPageCache.size > ROOM_PAGE_CACHE_LIMIT) {
    const oldest = roomPageCache.keys().next().value
    if (oldest === undefined || oldest === activeRoom) break
    roomPageCache.delete(oldest)
  }
}

/** Snapshot the open room's page before the pane is handed to another room. */
function rememberActiveRoom() {
  if (!activeRoom || botMode) return
  if (!session) return
  cacheRoomPage(activeRoom, storeSignature())
}

/**
 * Replace the store with one history page and tell the renderer once.
 *
 * The page may come from GET /api/state or straight from the open that issued
 * the room session (both answer the same { messages, hasMore, serverTime }
 * shape), so the store swap and its single messages-loaded event live here.
 *
 * Rows that arrived over a live socket while a fetch was in flight are kept:
 * the room object read its page before it broadcast them, so they can be newer
 * than the page and must not be dropped by the replacement.
 */
function applyHistoryPage(payload) {
  const signature = pageSignatureOf(payload)
  const inFlight = new Map(byRemoteName)
  byRemoteName.clear()
  /* ordered is derived state, and the only thing that rebuilds it is
     sortAndStore(). An empty page runs it too, so without this reset a room
     with no history would load and then be handed the *previous* room's list
     by the messages-loaded below. */
  ordered = []
  historySeq = 0
  /* Stored in one pass and sorted once: this is the 500-row path where sorting
     the growing store per row was quadratic. */
  for (const item of payload.messages || []) {
    storeMessage(item, item.remoteName || ('msg_' + item.id + '.json'))
  }
  for (const [name, message] of inFlight) {
    if (!byRemoteName.has(name)) byRemoteName.set(name, message)
  }
  sortAndStore()
  hasMore = Boolean(payload.hasMore)
  lastSync = payload.serverTime || new Date().toISOString()
  /* The Worker's gating answer rides on whatever page came in: /api/state
     carries historyGated/hiddenCount, an open/add answer carries the same
     information as messagesHistoryGated/messagesHidden (normalised by
     pageInOpenResponse). The hint is drawn from this, never from a second call. */
  setHistoryGating(payload.historyGated === true, payload.hiddenCount)
  /* One event for the whole page: the renderer swaps its list in a single
     render. Replaying message-added per row would re-run Markdown, KaTeX and
     highlighting for every message of a 500-row page, which is exactly what a
     room switch must not do. */
  emit('messages-loaded', ordered.slice())
  emit('synced', lastSync)
  statusText = '已同步 ' + ordered.length + ' 条'
  emit('status', statusText)
  cacheRoomPage(activeRoom, signature)
}

/**
 * The page an open/add response carried, or null when the client must fetch it.
 *
 * The gating answer rides under different names on a page (`historyGated` /
 * `hiddenCount`, as /api/state answers) than on an open/add response
 * (`messagesHistoryGated` / `messagesHidden`, so an old client never mistakes
 * them for message fields). Normalising here is what lets both pages go through
 * applyHistoryPage and its one hint-updating path.
 */
function pageInOpenResponse(opened) {
  if (!opened || !Array.isArray(opened.messages)) return null
  return {
    messages: opened.messages,
    hasMore: opened.messagesHasMore === true,
    serverTime: typeof opened.serverTime === 'string' ? opened.serverTime : null,
    historyGated: opened.messagesHistoryGated === true,
    hiddenCount: Number(opened.messagesHidden) > 0 ? Number(opened.messagesHidden) : 0,
  }
}

async function loadHistory() {
  /* 500 is the server's page cap. The renderer draws 100 at a time and its
     载入更早 pages through what the shim already holds, so the history has to be
     here rather than fetched on demand. */
  const query = new URLSearchParams({ limit: '500' })
  const epoch = roomEpoch
  const payload = await apiJson('/api/state?' + query.toString())
  /* The room changed while this was in flight (the user switched, or the room
     ended); its own load owns the store now and this answer is stale. */
  if (epoch !== roomEpoch) return
  applyHistoryPage(payload)
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */
/* ------------------------------------------------------------------ */

function newMessageId() {
  return Date.now() + '_' + randomHex(4)
}

/**
 * POST one message into the open room and draw it locally.
 *
 * `options.expectedEpoch` is what keeps a send that started in one room from
 * landing in the next: a room switch bumps roomEpoch, and a stale send is
 * refused here even if its upload finished just before the switch.
 *
 * @param {string} text
 * @param {string|null} quote
 * @param {object|null} attach
 * @param {{expectedEpoch?: number}} [options]
 * @returns {Promise<{ok: boolean, message: object}>}
 */
async function postMessage(text, quote, attach, options) {
  const opts = options || {}
  if (Number.isFinite(opts.expectedEpoch) && opts.expectedEpoch !== roomEpoch) throw abortError()
  const id = newMessageId()
  const remoteName = 'msg_' + id + '.json'
  const time = new Date().toISOString()
  const from = settings.nickname || ''
  const wire = { v: 1, id, from, time, text: text || '' }
  if (quote) wire.quote = quote
  if (attach) {
    wire.attach = {
      name: attach.name,
      path: attach.path,
      size: attach.size,
      kind: attach.kind,
      dur: attach.durationMs || 0,
    }
  }
  await apiJson('/api/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: wire, remoteName }),
  })
  /* The room can have gone away while the POST was in flight (a switch, a
     dissolve); the row then belongs to the room that just closed, so drawing it
     in the new one would be wrong. */
  if (Number.isFinite(opts.expectedEpoch) && opts.expectedEpoch !== roomEpoch) throw abortError()
  /* Draw it now rather than waiting for the broadcast to come back. */
  const local = internalFromWire(wire, remoteName)
  local.text = text || ''
  local.quote = quote || null
  local.attach = attach || null
  byRemoteName.set(remoteName, local)
  sortAndStore()
  return { ok: true, message: local }
}

/**
 * Upload one file and return its attachment descriptor.
 *
 * Two names, on purpose: `name` is the Unicode display name the chat shows and
 * the browser saves, `remoteName` is the ASCII object key the Worker stores. The
 * key only carries the extension, so 中文名.png becomes att_<epoch>_<hex>_png and
 * nothing on the wire ever needs a non-key name.
 *
 * @param {File|Blob} file
 * @param {number} kind
 * @param {number} durationMs
 * @param {(loaded: number, total: number, speed: number) => void} onProgress
 * @param {object} [record] the currentUpload record (created by sendFiles)
 * @returns {Promise<object>} { name, path, size, kind, durationMs, deduped }
 */
async function uploadAttachment(file, kind, durationMs, onProgress, record) {
  if (!(file instanceof Blob)) throw new Error('文件数据无效，请重新选择要发送的文件')
  const upload = record || beginUpload({ kind })
  const signal = upload.controller.signal
  const name = safeDisplayName(file.name || 'file')
  const remoteName = 'att_' + Date.now() + '_' + randomHex(3) + '_' + objectKeyExtension(name, file.type)

  /* Near the R2 free tier the Worker refuses the PUT; refuse it here first so a
     paused feature does not even send a request, and so the user gets the same
     Chinese reason the server would have sent. */
  if (!upload.forwarded) {
    if (!filesState.available) await refreshFilesState(true)
    if (filesState.available && filesState.uploadEnabled === false) {
      throw new Error('文件发送已暂停：' + (filesState.reason || 'R2 免费额度接近上限'))
    }
  }
  if (uploadIsStale(upload)) throw abortError()

  /*
   * Big files, and WebKit (no File System Access API; its single-request path is
   * what made big uploads look frozen), go as R2 multipart. Everything else
   * keeps the one durable content-deduped PUT.
   */
  if (Number(file.size) > 0 && prefersMultipartUpload(file)) {
    return await uploadAttachmentChunked(file, kind, durationMs, remoteName, name, onProgress, upload)
  }

  /*
   * Hand the File itself to XHR rather than fetch(): the browser streams it
   * from disk and XHR reports upload progress and speed.
   */
  const token = upload.token || sessionToken()
  /* Remember the key before the PUT starts: a cancel/unload during the request
     needs it to remove an object that may have been stored anyway. */
  upload.path = remoteName
  let response
  try {
    response = await xhrPut(
      '/api/files/' + encodeURIComponent(remoteName),
      file,
      authHeaders({ 'Content-Type': 'application/octet-stream' }, token),
      onProgress,
      { signal, timeoutMs: UPLOAD_TIMEOUT_MS },
    )
  } catch (err) {
    /* A PUT that was cancelled or timed out may still have stored the object
       server-side; the invented key is ours alone, so removing it is safe (a
       deduplicated upload would have answered another object's name). */
    if (err && (err.name === 'AbortError' || err.timeout)) {
      discardUploadedAttachment(remoteName, token)
    }
    throw err
  }
  if (response.status !== 200) {
    /* A 413 can come from the Worker or from Cloudflare itself when the zone's
       plan caps a single request body (HTML, no Worker ever runs). The fallback
       keeps the second case understandable. */
    const fallback = response.status === 413
      ? '文件发送失败：服务器拒绝了本次请求（413）'
      : '文件发送失败'
    const message = response.body && typeof response.body.error === 'string' && response.body.error
      ? response.body.error
      : fallback
    throw new Error(message)
  }
  /*
   * The Worker answers with the object name it actually stored and whether it
   * deduplicated this content. A deduped upload returns the name of the object
   * that already holds the same bytes, so the message has to reference that path
   * rather than the name this page invented locally.
   */
  const body = response.body
  const deduped = Boolean(body && body.deduped === true)
  const path = body && typeof body.name === 'string' && body.name !== '' ? body.name : remoteName
  const size = body && Number.isSafeInteger(body.size) ? body.size : file.size
  if (uploadIsStale(upload)) {
    /* The PUT landed, but the send was cancelled while it flew (or the room
       changed): remove the object we stored so the ledger does not count bytes
       no message references. A deduped answer's bytes belong to another message
       and must never be deleted. */
    if (!deduped) discardUploadedAttachment(path, token)
    throw abortError()
  }
  return {
    name,
    path,
    size,
    kind: resolveKind(kind, name, file.type),
    durationMs: Number(durationMs) || 0,
    deduped,
  }
}

/**
 * Upload one file as R2 multipart, parts in flight concurrently.
 *
 * Flow: init (the Worker opens the multipart upload; `partCount` is what lets a
 * short final part pass), then N 8 MiB part PUTs concurrently (4 at a time, 2 on
 * iOS; the Worker buffers these normal parts and its ledger serialises only the
 * small reserve/commit bookkeeping), then one complete. On cancellation or
 * failure the upload is aborted so no partial multipart state or reserved bytes
 * are left behind, and an object that was completed by a send that then turned
 * stale is deleted.
 *
 * @param {File|Blob} file
 * @param {number} kind
 * @param {number} durationMs
 * @param {string} remoteName ASCII object key
 * @param {string} name Unicode display name
 * @param {(loaded: number, total: number, speed: number) => void} onProgress
 * @param {object} upload the currentUpload record
 * @returns {Promise<object>}
 */
async function uploadAttachmentChunked(file, kind, durationMs, remoteName, name, onProgress, upload) {
  const record = upload || beginUpload({ kind })
  const signal = record.controller.signal
  const token = record.token || sessionToken()
  const total = Number.isFinite(file.size) ? file.size : 0
  const parts = uploadPartsOf(total)
  if (parts.length === 0) throw new Error('文件数据无效，请重新选择要发送的文件')
  let uploadId = ''
  try {
    const init = await apiJson('/api/files/upload/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: remoteName, size: total, partCount: parts.length }),
      token,
    })
    uploadId = init && typeof init.uploadId === 'string' ? init.uploadId : ''
    if (!uploadId) throw new Error('服务器开小差了，请重试')
    record.uploadId = uploadId
    record.mode = 'multipart'
    record.path = remoteName

    const completed = []
    let nextPart = 0
    /*
     * Progress across concurrent parts. Each XHR reports only its own bytes, so
     * forwarding that directly made the percentage jump backwards whenever a
     * worker started the next part. Sum each part's latest loaded bytes and
     * speed into one monotonic total instead.
     */
    const loadedByPart = new Array(parts.length).fill(0)
    const speedByPart = new Array(parts.length).fill(0)
    let loadedTotal = 0
    let speedTotal = 0
    const reportProgress = (index, loaded, speed) => {
      const part = parts[index]
      const partBytes = part.end - part.start
      const nextLoaded = Math.max(0, Math.min(partBytes, Number(loaded) || 0))
      loadedTotal += nextLoaded - loadedByPart[index]
      loadedByPart[index] = nextLoaded
      const nextSpeed = Number.isFinite(speed) && speed > 0 ? speed : 0
      speedTotal += nextSpeed - speedByPart[index]
      speedByPart[index] = nextSpeed
      if (onProgress) onProgress(loadedTotal, total, Math.max(0, speedTotal))
    }
    const partWorker = async () => {
      for (;;) {
        if (uploadIsStale(record)) throw abortError()
        const index = nextPart
        nextPart += 1
        if (index >= parts.length) return
        const part = parts[index]
        const partNumber = index + 1
        const chunk = file.slice(part.start, part.end)
        const partResponse = await xhrPut(
          '/api/files/upload/part?uploadId=' + encodeURIComponent(uploadId) + '&partNumber=' + partNumber,
          chunk,
          authHeaders({ 'Content-Type': 'application/octet-stream' }, token),
          (loaded, partTotal, speed) => {
            reportProgress(index, loaded, speed)
          },
          { signal, timeoutMs: UPLOAD_TIMEOUT_MS },
        )
        if (partResponse.status !== 200) {
          throw new Error((partResponse.body && partResponse.body.error) || '文件发送失败')
        }
        /* XHR normally reports the final byte before onload, but a tiny part
           may finish without a progress event: account for its full size once. */
        reportProgress(index, part.end - part.start, 0)
        completed.push({
          partNumber,
          etag: partResponse.body && typeof partResponse.body.etag === 'string' ? partResponse.body.etag : '',
        })
      }
    }
    const workers = []
    for (let i = 0; i < Math.min(uploadPartConcurrency(), parts.length); i += 1) workers.push(partWorker())
    await Promise.all(workers)
    if (uploadIsStale(record)) throw abortError()
    if (onProgress) onProgress(total, total, 0)

    const done = await apiJson('/api/files/upload/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadId,
        name: remoteName,
        parts: completed.slice().sort((left, right) => left.partNumber - right.partNumber),
      }),
      token,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    })
    if (uploadIsStale(record)) {
      /* The object exists now but the send is cancelled/meant for another room:
         remove it rather than leaking the bytes and their ledger row. */
      discardUploadedAttachment(remoteName, token)
      throw abortError()
    }
    return {
      name,
      path: done && typeof done.name === 'string' && done.name !== '' ? done.name : remoteName,
      size: done && Number.isSafeInteger(done.size) ? done.size : total,
      kind: resolveKind(kind, name, file.type),
      durationMs: Number(durationMs) || 0,
      deduped: false,
    }
  } catch (err) {
    /* Best-effort cleanup; the server also frees the ledger reservation. */
    if (uploadId) {
      try {
        await apiJson('/api/files/upload/abort', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId, name: remoteName }),
          token,
          timeoutMs: JSON_TIMEOUT_MS,
        })
      } catch {
        /* The abort is best effort; the original error is what matters. */
      }
    }
    throw err
  } finally {
    record.uploadId = ''
  }
}

/**
 * Upload a list of files, one at a time, posting one message per file.
 *
 * Every file gets its own cancellable upload record. Progress callbacks are
 * throttled for the caller. A cancelled batch stops immediately and any object
 * that was already stored for an unposted message is removed.
 *
 * @param {Array<File|Blob>} files
 * @param {number} kind
 * @param {number} durationMs
 * @param {(loaded: number, total: number, speed: number) => void} onProgress
 * @returns {Promise<{results: object[]}>}
 */
async function sendFiles(files, kind, durationMs, onProgress) {
  const list = Array.from(files || [])
  const results = []
  for (const file of list) {
    const progress = throttledProgress(onProgress)
    const record = beginUpload({ kind: Number(kind) || 1 })
    try {
      const attach = await uploadAttachment(file, kind, durationMs, progress.report, record)
      if (uploadIsStale(record)) {
        if (attach && attach.path && attach.deduped !== true) discardUploadedAttachment(attach.path, record.token)
        throw abortError()
      }
      const sent = await postMessage('', null, attach, { expectedEpoch: record.roomEpoch })
      results.push({ ok: true, remoteName: sent.message.remoteName, deduped: attach.deduped === true })
    } catch (err) {
      if (err && err.name === 'AbortError') {
        results.push({ ok: false, canceled: true, error: '已取消发送' })
        progress.flush()
        endUpload(record)
        /* A cancel is for the batch: the remaining files must not upload. */
        break
      }
      results.push({ ok: false, error: err && err.message ? err.message : String(err) })
    } finally {
      progress.flush()
      endUpload(record)
    }
    /* Uploads move the ledger (Class A + bytes), so the composer's state must
       follow immediately — including a refusal that just paused the feature. */
    await refreshFilesState(true)
  }
  return { results }
}

/* ------------------------------------------------------------------ */
/* Message forwarding                                                  */
/* ------------------------------------------------------------------ */

/** The stored message a forward should copy, or null when it has vanished. */
function forwardSourceMessage(remoteName) {
  if (typeof remoteName !== 'string' || remoteName === '') return null
  if (botMode) return botHistory.find((message) => message && message.remoteName === remoteName) || null
  return byRemoteName.get(remoteName) || null
}

/** Name shown as the source of a forwarded message. */
function forwardSourceRoom() {
  if (botMode) return BOT_TITLE
  return activeRoomTitle || roomTitle(activeRoom) || '当前房间'
}

/**
 * The rooms the account can forward into, plus the source room's display name.
 * The renderer builds its picker from this list; the bridge never accepts an
 * arbitrary room id without checking it against the account's own rooms.
 */
async function forwardTargets() {
  if (!account) return { ok: false, error: '还没有登录', rooms: [] }
  return {
    ok: true,
    current: botMode ? '' : activeRoom,
    sourceRoom: forwardSourceRoom(),
    rooms: rooms
      .filter((room) => room && typeof room.room === 'string' && room.room !== '')
      .map((room) => ({
        room: room.room,
        title: chatTitleOf(room),
        current: !botMode && room.room === activeRoom,
      })),
  }
}

/**
 * Forward one message from the open room (or 小T) into one or more rooms.
 *
 * The new message is authored by the forwarding account, carries a `forward`
 * origin card, and keeps the source text and quote. Attachments are copied to
 * each target (a fresh R2 object and ledger row per room) so the original can
 * expire or be deleted without breaking the copy. Each target gets its own
 * short-lived room session via `/api/rooms/open { sessionOnly: true }`; the
 * page's open room and socket never switch.
 *
 * @param {string} remoteName
 * @param {string[]} roomIds
 * @param {(progress: {index:number,total:number,room:string,title:string,phase:string}) => void} [onProgress]
 * @returns {Promise<{ok:boolean, sent?:number, failed?:object[], results:object[], error?:string}>}
 */
async function forwardMessage(remoteName, roomIds, onProgress) {
  if (!account) return { ok: false, error: '还没有登录', results: [] }
  const source = forwardSourceMessage(remoteName)
  if (!source) return { ok: false, error: '这条消息已不存在，无法转发', results: [] }
  if (!source.attach && !String(source.text || '').trim() && !source.quote) {
    return { ok: false, error: '这条消息没有可转发的内容', results: [] }
  }

  const wanted = new Set(
    (Array.isArray(roomIds) ? roomIds : []).filter((id) => typeof id === 'string' && id !== ''),
  )
  const targets = rooms.filter((room) => room && wanted.has(room.room))
  if (targets.length === 0) return { ok: false, error: '请选择要转发到的房间', results: [] }

  const sourceRoom = forwardSourceRoom()
  let sourceFile = null
  let sourceKind = 1
  let sourceDuration = 0
  if (source.attach) {
    const key = source.attach.path || attachmentPath(remoteName)
    if (!key) return { ok: false, error: '原消息的附件不可用，无法转发', results: [] }
    try {
      sourceKind = Number(source.attach.kind) || 1
      sourceDuration = Number(source.attach.durationMs) || 0
      const name = safeDisplayName(source.attach.name || attachmentName(remoteName) || 'file')
      const type =
        sourceKind === 5
          ? 'audio/webm'
          : CONTENT_TYPES[extensionOf(name)] || 'application/octet-stream'
      const bytes = await fetchAttachmentBytes(key)
      sourceFile = new File([bytes], name, { type })
    } catch (err) {
      return {
        ok: false,
        error: '原消息的附件不可用，无法转发：' + (err && err.message ? err.message : String(err)),
        results: [],
      }
    }
  }

  const results = []
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]
    const title = chatTitleOf(target)
    const notify = (phase) => {
      if (typeof onProgress !== 'function') return
      try {
        onProgress({ index: index + 1, total: targets.length, room: target.room, title, phase })
      } catch {
        /* a renderer progress label must never break the send */
      }
    }
    let token = ''
    let attach = null
    try {
      notify('opening')
      const opened = await accountPost('/api/rooms/open', { room: target.room, sessionOnly: true })
      token = typeof opened.token === 'string' ? opened.token : ''
      if (!token) throw new Error('服务器没有返回房间会话')

      if (sourceFile) {
        notify('uploading')
        const record = {
          controller: new AbortController(),
          roomEpoch,
          token,
          kind: sourceKind,
          path: '',
          deduped: false,
          mode: 'single',
          uploadId: '',
          forwarded: true,
          pinned: true,
        }
        attach = await uploadAttachment(sourceFile, sourceKind, sourceDuration, null, record)
      }

      notify('posting')
      const id = newMessageId()
      const messageRemoteName = 'msg_' + id + '.json'
      const wire = {
        v: 1,
        id,
        from: account.name || settings.nickname || '',
        time: new Date().toISOString(),
        text: source.text || '',
        forward: {
          from: source.from || '',
          room: sourceRoom,
          time: source.time || '',
        },
      }
      if (source.quote) wire.quote = source.quote
      if (attach) {
        wire.attach = {
          name: attach.name,
          path: attach.path,
          size: attach.size,
          kind: attach.kind,
          dur: attach.durationMs || 0,
        }
      }
      await apiJson('/api/messages', {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: wire, remoteName: messageRemoteName }),
      })
      if (!botMode && target.room === activeRoom) {
        const local = internalFromWire(wire, messageRemoteName)
        byRemoteName.set(messageRemoteName, local)
        sortAndStore()
        emit('message-added', local)
        refreshRoomListSoon()
      }
      results.push({ room: target.room, title, ok: true })
    } catch (err) {
      if (attach && attach.path && attach.deduped !== true && token) {
        discardUploadedAttachment(attach.path, token)
      }
      results.push({
        room: target.room,
        title,
        ok: false,
        error: err && err.message ? err.message : String(err),
      })
    }
  }

  const sent = results.filter((result) => result.ok).length
  if (sent > 0) {
    /* The target rooms got new activity and the R2 ledger may have moved. */
    void refreshRooms().catch(() => {})
    if (!botMode) void refreshFilesState(true)
  }
  if (sent === 0) {
    return { ok: false, error: results[0]?.error || '转发失败', results }
  }
  return {
    ok: true,
    sent,
    failed: results.filter((result) => !result.ok),
    results,
  }
}

/** One stored attachment, exactly as it was uploaded. */
async function fetchAttachmentBytes(remoteName) {
  const response = await xhrGet('/api/files/' + encodeURIComponent(remoteName), authHeaders())
  if (response.status !== 200) {
    /* A refused download means the read-operation budget is nearly gone; let
       the composer/attachment views show that state without a manual refresh. */
    if (response.status === 503) void refreshFilesState(true)
    throw new Error('附件不可用（HTTP ' + response.status + '）')
  }
  return new Uint8Array(response.arrayBuffer)
}

/**
 * The display name of one attachment.
 *
 * New messages carry the Unicode display name explicitly (attach.name may be
 * Chinese, contain spaces or parentheses); a message from before display names
 * existed only has the object-key tail, which was its sanitised name at upload
 * time, so the tail stays the fallback. The path is resolved through
 * attachmentPath so a deduped message (whose path is the object holding the
 * bytes, uploaded under another name) still names itself correctly.
 *
 * @param {string} remoteName message remote name, or an attachment key
 * @returns {string}
 */
function attachmentName(remoteName) {
  const item = byRemoteName.get(remoteName)
  if (item && item.attach && typeof item.attach.name === 'string' && item.attach.name !== '') {
    return item.attach.name
  }
  const path = attachmentPath(remoteName)
  const key = typeof path === 'string' && path !== '' ? path : String(remoteName || '')
  const tail = /^att_[0-9]+_[0-9a-f]+_(.+)$/.exec(key)
  if (!tail) return key
  /* A new object key ends with the extension alone ('…_png'), so a tail that is
     only an extension still gets a readable stem instead of ".png". */
  return /^\.[A-Za-z0-9]{1,10}$/.test(tail[1]) ? 'file' + tail[1] : tail[1]
}

/**
 * The R2 object key of a message's attachment.
 *
 * The renderer asks for a message by its message key (msg_<id>.json); the bytes
 * live under the attachment's own key (att_<...>_<file name>). Both are needed:
 * the message key identifies the card, the attachment key names the object.
 *
 * @param {string} remoteName message remote name, or an attachment key
 * @returns {string}
 */
function attachmentPath(remoteName) {
  const item = byRemoteName.get(remoteName)
  if (item && item.attach && typeof item.attach.path === 'string' && item.attach.path !== '') {
    return item.attach.path
  }
  return remoteName
}

const attachmentUrls = new Map()

/**
 * The Worker's readable attachment-room cookie.
 *
 * On every room open/add the Worker sets a pair of cookies: an HttpOnly room
 * token scoped to /api/files/, and this readable room id beside it. When this
 * cookie names the room this page is showing, the viewer URL can leave the room
 * token out and stay identical across room opens and reloads, which is what lets
 * the browser's immutable cache serve a photo it already downloaded. If a second
 * tab opens another room it rewrites that cookie, so a mismatch falls back to
 * ?token= — the query wins on the Worker and the viewer still works.
 */
const FILES_ROOM_COOKIE = 'tcpchat_files_room'

/** One cookie value from document.cookie, or ''. */
function cookieValue(name) {
  try {
    for (const part of String(document.cookie || '').split(';')) {
      const equals = part.indexOf('=')
      if (equals === -1) continue
      if (part.slice(0, equals).trim() === name) return part.slice(equals + 1).trim()
    }
  } catch {
    /* A browser can make document.cookie throw; a token URL is the safe answer. */
  }
  return ''
}

/** Is the attachment-room cookie naming the room this page is showing? */
function filesCookieMatchesRoom() {
  return activeRoom !== '' && cookieValue(FILES_ROOM_COOKIE) === activeRoom
}

/**
 * Clear the per-session viewer URL cache. A new room session means a new room
 * token, so URLs that carry the old one would answer 401 from the Worker.
 */
function clearAttachmentUrls() {
  for (const url of attachmentUrls.values()) {
    if (url && url.startsWith('blob:')) URL.revokeObjectURL(url)
  }
  attachmentUrls.clear()
}

/**
 * One /api/files URL.
 *
 * `inline` asks the Worker for Content-Disposition: inline — the in-page
 * <img>/<video>/<audio> viewers need it for Safari, which is much stricter than
 * Chromium about media served as an attachment. `withToken` carries the room
 * token in the query string; omitting it is only sound while the attachment-room
 * cookie names this room (see filesCookieMatchesRoom), and the native download
 * always keeps the token because a navigation cannot carry the cookies' own
 * reasoning about which tab is current.
 *
 * @param {string} path object key (attach.path)
 * @param {string} name display name for the saved file
 * @param {boolean} inline viewer form instead of the download form
 * @param {boolean} withToken include ?token=
 * @returns {string}
 */
function attachmentFileUrl(path, name, inline, withToken) {
  const query = new URLSearchParams()
  if (withToken) query.set('token', sessionToken())
  if (name) query.set('name', name)
  if (inline) query.set('inline', '1')
  const encoded = query.toString()
  return '/api/files/' + encodeURIComponent(path) + (encoded === '' ? '' : '?' + encoded)
}

/**
 * The URL the in-page viewers (image, video, audio, voice and the lightbox)
 * should draw. It is the same Worker file URL the browser's downloader uses —
 * room token and display name in the query string where needed — so:
 *
 *   - the browser streams the object instead of the page buffering the whole
 *     file in memory first: images paint as bytes arrive and a video can start
 *     playing (and seeking) after only a few KB;
 *   - byte ranges work, so seeking and resuming do not re-download the file;
 *   - the browser's HTTP cache (private, immutable) serves repeat views and the
 *     subsequent native download without another round trip — and because the
 *     URL is token-free while the room cookie matches, across reloads too.
 *
 * Chromium ignores Content-Disposition on subresources, but Safari does not, so
 * ?inline=1 is always sent for these viewer URLs. Only when there is no room
 * session (a bare page or a test harness outside a room) does this fall back to
 * fetching the bytes and handing back a blob: URL.
 *
 * @param {string} remoteName message remote name, or an attachment key
 * @returns {Promise<string>}
 */
async function attachmentUrl(remoteName) {
  const cached = attachmentUrls.get(remoteName)
  if (cached) {
    /* A cached token-free URL stops working when another tab rewrites the
       attachment-room cookie; recompute with a token instead of replaying it. */
    if (cached.includes('token=') || filesCookieMatchesRoom()) return cached
    attachmentUrls.delete(remoteName)
  }
  const token = sessionToken()
  if (token) {
    const path = attachmentPath(remoteName)
    const name = attachmentName(remoteName)
    const ext = extensionOf(name)
    const attach = byRemoteName.get(remoteName)?.attach
    const isVoice = Boolean(attach && Number(attach.kind) === 5)
    /* iOS Safari can refuse to start a streamed <audio> from this endpoint even
       though the bytes and the MIME type are right (the player fires error and
       the renderer shows 音频无法播放), while the identical bytes play from a
       same-origin blob. Audio/voice is small enough to materialise, so iOS gets
       a typed blob URL; every other platform keeps the streaming URL (range,
       cache and fast images/video). If the blob fetch fails, the streaming URL
       is still returned so the normal retry path can try it.
       Voice notes are .webm, which is also a video container, so their kind is
       what separates them from a real video attachment here. */
    if (isIOSDevice() && (AUDIO_EXT.has(ext) || isVoice)) {
      try {
        const bytes = await fetchAttachmentBytes(path)
        const type = isVoice ? 'audio/webm' : CONTENT_TYPES[ext] || 'audio/mpeg'
        const blobUrl = URL.createObjectURL(new Blob([bytes], { type }))
        attachmentUrls.set(remoteName, blobUrl)
        return blobUrl
      } catch {
        /* fall through to the streaming URL */
      }
    }
    const url = attachmentFileUrl(path, name, true, !filesCookieMatchesRoom())
    attachmentUrls.set(remoteName, url)
    return url
  }
  const bytes = await fetchAttachmentBytes(attachmentPath(remoteName))
  const name = attachmentName(remoteName)
  const type = CONTENT_TYPES[extensionOf(name)] || 'application/octet-stream'
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  attachmentUrls.set(remoteName, url)
  return url
}

/* ------------------------------------------------------------------ */
/* Downloads — the browser's own downloader                            */
/* ------------------------------------------------------------------ */

/**
 * The URL the browser's own downloader opens for one attachment.
 *
 * A download is a navigation, so it cannot carry the Authorization header every
 * other request uses; the room token travels in the query string exactly as the
 * /ws upgrade's token does, and the Worker accepts that form on
 * GET /api/files/<name> and nowhere else. The display name goes along because
 * the object key has the upload's epoch and random id in front of it, and the
 * saved file should be named what the chat showed.
 *
 * @param {string} path object key (attach.path)
 * @param {string} name display name for the saved file
 * @returns {string}
 */
function attachmentDownloadUrl(path, name) {
  return attachmentFileUrl(path, name, false, true)
}

/**
 * The hidden frame a download navigation is pointed at.
 *
 * One frame is reused so a session full of downloads cannot pile up documents;
 * it is kept out of the layout instead of display:none, because a download
 * still has to be allowed to navigate.
 *
 * @returns {HTMLIFrameElement}
 */
let downloadFrame = null

function downloadFrameElement() {
  if (downloadFrame && downloadFrame.isConnected) return downloadFrame
  const frame = document.createElement('iframe')
  frame.setAttribute('aria-hidden', 'true')
  frame.tabIndex = -1
  frame.title = '附件下载'
  frame.style.position = 'fixed'
  frame.style.left = '-9999px'
  frame.style.top = '0'
  frame.style.width = '0'
  frame.style.height = '0'
  frame.style.border = '0'
  document.body.append(frame)
  downloadFrame = frame
  return frame
}

/**
 * Hand one URL to the browser's downloader.
 *
 * A successful download never loads a document into the frame (the response is
 * Content-Disposition: attachment), so the frame's load event with no text means
 * "the browser took it". A refusal — downloads paused by the R2 quota, a file
 * that is already gone — is JSON instead, and that DOES load into the frame,
 * where it can still be read (same origin) and turned into the usual toast.
 * The timeout covers a browser that never fires load for a download at all.
 *
 * @param {string} url
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
function nativeDownload(url) {
  return new Promise((resolve) => {
    const frame = downloadFrameElement()
    let settled = false
    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      frame.removeEventListener('load', onLoad)
      resolve(result)
    }
    const onLoad = () => {
      let text = ''
      try {
        text = (frame.contentDocument?.body?.textContent || '').trim()
      } catch {
        /* Not readable: same origin should be, but a browser error page is not. */
        text = ''
      }
      if (text === '') return settle({ ok: true })
      try {
        const body = JSON.parse(text)
        settle({ ok: false, error: String((body && body.error) || '下载失败') })
      } catch {
        settle({ ok: true })
      }
    }
    const timer = setTimeout(() => settle({ ok: true }), 2000)
    frame.addEventListener('load', onLoad)
    frame.src = url
  })
}

/* ------------------------------------------------------------------ */
/* Downloads — duplicate guard                                        */
/* ------------------------------------------------------------------ */

/**
 * When each attachment was last handed to the browser's downloader.
 *
 * A download starts as a navigation in the hidden download frame, so a rapid
 * second click on the same card would start a second navigation and leave two
 * identical files in the Downloads folder. The guard answers a repeat request
 * inside DOWNLOAD_GUARD_MS as busy instead of starting another download; the
 * timestamp is also what makes the click's feedback immediate.
 */
const recentDownloads = new Map()
const DOWNLOAD_GUARD_MS = 2500

function downloadGuardHit(key) {
  const at = recentDownloads.get(key)
  return typeof at === 'number' && Date.now() - at < DOWNLOAD_GUARD_MS
}

function rememberDownload(key) {
  recentDownloads.set(key, Date.now())
  if (recentDownloads.size <= 100) return
  for (const [candidate, at] of recentDownloads) {
    if (Date.now() - at >= DOWNLOAD_GUARD_MS) recentDownloads.delete(candidate)
  }
}

/**
 * Download one attachment through the browser's own downloader.
 *
 * Both the file card's left click and the context menu's 另存为… end up here:
 * a browser cannot launch the user's local application for an arbitrary file, so
 * the honest action for a web page is a real download named after the chat's
 * display name. That is also what fixes the old "left click downloaded a file
 * with a random blob name and no extension": `openAttachment` used to blob-open
 * the bytes, which a browser saves as a UUID blob with no file name at all.
 *
 * The quota checks run before touching the hidden frame, so a paused download
 * is reported as text instead of navigating.
 *
 * @param {string} remoteName message remote name (or attachment key)
 * @returns {Promise<{ok: boolean, path?: string, started?: boolean, busy?: boolean, error?: string}>}
 */
async function downloadAttachment(remoteName) {
  if (botMode) return { ok: false, error: BOT_ONLY_TEXT }
  try {
    if (!filesState.available) await refreshFilesState(true)
    if (filesState.available && filesState.downloadEnabled === false) {
      return { ok: false, error: '文件下载已暂停：' + (filesState.reason || 'R2 免费额度接近上限') }
    }
    const name = attachmentName(remoteName)
    const key = attachmentPath(remoteName)
    if (downloadGuardHit(key)) {
      return { ok: false, busy: true, error: '「' + name + '」正在下载中，请稍候…' }
    }
    rememberDownload(key)
    const result = await nativeDownload(attachmentDownloadUrl(key, name))
    if (!result.ok) {
      recentDownloads.delete(key)
      /* The Worker's own refusal carries the quota reason, and a refused read
         means the budget is nearly gone: re-read it so the composer and the next
         attempt see the paused state without a manual refresh. */
      const error = String(result.error || '下载失败')
      if (error.includes('额度')) {
        void refreshFilesState(true)
        return { ok: false, error: error.includes('文件下载已暂停') ? error : '文件下载已暂停：' + error }
      }
      return { ok: false, error }
    }
    return { ok: true, path: name, started: true }
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }
}

/* ------------------------------------------------------------------ */
/* Downloads — accelerated multi-range download                       */
/* ------------------------------------------------------------------ */

/*
 * A single browser download of one attachment is one stream, and on a long,
 * lossy or rate-shaped route one stream can crawl (26 KB/s was measured on a
 * 74 MB file). The same object fetched as several parallel byte ranges to the
 * same Cloudflare origin aggregates much higher throughput (an 8-stream test in
 * Chromium measured ~10 MB/s where one stream got ~0.6 MB/s), because the limit
 * is per-stream rather than per-connection. This web-only downloader uses that:
 * it asks the user where to save the file, then fetches N ranges at once and
 * writes each range straight into the file at its offset. Nothing is buffered
 * as a whole, so a 100 MB file costs a few chunks of memory, not 100 MB.
 *
 * The bytes are the same /api/files URL the native download uses (room token in
 * the query string), so it is the same origin, the same auth and the same
 * byte-range contract; the normal 下载附件 / 另存为 entries stay untouched for
 * browsers without the File System Access API.
 */

/** Below this a normal browser download is already effectively instant. */
const ACCELERATED_MIN_BYTES = 2 * 1024 * 1024
/**
 * Parallel Range streams. A single stream is rate-limited on a long route, so
 * more streams aggregate: a Chromium test on this deployment measured ~2 MB/s
 * with 2 streams, ~5 with 4, ~8 with 8, ~16 with 12 and ~18 with 16, while one
 * stream got ~0.6-2.5 MB/s. Large files get more streams.
 */
const ACCELERATED_STREAMS = 8
const ACCELERATED_STREAMS_LARGE = 12
const ACCELERATED_STREAMS_HUGE = 16
/** Bytes per Range request: fewer requests without making one stream long. */
const ACCELERATED_CHUNK_BYTES = 2 * 1024 * 1024
/** Retries per chunk. A fresh Range read often avoids a stalled/cold stream. */
const ACCELERATED_RETRIES = 4
/** Settle time between a failed chunk attempt and its retry. */
const ACCELERATED_RETRY_DELAY_MS = 350

/** How many parallel streams one download should use. */
function acceleratedStreamCount(total) {
  if (total >= 64 * 1024 * 1024) return ACCELERATED_STREAMS_HUGE
  if (total >= 16 * 1024 * 1024) return ACCELERATED_STREAMS_LARGE
  return ACCELERATED_STREAMS
}

function acceleratedFormatSize(bytes) {
  const value = Number(bytes) || 0
  if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
  if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
  if (value >= 1024) return (value / 1024).toFixed(1) + ' KB'
  return value + ' B'
}

function acceleratedFormatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0
  if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB/s'
  if (value >= 1024) return (value / 1024).toFixed(0) + ' KB/s'
  return value.toFixed(0) + ' B/s'
}

function acceleratedFormatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  if (seconds >= 3600) return '剩 ' + Math.ceil(seconds / 3600) + ' 小时'
  if (seconds >= 60) return '剩 ' + Math.ceil(seconds / 60) + ' 分钟'
  return '剩 ' + Math.max(1, Math.ceil(seconds)) + ' 秒'
}

/**
 * The small floating panel that shows progress and offers 取消.
 * @param {string} name attachment display name
 */
function createAcceleratedPanel(name) {
  const panel = document.createElement('div')
  panel.dataset.role = 'accelerated-download'
  panel.style.cssText =
    'position:fixed;right:18px;bottom:20px;width:320px;max-width:calc(100vw - 36px);' +
    'background:#fff;color:#1f2328;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.22);' +
    'padding:12px 14px;font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;z-index:2147483000'
  const title = document.createElement('div')
  title.textContent = name
  title.title = name
  title.style.cssText = 'font-weight:600;margin-bottom:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
  const track = document.createElement('div')
  track.style.cssText = 'height:6px;border-radius:999px;background:#e5e7eb;overflow:hidden;margin-bottom:6px'
  const bar = document.createElement('div')
  bar.style.cssText = 'height:100%;width:0%;border-radius:999px;background:#1677ff;transition:width .2s linear'
  track.append(bar)
  const meta = document.createElement('div')
  meta.style.cssText = 'display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#646a73'
  const left = document.createElement('span')
  left.textContent = '正在连接…'
  const right = document.createElement('span')
  meta.append(left, right)
  const actions = document.createElement('div')
  actions.style.cssText = 'display:flex;justify-content:flex-end;margin-top:8px'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  cancel.style.cssText =
    'border:0;background:#f2f3f5;color:#1f2328;border-radius:8px;padding:4px 12px;font-size:12px;cursor:pointer'
  actions.append(cancel)
  panel.append(title, track, meta, actions)
  document.body.append(panel)
  let closed = false
  const control = {
    canceled: false,
    onCancel: null,
    update(loaded, total, speed) {
      if (closed) return
      const percent = total > 0 ? Math.max(0, Math.min(100, (loaded / total) * 100)) : 0
      bar.style.width = percent.toFixed(1) + '%'
      left.textContent = acceleratedFormatSize(loaded) + ' / ' + acceleratedFormatSize(total)
      const eta = speed > 0 ? acceleratedFormatEta((total - loaded) / speed) : ''
      right.textContent = acceleratedFormatSpeed(speed) + (eta ? ' · ' + eta : '')
    },
    finish() {
      if (closed) return
      closed = true
      panel.remove()
    },
    close() {
      if (closed) return
      closed = true
      panel.remove()
    },
  }
  cancel.addEventListener('click', () => {
    if (control.canceled) return
    control.canceled = true
    cancel.disabled = true
    cancel.textContent = '正在取消…'
    if (control.onCancel) control.onCancel()
  })
  return control
}

/**
 * Fetch one byte range into the sink, retrying a stalled or short read.
 *
 * `loaded` is the cross-chunk progress counter: bytes are added as they arrive
 * so the panel moves, and subtracted again when an attempt fails so a retry
 * never inflates the total.
 */
async function acceleratedFetchChunk(url, chunk, sink, state) {
  for (let attempt = 0; attempt <= ACCELERATED_RETRIES; attempt += 1) {
    if (state.aborted) throw new Error('已取消')
    const controller = new AbortController()
    state.controllers.add(controller)
    state.active += 1
    state.maxParallel = Math.max(state.maxParallel, state.active)
    let received = 0
    try {
      const response = await fetch(url, {
        headers: { Range: 'bytes=' + chunk.start + '-' + (chunk.start + chunk.length - 1) },
        cache: 'no-store',
        signal: controller.signal,
      })
      if (response.status !== 206 && response.status !== 200) throw new Error('HTTP ' + response.status)
      if (!response.body) throw new Error('empty body')
      const reader = response.body.getReader()
      let offset = chunk.start
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        await sink.write(offset, value)
        offset += value.byteLength
        received += value.byteLength
        state.loaded += value.byteLength
      }
      if (received !== chunk.length) throw new Error('分段字节数不完整')
      state.chunks += 1
      return
    } catch (err) {
      state.loaded -= received
      if (state.aborted || (err && err.name === 'AbortError')) throw new Error('已取消')
      if (attempt >= ACCELERATED_RETRIES) throw err
      await new Promise((resolve) => setTimeout(resolve, ACCELERATED_RETRY_DELAY_MS * (attempt + 1)))
    } finally {
      state.controllers.delete(controller)
      state.active -= 1
    }
  }
}

/**
 * Guard against two accelerated downloads fighting over the network and the
 * progress panels; the second click answers as busy instead of starting.
 */
let acceleratedDownloadActive = false

/**
 * Pick a file name that does not clobber an existing file in the chosen folder:
 * image.png, image (1).png, image (2).png…
 *
 * @param {FileSystemDirectoryHandle} directory
 * @param {string} fileName
 * @returns {Promise<FileSystemFileHandle>}
 */
async function uniqueFileHandle(directory, fileName) {
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot) : ''
  for (let index = 0; index < 100; index += 1) {
    const candidate = index === 0 ? fileName : base + ' (' + index + ')' + ext
    try {
      await directory.getFileHandle(candidate)
    } catch (err) {
      if (err && err.name === 'NotFoundError') {
        return await directory.getFileHandle(candidate, { create: true })
      }
      throw err
    }
  }
  return await directory.getFileHandle('download-' + Date.now() + ext, { create: true })
}

/**
 * Download one attachment as parallel byte ranges.
 *
 * @param {string} remoteName message remote name (or attachment key)
 * @param {{ sink?: 'memory' }} [options] `sink: 'memory'` is the test/fallback
 *   sink: it assembles the bytes in memory and returns their SHA-256 instead of
 *   opening the save picker (used by the e2e suite; the UI always writes to the
 *   file the user picked).
 * @returns {Promise<{ok: boolean, canceled?: boolean, path?: string, savedName?: string,
 *   savedFolder?: string, savedTo?: string, bytes?: number, sha256?: string,
 *   chunks?: number, maxParallel?: number, elapsedMs?: number, error?: string}>}
 */
async function acceleratedDownload(remoteName, options = {}) {
  if (acceleratedDownloadActive) return { ok: false, error: '已有加速下载正在进行，请等它结束或取消后再试' }
  acceleratedDownloadActive = true
  try {
    return await runAcceleratedDownload(remoteName, options)
  } finally {
    acceleratedDownloadActive = false
  }
}

async function runAcceleratedDownload(remoteName, options = {}) {
  if (botMode) return { ok: false, error: BOT_ONLY_TEXT }
  if (!sessionToken()) return { ok: false, error: '还没有加入房间' }
  if (!filesState.available) await refreshFilesState(true)
  if (filesState.available && filesState.downloadEnabled === false) {
    return { ok: false, error: '文件下载已暂停：' + (filesState.reason || 'R2 免费额度接近上限') }
  }
  const name = attachmentName(remoteName)
  const key = attachmentPath(remoteName)
  const url = attachmentDownloadUrl(key, name)
  const memorySink = options && options.sink === 'memory'

  /* The picker must be opened inside the click gesture, before any await.
     A folder is asked for when the browser supports it, because the folder
     handle's `.name` is the only part of the save location the web platform
     exposes — that is what the completion notification can honestly show
     ("已保存到「Downloads/文件名」"). Browsers that only have the save-file
     picker still work; their notification names the file and says the folder
     was the one chosen in the dialog (the full path is hidden from pages by
     design). */
  let picker = null
  let directory = null
  let savedFile = null
  let savedFolder = ''
  let savedName = name
  if (!memorySink) {
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        directory = await window.showDirectoryPicker({ id: 'tcpchat-attachments', mode: 'readwrite' })
      } catch (err) {
        if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
          return { ok: false, canceled: true }
        }
        return { ok: false, error: err && err.message ? err.message : String(err) }
      }
      savedFolder = directory.name || ''
      savedFile = await uniqueFileHandle(directory, name)
      savedName = savedFile.name
    } else if (typeof window.showSaveFilePicker === 'function') {
      try {
        picker = await window.showSaveFilePicker({ suggestedName: name, id: 'tcpchat-attachments' })
      } catch (err) {
        if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
          return { ok: false, canceled: true }
        }
        return { ok: false, error: err && err.message ? err.message : String(err) }
      }
      savedName = picker.name || name
    } else {
      return { ok: false, error: '这个浏览器不支持多段加速下载，请用普通下载' }
    }
  }

  const startedAt = performance.now()
  const panel = memorySink ? null : createAcceleratedPanel(name)
  let sink = null
  let memory = null
  try {
    const head = await fetch(url, { method: 'HEAD', cache: 'no-store' })
    if (!head.ok) throw new Error('附件不可用（HTTP ' + head.status + '）')
    const total = Number(head.headers.get('content-length'))
    if (!Number.isSafeInteger(total) || total <= 0) throw new Error('服务器没有给出附件大小')
    if (memorySink) {
      memory = new Uint8Array(total)
      sink = {
        write: async (position, data) => {
          memory.set(data, position)
        },
        close: async () => {},
        abort: async () => {},
      }
    } else {
      const writable = await (savedFile || picker).createWritable()
      sink = {
        write: async (position, data) => writable.write({ type: 'write', position, data }),
        close: async () => writable.close(),
        abort: async () => {
          try {
            await writable.abort()
          } catch {
            /* already closed */
          }
          try {
            if (directory) await directory.removeEntry(savedName)
            else if (typeof picker.remove === 'function') await picker.remove()
          } catch {
            /* best effort: the partial file may stay on disk */
          }
        },
      }
    }

    const state = {
      aborted: false,
      controllers: new Set(),
      loaded: 0,
      chunks: 0,
      active: 0,
      maxParallel: 0,
    }
    const abortAll = () => {
      state.aborted = true
      for (const controller of state.controllers) {
        try {
          controller.abort()
        } catch {
          /* already done */
        }
      }
      state.controllers.clear()
    }
    if (panel) panel.onCancel = abortAll

    const streamCount = acceleratedStreamCount(total)
    const queue = []
    let nextStart = 0
    const fillQueue = () => {
      while (queue.length < streamCount * 2 && nextStart < total) {
        const length = Math.min(ACCELERATED_CHUNK_BYTES, total - nextStart)
        queue.push({ start: nextStart, length })
        nextStart += length
      }
    }

    const tick = setInterval(() => {
      if (!panel) return
      const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000)
      panel.update(state.loaded, total, state.loaded / elapsed)
    }, 300)

    const workerLoop = async () => {
      for (;;) {
        if (state.aborted) return
        fillQueue()
        const chunk = queue.shift()
        if (!chunk) {
          if (nextStart >= total) return
          await new Promise((resolve) => setTimeout(resolve, 150))
          continue
        }
        await acceleratedFetchChunk(url, chunk, sink, state)
      }
    }

    try {
      await Promise.all(Array.from({ length: streamCount }, () => workerLoop()))
      if (state.aborted) throw new Error('已取消')
      if (state.loaded !== total) {
        throw new Error('下载不完整：' + acceleratedFormatSize(state.loaded) + ' / ' + acceleratedFormatSize(total))
      }
      await sink.close()
    } catch (err) {
      abortAll()
      try {
        await sink.abort()
      } catch {
        /* best effort */
      }
      if (panel) panel.close()
      if (state.aborted) return { ok: false, canceled: true }
      throw err
    } finally {
      clearInterval(tick)
    }

    if (panel) panel.finish()
    const result = {
      ok: true,
      path: savedName,
      savedName,
      savedFolder,
      /* The folder name is only known with the directory picker; the save-file
         picker deliberately hides the path, so the notification then falls back
         to "你选择的位置". */
      savedTo: memorySink ? '' : savedFolder ? savedFolder + '/' + savedName : '',
      bytes: total,
      chunks: state.chunks,
      maxParallel: state.maxParallel,
      elapsedMs: Math.round(performance.now() - startedAt),
    }
    if (memorySink && memory) {
      /* Tests compare the bytes by hash; the picker path never reads the file
         back, it only reports what it wrote. */
      if (window.crypto && window.crypto.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', memory)
        result.sha256 = Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('')
      }
      memory = null
    }
    return result
  } catch (err) {
    if (memorySink === false) {
      try {
        if (directory && savedFile) await directory.removeEntry(savedName)
        else if (picker && typeof picker.remove === 'function') await picker.remove()
      } catch {
        /* best effort: the partial file may stay on disk */
      }
    }
    if (panel) panel.close()
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }
}

/* ------------------------------------------------------------------ */
/* Accounts and rooms — the web client's own first run                 */
/* ------------------------------------------------------------------ */

/** One JSON POST; resolves to the body or throws the server's message. */
async function postJson(path, payload, token) {
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(payload),
  })
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok || !body || body.ok !== true) {
    const error = new Error((body && body.error) || 'HTTP ' + response.status)
    /* The login card distinguishes "the human check passed but the credentials
       did not" (a status from the Worker, whose human-proof cookie was just
       set) from "the challenge itself failed" by these two fields. */
    error.status = response.status
    if (body && typeof body.code === 'string') error.code = body.code
    throw error
  }
  return body
}

/**
 * The untrusted device facts the Worker's seewo_ gate reads.
 *
 * Reported alongside login/register, exactly what the server asks for (the
 * Worker only enforces this for names starting with `seewo_`, and the payload is
 * untrusted by design: a custom client can lie, the server also checks headers).
 *
 * @returns {{touch: boolean, dpr: number, screen: {width: number, height: number}, platform: string}}
 */
function deviceFingerprint() {
  let width = 0
  let height = 0
  try {
    width = Number(screen.width) || 0
    height = Number(screen.height) || 0
  } catch {
    /* a browser refusing the screen API reports 0 and fails the gate */
  }
  return {
    touch: Number(navigator.maxTouchPoints) > 0,
    dpr: Number(window.devicePixelRatio) || 1,
    screen: { width, height },
    platform: typeof navigator.platform === 'string' ? navigator.platform : '',
  }
}

/** POST /api/auth/<login|register>; resolves to the account session. */
function authRequest(kind, name, password, turnstileToken) {
  const payload = { name, password, device: deviceFingerprint() }
  /* Omitted entirely when the server has no Turnstile configured, so the
     request shape stays exactly the old one for local/dev deployments. */
  if (typeof turnstileToken === 'string' && turnstileToken !== '') {
    payload.turnstileToken = turnstileToken
  }
  return postJson('/api/auth/' + kind, payload)
}

/* ---- account-scoped requests -------------------------------------- */

/**
 * The account token authorises the room list, and nothing else.
 *
 * Chat requests carry the room token instead (see authHeaders), because a room
 * token names one room and is what the Worker verifies for the log, the socket
 * and attachments. Only the /api/rooms* routes are account routes; keeping the
 * two credentials apart is what stops a room token from listing an account's
 * rooms, or an account token from reading a room it never opened.
 */
async function accountJson(path, options) {
  const opts = Object.assign({}, options || {})
  opts.headers = Object.assign({}, opts.headers || {})
  if (account) opts.headers.Authorization = 'Bearer ' + account.token
  const response = await fetch(path, opts)
  let body = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok || !body || body.ok !== true) {
    const error = new Error((body && body.error) || 'HTTP ' + response.status)
    error.status = response.status
    throw error
  }
  return body
}

function accountPost(path, payload) {
  return accountJson(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  })
}

/**
 * Read-only preflight for the add-room dialog: which room does this password
 * open, and is the account already in it?
 *
 * This is what lets the dialog show the room's real (possibly renamed) name and
 * lock it before joining, instead of silently joining under a different name
 * than the one typed. It creates nothing server-side; a failure is silent
 * because the dialog can fall back to letting the server decide on submit.
 *
 * @param {string} password
 * @param {string} [title] the name the user has typed for a possible new room
 * @returns {Promise<{ exists: boolean, title: string, member: boolean,
 *                     titleChecked: string, titleTaken: boolean }|null>}
 */
async function previewRoomPassword(password, title) {
  if (!account || typeof password !== 'string' || password === '') return null
  try {
    const payload = await accountPost('/api/rooms/preview', {
      password,
      title: typeof title === 'string' ? title : '',
    })
    return {
      exists: payload.exists === true,
      title: typeof payload.title === 'string' ? payload.title : '',
      member: payload.member === true,
      titleChecked: typeof payload.titleChecked === 'string' ? payload.titleChecked : '',
      titleTaken: payload.titleTaken === true,
      /* Additive join-mode fields: an approval room tells the dialog it will need
         the owner's approval, and an applicant already waiting sees that state. */
      joinMode: payload.joinMode === 'approval' ? 'approval' : 'free',
      requestState: typeof payload.requestState === 'string' ? payload.requestState : null,
    }
  } catch {
    return null
  }
}

/**
 * Read-only preflight for the add-room dialog's name field.
 *
 * The dialog checks the name like it checks the password — as it is typed, even
 * before a password has been entered — so this asks the server only whether the
 * name is still free. It creates and changes nothing; the authoritative check is
 * the index's write-time uniqueness rule.
 *
 * @param {string} title
 * @returns {Promise<{ taken: boolean, title: string }|null>}
 */
async function checkRoomName(title) {
  const clean = typeof title === 'string' ? title.trim() : ''
  if (!account || clean === '') return null
  try {
    const payload = await accountPost('/api/rooms/name-check', { title: clean })
    return {
      taken: payload.taken === true,
      title: typeof payload.title === 'string' ? payload.title : clean,
    }
  } catch {
    return null
  }
}

/* ---- the room workspace ------------------------------------------- */

/** Last room per account: which one to reopen on the next login. */
const LAST_ROOM_KEY = 'tcpchat.web.lastRoom.'

function readLastRoom(name) {
  try {
    return localStorage.getItem(LAST_ROOM_KEY + name) || ''
  } catch {
    return ''
  }
}

function writeLastRoom(name, room) {
  try {
    localStorage.setItem(LAST_ROOM_KEY + name, room)
  } catch {
    /* a browser refusing storage still works, it just forgets the last room */
  }
}

/** The label used for a room in the chat title and forwarded-source cards. */
function chatTitleOf(room) {
  const title = displayTitleOf(room)
  return room && room.kind === 'dm' ? '私聊 · ' + title : title
}

/** Is this room id a direct conversation in the current list? */
function roomKindOf(roomId) {
  const entry = rooms.find((room) => room && room.room === roomId)
  return entry && entry.kind === 'dm' ? 'dm' : 'group'
}

/** The title of one room from the current list, or '' when it is not there. */
function roomTitle(roomId) {
  const entry = rooms.find((room) => room && room.room === roomId)
  return entry ? chatTitleOf(entry) : ''
}

/* ---- session restore fallback ------------------------------------- */

/*
 * A second copy of the account token, in localStorage.
 *
 * The normal restore path is the Worker's HttpOnly browser-session cookie, and it
 * stays the preferred one. It can be missing while the page still knows it is
 * signed in: a browser that discards cookies for a Home Screen web app, an iOS
 * WebView whose cookie jar was evicted, a cookie-clearing privacy setting. On
 * those the user was asked to log in again after every reload even though the
 * account session was still live server-side. This key is the fallback: when
 * /api/auth/restore answers 401 the token is validated with GET /api/auth/me and
 * the session is re-established; if /api/auth/me also rejects it, it is deleted.
 * Signing out deletes it, so the next visit starts at the login gate.
 */
const ACCOUNT_TOKEN_KEY = 'tcpchat.web.account'

/** The persisted { token, name, admin } session, or null. */
function readPersistedAccount() {
  try {
    const parsed = JSON.parse(localStorage.getItem(ACCOUNT_TOKEN_KEY) || 'null')
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.token !== 'string' || parsed.token === '') return null
    return {
      token: parsed.token,
      name: typeof parsed.name === 'string' ? parsed.name : '',
      admin: parsed.admin === true,
    }
  } catch {
    return null
  }
}

/** Remember one signed-in account session for the cookie-less fallback. */
function persistAccount(next) {
  if (!next || typeof next.token !== 'string' || next.token === '') return
  try {
    localStorage.setItem(
      ACCOUNT_TOKEN_KEY,
      JSON.stringify({ token: next.token, name: next.name || '', admin: Boolean(next.admin) }),
    )
  } catch {
    /* Storage full or blocked: the cookie path still works, this is the fallback. */
  }
}

/** Forget the fallback session (sign-out, or the server rejected the token). */
function removePersistedAccount() {
  try {
    localStorage.removeItem(ACCOUNT_TOKEN_KEY)
  } catch {
    /* a browser refusing storage has nothing to forget */
  }
}

/** Put the account name in the sidebar and bind the add/manage/sign-out buttons. */
function mountRoomUI() {
  if (!account) return
  mountRoomsUI({
    onAdd: () => void handleAddRoom(),
    onStartDirect: () => void handleStartDirect(),
    onSelect: (room) => void handleSelectRoom(room.room),
    onRemove: (room) => void handleRemoveRoom(room),
    onManage: () => void handleManageRoom(),
    onSignOut: () => void signOut(),
    onChangePassword: () => openAccountPasswordDialog(),
    onDeleteAccount: () => openAccountDeleteDialog(),
  })
  setAccountName(account.name)
  mountBotFriendUI()
  /* Avatar support listens for this to load the account's own picture and the
     co-member avatar directory. */
  emit('account-ready', { name: account.name, admin: Boolean(account.admin) })
}

/** Draw the room list and the open room's name in the title bar. */
function renderRooms() {
  renderRoomList(rooms, activeRoom)
  setActiveRoom(activeRoom)
  setManageVisible(Boolean(activeRoom && roomCanManage))
  const node = document.getElementById('titlebar-room')
  /* The friend's chat has no room row: keep its own title and hide the room
     management entry while it is open. */
  if (botMode) {
    setManageVisible(false)
    if (node) {
      node.textContent = BOT_TITLE
      node.hidden = false
    }
    document.title = 'TCP Chat · ' + BOT_TITLE
    paintBotFriendActive()
    renderAnnouncement()
    return
  }
  paintBotFriendActive()
  if (!node) return
  const title = activeRoom ? roomTitle(activeRoom) || activeRoomTitle : ''
  node.textContent = title
  node.hidden = !title
  document.title = title ? 'TCP Chat · ' + title : 'TCP Chat'
  renderHistoryHint()
  renderAnnouncement()
}

/** Remember the announcement fields carried by a room list/open answer. */
function rememberAnnouncementFromRoom(room) {
  if (!room || typeof room.room !== 'string' || room.room === '') return
  if (room.kind === 'dm') {
    roomAnnouncements.delete(room.room)
    return
  }
  if (!Object.prototype.hasOwnProperty.call(room, 'announcement')) return
  roomAnnouncements.set(room.room, {
    text: typeof room.announcement === 'string' ? room.announcement : '',
    updatedAt: typeof room.announcementUpdatedAt === 'string' ? room.announcementUpdatedAt : null,
    updatedBy: typeof room.announcementUpdatedBy === 'string' ? room.announcementUpdatedBy : null,
  })
}

/** Draw the open group's announcement, or the editor entry for its moderators. */
function renderAnnouncement() {
  if (typeof document === 'undefined') return
  const section = document.getElementById('web-announcement')
  if (!section) return
  const direct = Boolean(activeRoom) && roomKindOf(activeRoom) === 'dm'
  const entry = activeRoom ? roomAnnouncements.get(activeRoom) : null
  const text = entry && typeof entry.text === 'string' ? entry.text : ''
  const canEdit = Boolean(activeRoom && !botMode && !direct && roomCanManage)
  const visible = Boolean(activeRoom && !botMode && !direct && (text !== '' || canEdit))
  section.classList.toggle('hidden', !visible)
  if (!visible) return
  section.classList.toggle('is-empty', text === '')
  const body = document.getElementById('web-announcement-body')
  if (body) body.textContent = text || '暂无群公告'
  const meta = document.getElementById('web-announcement-meta')
  if (meta) meta.textContent = text && entry && entry.updatedBy ? '由 ' + entry.updatedBy + ' 更新' : ''
  const edit = document.getElementById('web-announcement-edit')
  if (edit) {
    edit.hidden = !canEdit
    edit.textContent = text ? '编辑' : '发布公告'
  }
}

/**
 * A composer with no room behind it would only produce 401s, so it says what is
 * missing instead of accepting a message it cannot send.
 */
function setComposerEnabled(enabled) {
  const input = document.getElementById('composer-input')
  if (input) {
    input.disabled = !enabled
    input.placeholder = enabled ? '输入消息，Enter 发送，Shift+Enter 换行 · Ctrl+V或右键粘贴文件 · 可以@' : '先新建或加入一个房间'
  }
  for (const id of ['btn-send', 'btn-attach', 'btn-voice', 'btn-call', 'btn-emoji']) {
    const node = document.getElementById(id)
    if (!node) continue
    node.disabled = !enabled
    /* A room becoming available must not re-enable the file buttons while the
       R2 budget has uploads paused: the files-state path and the room path both
       run during sign-in, and whichever finishes last used to win. */
    if (!enabled) continue
    if (id === 'btn-attach' || id === 'btn-voice') {
      const paused = filesState.available === true && filesState.uploadEnabled === false
      if (paused) {
        node.disabled = true
        node.title = '文件发送已暂停：' + (filesState.reason || 'R2 免费额度接近上限')
      } else {
        node.title = id === 'btn-attach' ? '发送文件' : '语音消息'
      }
    }
  }
  if (!enabled) {
    const reply = document.getElementById('composer-reply')
    if (reply) reply.classList.add('hidden')
  }
}

/**
 * Hide or show the composer tool buttons for the friend chat.
 *
 * 小T only takes text, so in bot mode the composer keeps only the text input and
 * the send button. All four tool buttons — 📎 文件, 🎤 语音, 📞 通话 and (on the
 * web shell) 😊 表情 — are hidden, not just disabled, so the friend view reads
 * as a plain text box.
 */
function applyBotComposerButtons() {
  const titles = {
    'btn-attach': '发送文件',
    'btn-voice': '语音消息',
    'btn-call': '发起或加入语音/视频通话',
    'btn-emoji': '表情符号',
  }
  for (const id of ['btn-attach', 'btn-voice', 'btn-call', 'btn-emoji']) {
    const button = document.getElementById(id)
    if (!button) continue
    button.hidden = botMode
    button.title = botMode ? '小T 只支持文字消息' : titles[id]
  }
}

/** Enable/disable the composer for the friend chat: text only, no attachments. */
function setBotComposerEnabled(enabled) {
  setComposerEnabled(enabled)
  if (!botMode) return
  /* The room placeholder would say "先新建或加入一个房间", which is wrong for
     小T. While the bot is loading, say so plainly; once ready, use the plain
     text-only placeholder (no @mention — there are no members to mention). */
  const input = document.getElementById('composer-input')
  if (input) {
    input.placeholder = enabled
      ? '输入消息，Enter 发送，Shift+Enter 换行'
      : '小T 正在加载，请稍候…'
  }
  for (const id of ['btn-attach', 'btn-voice', 'btn-call', 'btn-emoji']) {
    const button = document.getElementById(id)
    if (!button) continue
    button.disabled = true
  }
}

/** Fetch the account's room list. Throws with .status so a 401 can be seen. */
async function refreshRooms() {
  if (!account) return
  const payload = await accountJson('/api/rooms', { method: 'GET' })
  rooms = Array.isArray(payload.rooms) ? payload.rooms : []
  for (const room of rooms) rememberAnnouncementFromRoom(room)
  syncActivePermissions()
  renderRooms()
}

/*
 * A message changes the room's sidebar time and its position. Refresh once per
 * burst instead of waiting for the one-minute poll: own sends and socket
 * messages both go through ingest(), and one refresh also covers the message
 * burst that follows a reconnect.
 */
let roomListSoonTimer = null
function refreshRoomListSoon() {
  if (botMode || !account || roomSwitching || handlingRoomGone) return
  if (roomListSoonTimer) return
  roomListSoonTimer = setTimeout(() => {
    roomListSoonTimer = null
    if (botMode || !account || roomSwitching || handlingRoomGone) return
    refreshRooms().catch(() => {})
  }, 600)
}

/* ------------------------------------------------------------------ */
/* 小T — the built-in local friend                                      */
/* ------------------------------------------------------------------ */

/*
 * 小T is not a room: there is no server row, no session and no password. It is a
 * chat with PyBot (the vendored Python bot) running in a Web Worker in this
 * browser, so the conversation is local to this device and nothing is sent to a
 * third party. The friend is always present and has no remove control: it is
 * part of the app, not something the account can delete.
 *
 * The friend still uses the renderer's ordinary chat view: the shim feeds it
 * messages shaped exactly like room history, with the account name on the
 * right and 小T on the left.
 */

const BOT_ROOM_ID = '__bot__'
const BOT_TITLE = '小T'
const BOT_SENDER = '小T'
const BOT_HISTORY_PREFIX = 'tcpchat.bot.history.'
const BOT_HISTORY_LIMIT = 240
const BOT_ONLY_TEXT = '小T 只支持文字消息'

let botMode = false
let botReady = false
let botCore = null
let botHistory = []
/* A click on the friend while the first room/workspace is still opening must
   not be lost, and must not be overwritten by the room that finishes opening a
   moment later: remember the intent and enter the friend chat once the switch
   is done. */
let botOpenPending = false
let workspaceReady = false

function botStorageKey() {
  return account ? BOT_HISTORY_PREFIX + account.name.toLowerCase() : ''
}

function readBotHistory() {
  const key = botStorageKey()
  if (!key) return []
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (message) =>
        message &&
        typeof message.remoteName === 'string' &&
        message.remoteName !== '' &&
        typeof message.text === 'string' &&
        typeof message.from === 'string',
    )
  } catch {
    return []
  }
}

function writeBotHistory() {
  const key = botStorageKey()
  if (!key) return
  try {
    localStorage.setItem(key, JSON.stringify(botHistory.slice(-BOT_HISTORY_LIMIT)))
  } catch {
    /* Storage full or blocked: the current page still works, history just will
       not survive a reload. */
  }
}

function makeBotMessage(from, text, quote) {
  const stamp = new Date().toISOString()
  const id = stamp + '-' + Math.random().toString(36).slice(2, 10)
  return {
    v: 1,
    id,
    from,
    time: stamp,
    text: String(text || ''),
    quote: typeof quote === 'string' && quote !== '' ? quote : null,
    attach: null,
    remoteName: 'bot_' + id.replace(/[^0-9a-zA-Z]/g, ''),
  }
}

/** Store one message; emit it to the renderer unless the caller already has it. */
function appendBotMessage(from, text, quote, options) {
  const message = makeBotMessage(from, text, quote)
  botHistory.push(message)
  if (botHistory.length > BOT_HISTORY_LIMIT) botHistory = botHistory.slice(-BOT_HISTORY_LIMIT)
  writeBotHistory()
  if (botMode && !(options && options.silent)) emit('message-added', message)
  return message
}

function botGreetingText() {
  return '嗨，我是小T！想聊点什么？'
}

/** The friend row above the room list, and the 新对话 button in the title bar. */
function mountBotFriendUI() {
  if (!account) return
  const sidebar = document.getElementById('room-sidebar')
  const roomList = document.getElementById('room-list')
  if (sidebar && roomList && !document.getElementById('bot-friend-item')) {
    const wrap = document.createElement('div')
    wrap.id = 'bot-friend-list'
    wrap.className = 'friend-list'

    const item = document.createElement('div')
    item.id = 'bot-friend-item'
    item.className = 'friend-item'
    item.tabIndex = 0
    item.setAttribute('role', 'button')
    item.title = '小T · 本地好友'

    const avatar = document.createElement('span')
    avatar.className = 'friend-avatar'
    avatar.setAttribute('aria-hidden', 'true')
    avatar.textContent = 'T'

    const main = document.createElement('div')
    main.className = 'friend-main'
    const name = document.createElement('span')
    name.className = 'friend-name'
    name.textContent = BOT_TITLE
    const meta = document.createElement('span')
    meta.className = 'friend-meta'
    meta.textContent = 'AI 好友 · 不可删除'
    main.append(name, meta)

    item.append(avatar, main)
    item.addEventListener('click', () => void enterBotMode())
    item.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      void enterBotMode()
    })

    wrap.append(item)
    sidebar.insertBefore(wrap, roomList)
  }

  const manage = document.getElementById('btn-room-manage')
  if (manage && manage.parentElement && !document.getElementById('btn-bot-new')) {
    const button = document.createElement('button')
    button.className = 'btn btn-ghost room-manage'
    button.id = 'btn-bot-new'
    button.type = 'button'
    button.title = '开启新对话'
    button.textContent = '＋ 新对话'
    button.hidden = true
    button.addEventListener('click', () => void startNewBotChat())
    manage.parentElement.insertBefore(button, manage.nextSibling)
  }
  paintBotFriendActive()
}

function paintBotFriendActive() {
  const item = document.getElementById('bot-friend-item')
  if (item) item.classList.toggle('is-active', botMode)
  const newChat = document.getElementById('btn-bot-new')
  if (newChat) newChat.hidden = !botMode
  if (botMode) {
    const list = document.getElementById('room-list')
    if (list) {
      for (const row of list.querySelectorAll('.room-item.is-active')) row.classList.remove('is-active')
    }
  }
}

function botReasonText(stage) {
  if (stage === 'download') return '小T 正在下载（首次约 21 MB）…'
  if (stage === 'runtime') return '小T 正在加载运行环境…'
  if (stage === 'import') return '小T 正在准备…'
  if (stage === 'cached') return '小T 正在唤醒…'
  return '小T 正在醒来…'
}

function enterBotMode() {
  if (!account) return
  if (botMode) return
  /* The workspace can still be opening (first login, or a room switch): queue
     the intent instead of racing it, and let the switch finish first. */
  if (!workspaceReady || roomSwitching) {
    botOpenPending = true
    return
  }
  leaveRoomForBot()
  botMode = true
  botHistory = readBotHistory()
  roomCanManage = false
  roomIsOwner = false
  roomOwnerName = ''
  setNoRoomOverlay(false)
  applyBotComposerButtons()
  setBotComposerEnabled(false)
  setConnection({ ok: true, message: '小T 正在醒来…', connected: true })
  statusText = '小T · 本地好友'
  emit('status', statusText)
  emit('room-changed', { room: BOT_ROOM_ID, title: BOT_TITLE })
  emitPermissions()
  renderRooms()
  mountBotFriendUI()
  paintBotFriendActive()
  if (!botHistory.length) appendBotMessage(BOT_SENDER, botGreetingText(), null, { silent: true })
  emit('messages-loaded', botHistory.slice())
  startBotEngine()
}

/** 小T is a local view: there is no room session behind it. */
function leaveRoomForBot() {
  closeSocket()
  /* The friend view has no room behind it, so the room's online list and voice
     call must not linger on screen (or keep a call's media alive). */
  setPresence([])
  setCallMembers([])
  activeRoom = ''
  activeRoomTitle = ''
  roomEpoch += 1
  session = null
  roomCanManage = false
  roomIsOwner = false
  roomOwnerName = ''
  historyGated = false
  historyHidden = 0
  historyHintDismissed = false
  renderHistoryHint()
}

/** Re-enable the room view after a stay in the friend's chat. */
function leaveBotMode() {
  if (!botMode) return
  botMode = false
  applyBotComposerButtons()
  paintBotFriendActive()
  void refreshFilesState(true).then(() => emit('files-state', filesState))
}

function startBotEngine() {
  if (!botCore) {
    botCore = createBotCore({
      onProgress: (data) => {
        setConnection({ ok: true, message: botReasonText(data.stage), connected: true })
      },
      onReady: () => {
        botReady = true
        setConnection({ ok: true, message: '小T · 本地好友', connected: true })
        if (botMode) {
          setBotComposerEnabled(true)
          emit('status', '小T · 本地好友')
        }
      },
      onThinking: () => {
        setConnection({ ok: true, message: '小T 正在输入…', connected: true })
      },
      onReply: (data) => {
        if (!botMode) return
        /* pybot_web.py answers {reply, module, ...}; the worker spreads that
           object into the reply message, so the text lives in `reply`. */
        appendBotMessage(BOT_SENDER, data.reply || data.text || '', null)
        setConnection({ ok: true, message: '小T · 本地好友', connected: true })
      },
      onError: (message) => {
        setConnection({ ok: false, message, connected: false })
        if (botMode) emit('error', message)
      },
    })
    botCore.start()
  }
  if (botReady) {
    setBotComposerEnabled(true)
    setConnection({ ok: true, message: '小T · 本地好友', connected: true })
  }
}

/** Open the friend if the user asked while a room switch was finishing. */
function flushBotOpenPending() {
  if (!botOpenPending || !account || botMode) return
  botOpenPending = false
  enterBotMode()
}

/** One user turn in the friend chat; returns the message the composer adds. */
function sendBotText(text, quote) {
  if (!botReady) {
    setConnection({ ok: true, message: '小T 正在醒来…', connected: true })
    startBotEngine()
  }
  const message = makeBotMessage(account.name, text, quote)
  botHistory.push(message)
  if (botHistory.length > BOT_HISTORY_LIMIT) botHistory = botHistory.slice(-BOT_HISTORY_LIMIT)
  writeBotHistory()
  botCore.turn(String(text || ''))
  return message
}

async function startNewBotChat() {
  if (!botMode) return
  const confirmed = await confirmDanger({
    title: '开启新对话',
    message: '当前与小T的聊天记录会从这台设备上清空，小T也会忘掉之前的对话内容。',
    confirmLabel: '开启新对话',
  })
  if (!confirmed) return
  botHistory = []
  writeBotHistory()
  if (botCore) botCore.reset()
  emit('messages-loaded', [])
  appendBotMessage(BOT_SENDER, botGreetingText(), null, { silent: true })
  emit('message-added', botHistory[0])
  setConnection({ ok: true, message: botReady ? '小T · 本地好友' : '小T 正在醒来…', connected: true })
  statusText = '新的对话开始了'
  emit('status', statusText)
}

function removeBotMessage(remoteName) {
  const before = botHistory.length
  botHistory = botHistory.filter((message) => message.remoteName !== remoteName)
  if (botHistory.length === before) return false
  writeBotHistory()
  return true
}

/**
 * Re-read the open room's powers from a fresh list.
 *
 * The room object is the authority on what the session may do; the list is the
 * only place that learns an admin flag changed or a creator joined a room it
 * created in another browser. Called after every list refresh.
 */
function syncActivePermissions() {
  if (!activeRoom) return
  const entry = rooms.find((room) => room && room.room === activeRoom)
  if (!entry) return
  const nextCanManage = Boolean(entry.canManage)
  const nextIsOwner = Boolean(entry.isOwner)
  const nextOwnerName = typeof entry.owner === 'string' ? entry.owner : ''
  const changed = nextCanManage !== roomCanManage || nextIsOwner !== roomIsOwner
  roomCanManage = nextCanManage
  roomIsOwner = nextIsOwner
  if (nextOwnerName) roomOwnerName = nextOwnerName
  if (changed) emitPermissions()
}

/**
 * Drop the open room's display-level powers.
 *
 * A room switch starts with this: 群管理 is shown only when the *open* room says
 * canManage, and the open's answer is not here yet, so leaving the previous
 * room's flag set would keep an owner-only control on screen while a normal
 * member's room is opening (and a click would reach the dialog with the old
 * room's powers). The server re-checks every mutation against the room session,
 * so this is display state; clearing it eagerly and setting it only from the
 * open answer closes the race.
 */
function clearRoomPowers() {
  const changed = roomCanManage || roomIsOwner || roomOwnerName !== ''
  roomCanManage = false
  roomIsOwner = false
  roomOwnerName = ''
  setManageVisible(false)
  if (changed) emitPermissions()
  renderHistoryHint()
}

/* ------------------------------------------------------------------ */
/* History gating — the hint that explains a new member's missing log   */
/* ------------------------------------------------------------------ */

/** The data the hint draws from; also exposed through chat.historyGating(). */
function historyGatingSnapshot() {
  return {
    room: activeRoom,
    gated: Boolean(historyGated && historyHidden > 0),
    hiddenCount: historyGated ? historyHidden : 0,
    dismissed: historyHintDismissed,
  }
}

/**
 * Adopt the Worker's gating answer for the open room.
 *
 * A page (state/open/add) and a socket hello both carry it; any of them may be
 * the first to arrive for a room. The hint itself is only drawn for a plain
 * member: an owner or global admin sees the whole log server-side, and the client
 * hides it for them even if a stale count says otherwise.
 *
 * @param {boolean} gated
 * @param {unknown} hidden
 */
function setHistoryGating(gated, hidden) {
  const count = Math.max(0, Math.floor(Number(hidden) || 0))
  historyGated = gated === true && count > 0
  historyHidden = historyGated ? count : 0
  renderHistoryHint()
}

/**
 * Draw (or remove) the "you joined after these messages" hint.
 *
 * The element is created here rather than in index.html: the web UI files belong
 * to another owner in this round, and the bar is one self-contained node with
 * inline styles. It is inserted as a sibling directly before #msg-list so it sits
 * above the messages without touching the list's scroll maths. Dismissal is per
 * room entry (historyHintDismissed resets on every switch), not a setting.
 */
function renderHistoryHint() {
  if (typeof document === 'undefined') return
  const list = document.getElementById('msg-list')
  if (!list || !list.parentElement) return
  const existing = document.getElementById(HISTORY_HINT_ID)
  const visible = Boolean(
    activeRoom &&
    !botMode &&
    !roomCanManage &&
    !roomIsOwner &&
    historyGated &&
    historyHidden > 0 &&
    !historyHintDismissed,
  )
  if (!visible) {
    if (existing) existing.remove()
    return
  }
  let bar = existing
  if (!bar) {
    bar = document.createElement('div')
    bar.id = HISTORY_HINT_ID
    bar.setAttribute('role', 'status')
    bar.style.cssText = [
      'display:flex',
      'align-items:center',
      'justify-content:space-between',
      'gap:10px',
      'flex:0 0 auto',
      'padding:6px 12px',
      'font:12px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
      'color:#7a5b00',
      'background:#fff7e0',
      'border-bottom:1px solid #f0dcae',
    ].join(';')
    const text = document.createElement('span')
    text.dataset.role = 'history-hint-text'
    text.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = '×'
    close.title = '收起提示'
    close.setAttribute('aria-label', '收起提示')
    close.style.cssText =
      'border:0;background:transparent;color:#7a5b00;font-size:16px;line-height:1;' +
      'cursor:pointer;padding:2px 8px;border-radius:6px;flex:0 0 auto'
    close.addEventListener('click', () => {
      historyHintDismissed = true
      renderHistoryHint()
    })
    bar.append(text, close)
    list.parentElement.insertBefore(bar, list)
  }
  const text = bar.querySelector('[data-role="history-hint-text"]')
  if (text) text.textContent = '你加入前的消息已隐藏（' + historyHidden + ' 条）'
}

/* ------------------------------------------------------------------ */
/* Instant room paint from the per-room page cache                     */
/* ------------------------------------------------------------------ */

/**
 * Paint one room from the cache while its open request is in flight.
 *
 * Only display state is adopted: activeRoom/activeRoomTitle, the cached message
 * page, the sidebar selection and the gating hint. No room token is installed and
 * no socket is opened — those still come from the server's open answer. If the
 * open fails, restoreRoomAfterFailedSwitch() puts the previous room back.
 *
 * @param {string} roomId
 * @returns {boolean} whether anything was painted
 */
function paintCachedRoom(roomId) {
  const cached = roomPageCache.get(roomId)
  if (!cached) return false
  leaveBotMode()
  activeRoom = roomId
  activeRoomTitle = roomTitle(roomId)
  byRemoteName.clear()
  ordered = []
  for (const message of cached.messages) byRemoteName.set(message.remoteName, message)
  sortAndStore()
  hasMore = cached.hasMore === true
  lastSync = cached.serverTime || null
  historySeq = Number(cached.historySeq) || 0
  historyHintDismissed = false
  historyGated = cached.gated === true && Number(cached.hidden) > 0
  historyHidden = historyGated ? Number(cached.hidden) : 0
  setNoRoomOverlay(false)
  setPresence([])
  setCallMembers([])
  emit('room-changed', { room: activeRoom, title: activeRoomTitle })
  emitPermissions()
  emit('messages-loaded', ordered.slice())
  renderHistoryHint()
  renderRooms()
  return true
}

/**
 * Put the previous room back when an open failed after its cache was painted.
 *
 * The room token was never replaced (adoptRoom never ran), so the previous room's
 * session is still usable: the store, powers, sidebar and socket are restored
 * from the cached page and the room is reconnected. With no previous room the
 * pane returns to its no-room state.
 *
 * @param {{room: string, title: string}|null} previous
 */
function restoreRoomAfterFailedSwitch(previous) {
  if (!previous || !previous.room || !session) {
    clearActiveRoom()
    return
  }
  const cached = roomPageCache.get(previous.room)
  activeRoom = previous.room
  activeRoomTitle = previous.title || ''
  byRemoteName.clear()
  ordered = []
  if (cached) {
    for (const message of cached.messages) byRemoteName.set(message.remoteName, message)
    sortAndStore()
    hasMore = cached.hasMore === true
    lastSync = cached.serverTime || null
    historySeq = Number(cached.historySeq) || 0
    historyGated = cached.gated === true && Number(cached.hidden) > 0
    historyHidden = historyGated ? Number(cached.hidden) : 0
  } else {
    hasMore = false
    historySeq = 0
    historyGated = false
    historyHidden = 0
  }
  syncActivePermissions()
  setNoRoomOverlay(false)
  setComposerEnabled(true)
  setPresence([])
  setCallMembers([])
  emit('room-changed', { room: activeRoom, title: activeRoomTitle })
  emitPermissions()
  emit('messages-loaded', ordered.slice())
  renderHistoryHint()
  renderRooms()
  connect()
}

/** Drop the open room and put the chat pane back into its no-room state. */
function clearActiveRoom() {
  activeRoom = ''
  activeRoomTitle = ''
  roomCanManage = false
  roomIsOwner = false
  roomOwnerName = ''
  clearSession()
  closeSocket()
  byRemoteName.clear()
  ordered = []
  hasMore = false
  historySeq = 0
  historyGated = false
  historyHidden = 0
  historyHintDismissed = false
  /* The online list and the voice call belong to the room that is going away. */
  setPresence([])
  setCallMembers([])
  emit('messages-reset', [])
  emit('messages-loaded', [])
  emit('room-changed', null)
  emitPermissions()
  setManageVisible(false)
  setNoRoomOverlay(true)
  setComposerEnabled(false)
  statusText = '还没有房间'
  emit('status', statusText)
  renderRooms()
  renderHistoryHint()
}

/**
 * Adopt one opened room session and load its page of history.
 *
 * The three pieces of state that carry a room are replaced here, in order: the
 * room token, the shim's message store, and the socket. `initial` skips the
 * events that only matter after the renderer has subscribed — the first room is
 * drawn from the chat.state() snapshot instead.
 */
async function adoptRoom(opened, options) {
  const opts = options || {}
  const previewed = opts.previewed === true && activeRoom === opened.room
  /* A direct adopt (the add-room dialog, the boot path) leaves the previous room
     without going through enterRoom's snapshot: remember it here so switching
     back to it later can paint from the cache. */
  if (!previewed && activeRoom && session && activeRoom !== opened.room) rememberActiveRoom()
  leaveBotMode()
  setSession(opened)
  activeRoom = opened.room
  activeRoomTitle = chatTitleOf(opened)
  rememberAnnouncementFromRoom(opened)
  roomCanManage = Boolean(opened.canManage)
  roomIsOwner = Boolean(opened.isOwner)
  roomOwnerName = typeof opened.owner === 'string' ? opened.owner : ''
  /* Per room entry: a hint dismissed in the last room must not silence this
     room's hint, and vice versa. */
  historyHintDismissed = false
  writeLastRoom(account.name, activeRoom)

  setNoRoomOverlay(false)
  setComposerEnabled(true)
  /* The room that was open is gone from this page from here on: its online list
     and call are not this room's. The new hello refills both. */
  setPresence([])
  setCallMembers([])
  emit('room-changed', { room: activeRoom, title: activeRoomTitle })
  emitPermissions()
  /* A different room may have a different attachment picture (the ledger is
     global, but the composer should reflect the room we are actually in). */
  void refreshFilesState(true)
  /* The open that bought this session answers with the room's newest page, so
     the common path draws it without a second request. A server that did not
     seed one (or an old Worker) falls back to GET /api/state. */
  const seeded = pageInOpenResponse(opened)
  const painted = previewed ? roomPageCache.get(activeRoom) : null
  if (seeded && painted && painted.signature === pageSignatureOf(seeded)) {
    /* The cache already drew exactly this page a moment ago (the switch-back
       preview): keep the DOM instead of rebuilding the whole list twice. */
    hasMore = seeded.hasMore === true
    lastSync = seeded.serverTime || lastSync
    setHistoryGating(seeded.historyGated, seeded.hiddenCount)
    emit('synced', lastSync)
    cacheRoomPage(activeRoom, pageSignatureOf(seeded))
  } else {
    /* Drop the previous room's store before the fetch, not after it: if the
       fetch fails, the socket's seed must land in an empty store rather than
       beside the old room's rows. */
    byRemoteName.clear()
    ordered = []
    hasMore = false
    historySeq = 0
    if (!opts.initial) emit('messages-reset', [])
    if (seeded) {
      applyHistoryPage(seeded)
    } else {
      try {
        await loadHistory()
      } catch (err) {
        if (err && err.status === 401) throw err
        emit('error', '加载消息失败：' + (err && err.message ? err.message : err))
        emit('messages-loaded', [])
      }
    }
  }
  connect()
  renderRooms()
}

/** Open one room by id and make it the chat pane's room. */
async function enterRoom(roomId, options) {
  const opts = options || {}
  if (!account || !roomId) return
  if (roomSwitching) return
  if (!opts.force && activeRoom === roomId && session) {
    renderRooms()
    return
  }
  roomSwitching = true
  let previewed = false
  /* The room being left may still have a history fetch in flight; its answer
     must not be applied after the click. */
  roomEpoch += 1
  /* An upload still running for the room being left must stop: its message would
     otherwise land in the room that is being opened. */
  abortCurrentUpload()
  /* Snapshot the room being left while its store is still intact: switching back
     to it can then paint the room before its own open answers. */
  if (activeRoom && session && !botMode) rememberActiveRoom()
  const previous = activeRoom && session ? { room: activeRoom, title: activeRoomTitle } : null
  /* 群管理 belongs to the room that is open. The room being opened has not
     answered yet, so its powers are unknown: hide the control now instead of
     leaving the previous room's owner flag on screen for a normal member's room
     (the race that let a normal member open the dialog mid-switch). */
  clearRoomPowers()
  /* The gating hint belongs to the room that was open; the new room's open answer
     (or its cached page) brings its own. */
  historyGated = false
  historyHidden = 0
  historyHintDismissed = false
  renderHistoryHint()
  try {
    if (!opts.initial) {
      setConnection({ ok: false, message: '正在进入房间…', connected: false })
      /* No message can be sent from the room that is on screen: its session is
         about to be replaced by the open answer. */
      setComposerEnabled(false)
    }
    closeSocket()
    /* Paint the target room from its own last page while the open is in flight.
       This is display state only — the token/socket still come from the answer,
       and a failure restores the previous room below. */
    if (!opts.initial) previewed = paintCachedRoom(roomId)
    const opened = await accountPost('/api/rooms/open', { room: roomId })
    await adoptRoom(opened, Object.assign({}, opts, { previewed }))
  } catch (err) {
    if (previewed) {
      /* The open failed after the preview; the previous room's session was never
         replaced, so put that room back exactly as it was. */
      restoreRoomAfterFailedSwitch(previous)
    } else if (previous) {
      /* The previous room is still on screen; only its socket was closed. */
      connect()
      setComposerEnabled(true)
    }
    throw err
  } finally {
    roomSwitching = false
    workspaceReady = true
    flushBotOpenPending()
  }
}

/**
 * First run after login: reopen the last room, or the first one on the list.
 *
 * A remembered room can be gone — removed from this account in another browser,
 * or deleted in the admin dashboard — and its open then answers 403 or 404. The
 * list is tried in order and the app falls back to the no-room state rather
 * than failing to boot.
 */
async function startRoomWorkspace() {
  const remembered = account ? readLastRoom(account.name) : ''
  /* The remembered room can be opened while the account's list is still loading:
     both requests need only the account token, and the list is not needed to
     open a room by id. That removes one full round trip from every reload. */
  const listPromise = refreshRooms()
  const rememberedOpen = remembered
    ? accountPost('/api/rooms/open', { room: remembered }).then(
        (opened) => ({ opened }),
        (error) => ({ error }),
      )
    : null
  try {
    await listPromise
  } catch (err) {
    if (err && err.status === 401) {
      await reauthenticate('登录已过期，请重新登录。')
      return
    }
    clearActiveRoom()
    setConnection({ ok: false, message: '房间列表加载失败', connected: false })
    emit('error', '房间列表加载失败：' + (err && err.message ? err.message : err))
    return
  }

  /* A user action can finish while this boot is still awaiting the room list or
     the remembered open (for example, creating a room from the add dialog right
     after a refresh restored the session). That explicit choice wins: auto-open
     must never replace a room the user already opened. */
  if (activeRoom !== '') return

  if (rooms.length === 0) {
    clearActiveRoom()
    setConnection({ ok: false, message: '还没有房间', connected: false })
    return
  }

  if (rememberedOpen) {
    const result = await rememberedOpen
    if (activeRoom !== '') return
    if (result.opened) {
      try {
        await adoptRoom(result.opened, { initial: true })
        return
      } catch (err) {
        if (err && err.status === 401) {
          await reauthenticate('登录已过期，请重新登录。')
          return
        }
        /* No longer a member, or the room is gone: fall through to the list. */
      }
    } else if (result.error && result.error.status === 401) {
      await reauthenticate('登录已过期，请重新登录。')
      return
    }
  }

  const order = rooms.slice()
  const preferred = order.findIndex((room) => room.room === remembered)
  if (preferred > 0) order.unshift(order.splice(preferred, 1)[0])

  for (const room of order) {
    if (activeRoom !== '') return
    try {
      await enterRoom(room.room, { initial: true, force: true })
      return
    } catch (err) {
      if (err && err.status === 401) {
        await reauthenticate('登录已过期，请重新登录。')
        return
      }
      /* No longer a member, or the room is gone: try the next one. */
    }
  }
  clearActiveRoom()
  setConnection({ ok: false, message: '房间都打不开了', connected: false })
}

/**
 * The account token expired mid-session: ask for the password again and rebuild
 * the workspace in place. Nothing the page already holds can be reused — the
 * room token came from the old account session — so the list is reloaded and
 * the remembered room reopened.
 */
async function reauthenticate(reason) {
  account = null
  /* The server just rejected the account session, so the fallback copy is dead
     too; the user has to give the password again. */
  removePersistedAccount()
  clearActiveRoom()
  setConnection({ ok: false, message: '登录已过期', connected: false })
  try {
    account = await askForAccount(reason)
  } catch {
    return
  }
  persistAccount(account)
  mountRoomUI()
  await startRoomWorkspace()
}

/** A click on a sidebar row. */
async function handleSelectRoom(roomId) {
  /* A room click is the newer intent: drop a friend-open still queued from the
     boot/room-switch transition. */
  botOpenPending = false
  if (!account || !roomId || roomId === activeRoom) return
  try {
    await enterRoom(roomId)
  } catch (err) {
    if (err && err.status === 401) {
      await reauthenticate('登录已过期，请重新登录。')
      return
    }
    emit('error', err && err.message ? err.message : '进入房间失败')
    /* The list may be stale — the room was removed elsewhere — so refresh it
       and stop offering a row that cannot be opened. */
    try {
      await refreshRooms()
    } catch {
      /* the toast above already told the user what happened */
    }
  }
}

/**
 * 发起私聊: choose a contact or type an exact nickname, create/reopen the
 * one-to-one room, refresh the sidebar and enter it through the ordinary room
 * open. DM isolation and permissions are entirely server-side; this function
 * only drives the dialog and the normal room switch.
 */
async function handleStartDirect() {
  if (!account) return
  await openDirectDialog({
    selfName: account.name,
    loadContacts: () => accountJson('/api/contacts', { method: 'GET' }),
    onStart: async (name) => {
      const opened = await accountPost('/api/dm/open', { name })
      const roomId = opened && typeof opened.room === 'string' ? opened.room : ''
      if (roomId === '') throw new Error('服务器没有返回私聊房间')
      try {
        await refreshRooms()
      } catch (err) {
        if (err && err.status === 401) {
          await reauthenticate('登录已过期，请重新登录。')
          throw new Error('登录已过期，请重新登录。')
        }
        throw err
      }
      botOpenPending = false
      if (activeRoom === roomId && session) {
        renderRooms()
        return opened
      }
      let waited = 0
      while (roomSwitching && waited < 5000) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        waited += 50
      }
      if (roomSwitching) throw new Error('正在切换房间，请稍后重试')
      await enterRoom(roomId)
      return opened
    },
  })
}

/** Publish, edit or clear the open group's announcement as its moderator. */
async function handleEditAnnouncement() {
  if (!activeRoom || !roomCanManage) return
  const roomId = activeRoom
  const current = roomAnnouncements.get(roomId)
  const saved = await openAnnouncementDialog({
    announcement: current && typeof current.text === 'string' ? current.text : '',
    onSave: async (text) => {
      if (activeRoom !== roomId || !session) throw new Error('房间已切换，请重新打开群公告')
      let answer = null
      try {
        answer = await apiJson('/api/room/announcement', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ announcement: text }),
        })
      } catch (err) {
        if (err && err.status === 401) {
          await reauthenticate('登录已过期，请重新登录。')
          throw new Error('登录已过期，请重新登录。')
        }
        throw err
      }
      if (activeRoom === roomId) {
        roomAnnouncements.set(roomId, {
          text: typeof answer.announcement === 'string' ? answer.announcement : '',
          updatedAt: typeof answer.announcementUpdatedAt === 'string' ? answer.announcementUpdatedAt : null,
          updatedBy: typeof answer.announcementUpdatedBy === 'string' ? answer.announcementUpdatedBy : null,
        })
        renderAnnouncement()
      }
      return answer
    },
  })
  if (saved) {
    emit('toast', saved.announcement !== '' ? '群公告已保存' : '群公告已清空')
  }
}

/**
 * Put a freshly opened/added room into the sidebar list immediately.
 *
 * A create/join answer already carries everything the row needs (room id, title,
 * powers). Waiting for GET /api/rooms before the room is drawn put a whole round
 * trip in front of the messages; the list refresh then runs beside the adopt and
 * replaces this optimistic row with the server's ordered one. The optimistic
 * row is appended rather than prepended: joining a room is not message activity
 * and must not jump it to the top.
 *
 * @param {object} opened the /api/rooms/add answer
 */
function adoptOpenedIntoRooms(opened) {
  if (!opened || typeof opened.room !== 'string' || opened.room === '') return
  if (rooms.some((room) => room && room.room === opened.room)) return
  rooms = [
    ...rooms,
    {
      room: opened.room,
      title: typeof opened.title === 'string' ? opened.title : '',
      kind: opened.kind === 'dm' ? 'dm' : 'group',
      peer: typeof opened.peer === 'string' ? opened.peer : '',
      groupNo: Number.isSafeInteger(Number(opened.groupNo)) ? Number(opened.groupNo) : null,
      announcement: typeof opened.announcement === 'string' ? opened.announcement : '',
      announcementUpdatedAt: typeof opened.announcementUpdatedAt === 'string'
        ? opened.announcementUpdatedAt
        : null,
      announcementUpdatedBy: typeof opened.announcementUpdatedBy === 'string'
        ? opened.announcementUpdatedBy
        : null,
      canManage: opened.canManage === true,
      isOwner: opened.isOwner === true,
      owner: typeof opened.owner === 'string' ? opened.owner : '',
      lastActivity: '',
    },
  ]
  renderRooms()
}

/**
 * "New room or join one": one password, and a name that only creation uses.
 * A join that lands on an existing room keeps that room's title, which is what
 * the server answers with; the dialog closing is the signal it worked.
 */
async function handleAddRoom() {
  if (!account) return
  try {
    await openAddRoomDialog({
      onSubmit: async (values) => {
        const payload = { title: values.title, password: values.password }
        if (typeof values.groupNo === 'string' && values.groupNo.trim() !== '') {
          payload.groupNo = values.groupNo.trim()
        }
        if (values.create === true) payload.create = true
        /* 加入方式 only matters when this submission creates a room; the
           server keeps an existing room's owner-set mode. */
        if (values.joinMode === 'approval' || values.joinMode === 'free') {
          payload.joinMode = values.joinMode
        }
        const opened = await accountPost('/api/rooms/add', payload)
        if (opened && opened.pending === true) {
          /* Approval room: the application is recorded, there is no session to
             adopt yet. The dialog's waiting card owns the rest. */
          pendingJoins.set(opened.room, {
            title: typeof opened.title === 'string' ? opened.title : '',
            requestedAt: typeof opened.requestedAt === 'string' ? opened.requestedAt : new Date().toISOString(),
          })
          return opened
        }
        if (opened && opened.alreadyMember === true) {
          /* Already in this room: no operation and no toast; the dialog only
             closes (the approval-waiting path opens the room explicitly). */
          return opened
        }
        /* Draw the room and its page first; the list refresh learns the server's
           lastSeen order in parallel instead of blocking the messages. */
        adoptOpenedIntoRooms(opened)
        const listRefresh = refreshRooms().catch(() => {})
        closeSocket()
        try {
          await adoptRoom(opened, {})
        } finally {
          await listRefresh
        }
        const title = displayTitleOf({ title: opened.title })
        const message = opened.created === true
          ? '已创建房间「' + title + '」'
          : '已加入房间「' + title + '」'
        emit('toast', message)
        statusText = message
        emit('status', statusText)
        return opened
      },
      onOpenRoom: async (roomId) => {
        if (typeof roomId !== 'string' || roomId === '') return
        const opened = await accountPost('/api/rooms/open', { room: roomId })
        adoptOpenedIntoRooms(opened)
        closeSocket()
        await adoptRoom(opened, {})
      },
    })
  } catch (err) {
    emit('error', err && err.message ? err.message : '新建房间失败')
  }
}
/**
 * Remove a room from this account's list.
 *
 * Removing is not deleting: the Worker drops one membership row, and the room's
 * log, its other members and its password all stay. When the removed room is the
 * open one the next visible room takes its place, or the pane goes back to the
 * no-room state if that was the last one.
 */
async function handleRemoveRoom(room) {
  if (!account || !room || typeof room.room !== 'string' || room.room === '') return
  /* BIG群 is mandatory; the server refuses too, but the UI should not even ask
     for a confirmation it cannot honour. */
  if (room.reserved) {
    emit('error', '「BIG群」不能退出')
    return
  }
  const title = displayTitleOf(room)
  const confirmed = room.kind === 'dm'
    ? await confirmDanger({
        title: '移除私聊',
        message:
          '「' +
          title +
          '」会从你的私聊列表消失，聊天记录仍会保留；再次发起私聊或重新打开即可恢复。',
        confirmLabel: '移除',
        danger: true,
      })
    : await confirmRemoveRoom(title)
  if (!confirmed) return

  try {
    await accountPost('/api/rooms/remove', { room: room.room })
  } catch (err) {
    if (err && err.status === 401) {
      await reauthenticate('登录已过期，请重新登录。')
      return
    }
    emit('error', err && err.message ? err.message : '移除房间失败')
    return
  }

  const wasActive = activeRoom === room.room
  if (wasActive) {
    /* Stop drawing the removed room before the list is redrawn: a worker that
       clears the store first cannot show one room's messages under another
       room's name, even for a frame. */
    activeRoom = ''
    activeRoomTitle = ''
    clearSession()
    closeSocket()
    byRemoteName.clear()
    ordered = []
    historySeq = 0
    emit('messages-reset', [])
    emit('messages-loaded', [])
  }
  try {
    await refreshRooms()
  } catch (err) {
    if (err && err.status === 401) {
      await reauthenticate('登录已过期，请重新登录。')
      return
    }
  }
  statusText = '已从列表移除「' + title + '」'
  emit('status', statusText)

  if (!wasActive) return
  const next = rooms[0]
  if (!next) {
    clearActiveRoom()
    setConnection({ ok: false, message: '还没有房间', connected: false })
    return
  }
  try {
    await enterRoom(next.room, { force: true })
  } catch (err) {
    if (err && err.status === 401) {
      await reauthenticate('登录已过期，请重新登录。')
      return
    }
    clearActiveRoom()
    setConnection({ ok: false, message: '进入房间失败', connected: false })
  }
}

/**
 * The open room ended under this page: a member was removed, the owner
 * dissolved it, or another browser did while this one was idle.
 *
 * The room token is dead in every case, so the chat is dropped rather than
 * reconnected. The list is re-read and whatever room remains is opened; with
 * none left the pane goes back to the no-room state. Guarded because the socket
 * close and the HTTP answer can both report the same event.
 */
let handlingRoomGone = false

async function handleRoomGone(message) {
  if (handlingRoomGone) return
  handlingRoomGone = true
  try {
    closeSocket()
    roomEpoch += 1
    session = null
    activeRoom = ''
    activeRoomTitle = ''
    roomCanManage = false
    roomIsOwner = false
    roomOwnerName = ''
    historyGated = false
    historyHidden = 0
    historyHintDismissed = false
    byRemoteName.clear()
    ordered = []
    hasMore = false
    historySeq = 0
    emit('messages-reset', [])
    emit('messages-loaded', [])
    emit('room-changed', null)
    emitPermissions()
    setManageVisible(false)
    setNoRoomOverlay(true)
    setComposerEnabled(false)
    setConnection({ ok: false, message: message || '房间已关闭', connected: false })
    if (message) emit('error', message)
    statusText = message || '还没有房间'
    emit('status', statusText)
    renderRooms()
    try {
      await refreshRooms()
    } catch {
      rooms = []
      renderRooms()
    }
    const next = rooms.find((room) => room && room.room !== '')
    if (next) {
      try {
        await enterRoom(next.room, { force: true })
        return
      } catch {
        /* fall through to the no-room state */
      }
    }
    setNoRoomOverlay(true)
    setComposerEnabled(false)
  } finally {
    handlingRoomGone = false
  }
}

/** Is the open room still in the account's list? */
function activeRoomIsListed() {
  return rooms.some((room) => room && room.room === activeRoom)
}

/**
 * Apply a renamed room to everything that prints its name.
 *
 * A rename is local state plus a server value, and the account's cached list is
 * updated too so a later refresh cannot resurrect the old title.
 */
function applyRoomTitle(title) {
  const clean = typeof title === 'string' ? title.trim() : ''
  if (!clean) return
  activeRoomTitle = clean
  const entry = rooms.find((room) => room && room.room === activeRoom)
  if (entry) entry.title = clean
  renderRooms()
  emit('room-changed', { room: activeRoom, title: clean })
  emitPermissions()
}

/** 群管理: open the manage dialog for the current room. */
async function handleManageRoom() {
  /* A room switch clears canManage and hides the button, but a queued click (or
     a keyboard activation) can still land here after that: refuse unless the
     room that is open right now is a real room this account can manage. The
     server re-checks every mutation, so a stale client grants nothing. */
  if (!account || !activeRoom || !roomCanManage || botMode) return
  const activeEntry = rooms.find((room) => room && room.room === activeRoom) || null
  try {
    openRoomManageDialog({
      title: roomTitle(activeRoom) || activeRoomTitle,
      groupNo: activeEntry && Number.isSafeInteger(Number(activeEntry.groupNo))
        ? Number(activeEntry.groupNo)
        : null,
      /* BIG群 is deployment-owned; the dialog hides rename/dissolve and the
         server refuses both. */
      reserved: Boolean(activeEntry && activeEntry.reserved),
      onLoadMembers: async () => {
        const payload = await apiJson('/api/room/members')
        return Object.assign({ selfName: account.name }, payload)
      },
      onRename: async (title) => {
        if (activeEntry && activeEntry.reserved) throw new Error('「BIG群」不能改名')
        const saved = await apiJson('/api/room/rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title }),
        })
        applyRoomTitle(saved && saved.title ? saved.title : title)
        emit('status', '群名称已修改')
        return saved
      },
      onChangePassword: async (password) => {
        if (activeEntry && activeEntry.reserved) throw new Error('「BIG群」不能修改密码')
        const saved = await apiJson('/api/room/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        })
        emit('status', '群密码已修改')
        return saved
      },
      onAddMember: async (name) => {
        const saved = await apiJson('/api/room/members/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        })
        const addedName = saved && typeof saved.name === 'string' && saved.name !== '' ? saved.name : name
        emit('status', saved && saved.added === true ? '已添加成员「' + addedName + '」' : '「' + addedName + '」已经在房间里了')
        return saved
      },
      onRemoveMember: async (name) => {
        await apiJson('/api/room/members/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        })
        emit('status', '已移除成员「' + name + '」')
      },
      onClear: async () => {
        const result = await apiJson('/api/messages/clear', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        /* The server broadcasts messages-reset to this socket, but clearing the
           local store too keeps the view right if the socket happens to be down. */
        byRemoteName.clear()
        ordered = []
        historySeq = 0
        emit('messages-reset', [])
        emit('messages-loaded', [])
        emit('status', '已清空聊天记录')
        return Number(result && result.removed) || 0
      },
      onDissolve: async () => {
        if (activeEntry && activeEntry.reserved) {
          emit('error', '「BIG群」不能解散')
          return
        }
        if (!session || !activeRoom) return
        try {
          await apiJson('/api/room/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          })
        } catch (err) {
          emit('error', err && err.message ? err.message : '解散房间失败')
          return
        }
        await handleRoomGone('房间已解散')
      },
    })
  } catch (err) {
    emit('error', err && err.message ? err.message : '群管理操作失败')
  }
}

/**
 * Refresh the list when the window comes back into focus.
 *
 * A room added or removed in another browser should appear without a reload, and
 * a room that was removed (or dissolved) while this tab was in the background
 * must not keep being drawn — the server revoked its token, so the pane falls
 * back to another room or the no-room state.
 */
let focusBound = false

function bindFocusRefresh() {
  if (focusBound) return
  focusBound = true
  window.addEventListener('focus', () => {
    if (!account || roomSwitching || handlingRoomGone) return
    refreshRooms()
      .then(() => {
        if (activeRoom && !activeRoomIsListed()) {
          void handleRoomGone('房间已不在你的列表中')
        }
      })
      .catch(() => {
        /* focus is not a place to surface a network hiccup */
      })
  })
}

/**
 * Refresh the room list once a minute while the page is visible.
 *
 * The sidebar's red dot is fed by the index's pending-application count, and
 * nobody in the room where an application was made has a socket event for it.
 * A slow poll is enough to surface the dot (and to pick up a room added from
 * another browser); the list is one account read plus one index read.
 */
let roomListTimer = null
function startRoomListRefresh() {
  if (roomListTimer) return
  roomListTimer = setInterval(() => {
    if (document.hidden || !account || !workspaceReady || roomSwitching || handlingRoomGone) return
    refreshRooms().catch(() => {
      /* a hidden network hiccup is not worth a toast */
    })
  }, 60 * 1000)
}

/**
 * Who you are — one step now.
 *
 * The account is asked for once. Before showing the gate, the browser is given
 * a chance to prove it is already signed in: when the account enabled 刷新页面
 * 保持登录: every login sets an HttpOnly browser-session cookie, and GET
 * /api/auth/restore exchanges it for a fresh in-memory account token without
 * asking for the password again. That is always on now; there is no switch.
 *
 * The account token still lives in memory only; the cookie is HttpOnly and is
 * the server's credential to remember, not something this script reads or stores.
 */
async function ensureAccount() {
  if (account) return

  let restored = await restoreKeptSession()
  if (!restored) {
    /* The keep cookie is gone but this browser may still hold the fallback copy
       of the account token; validate it against the server before using it. */
    restored = await restorePersistedAccount()
  }
  if (restored) {
    account = restored
    persistAccount(account)
    settings.keepSignedIn = true
    /* The renderer treats "no nickname" as first run and opens its settings
       dialog; the account name is the identity every message is compared against,
       so it belongs in settings before anything else. */
    settings.nickname = account.name
    saveSettings()
    mountRoomUI()
    return
  }

  account = await askForAccount('')
  persistAccount(account)
  settings.keepSignedIn = true
  settings.nickname = account.name
  saveSettings()
  mountRoomUI()
}

/**
 * Try the browser-session restore cookie.
 *
 * Resolves to an account object, or null when there is nothing to restore. A
 * 401 is the normal "no cookie / expired / logged out" answer and stays silent;
 * a network failure is also silent so the gate, not an error toast, is what the
 * user sees — the next reload can restore instead.
 */
async function restoreKeptSession() {
  try {
    const response = await fetch('/api/auth/restore', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return null
    const body = await response.json().catch(() => null)
    if (!body || body.ok !== true || typeof body.token !== 'string' || body.keepSignedIn !== true) return null
    return {
      token: body.token,
      name: typeof body.name === 'string' ? body.name : '',
      admin: body.admin === true,
      keepSignedIn: true,
    }
  } catch {
    return null
  }
}

/**
 * Validate the localStorage copy of the account token.
 *
 * Only used when the keep cookie could not restore the session. GET
 * /api/auth/me is the authoritative check — a 401 means the session was revoked
 * or expired (a logout in another tab, a server-side expiry), and then the copy
 * is deleted so the next visit starts cleanly at the gate. A network failure is
 * not a rejection: the copy is kept and the gate is shown, exactly like a failed
 * cookie restore.
 *
 * On success the Worker's keep cookie is re-installed (POST /api/auth/prefs does
 * that for a live account token), so the next reload is back on the normal cookie
 * path instead of this fallback.
 *
 * @returns {Promise<{token: string, name: string, admin: boolean, keepSignedIn: boolean}|null>}
 */
async function restorePersistedAccount() {
  const stored = readPersistedAccount()
  if (!stored) return null
  let body = null
  try {
    const response = await fetch('/api/auth/me', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + stored.token },
    })
    if (response.ok) body = await response.json().catch(() => null)
    else if (response.status === 401) {
      removePersistedAccount()
      return null
    } else return null
  } catch {
    return null
  }
  if (!body || body.ok !== true || typeof body.name !== 'string' || body.name === '') {
    removePersistedAccount()
    return null
  }
  const restored = {
    token: stored.token,
    name: body.name,
    admin: body.admin === true,
    keepSignedIn: true,
  }
  /* Re-establish the cookie path in the background; a refusal is harmless because
     this page already has a working token from the validated copy. */
  void fetch('/api/auth/prefs', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + stored.token },
    body: JSON.stringify({ keepSignedIn: true }),
  }).catch(() => {})
  return restored
}

/** True while a sign-out is in flight, so a double click cannot tear down twice. */
let signingOut = false

/**
 * End this account session and come back to the login gate.
 *
 * The Worker clears both auth cookies on logout (the admin cookie and the
 * 刷新页面保持登录 cookie), so a reload cannot restore the session it just ended.
 */
async function signOut() {
  if (signingOut) return
  signingOut = true
  const token = account ? account.token : ''
  if (token) {
    try {
      await postJson('/api/auth/logout', {}, token)
    } catch {
      /* A dead session is the same as no session for this page. */
    }
  }
  /* The fallback token must not resurrect the session the user just ended; the
     Worker's logout revoked it server-side and this removes the client copy. */
  removePersistedAccount()
  account = null
  clearSession()
  closeSocket()
  window.location.reload()
}

/* ------------------------------------------------------------------ */
/* Account password and cancellation                                   */
/* ------------------------------------------------------------------ */

/** One labelled password row for the account dialogs. */
function accountPasswordInput(autocomplete, placeholder) {
  const input = document.createElement('input')
  input.type = 'password'
  input.autocomplete = autocomplete
  input.placeholder = placeholder
  input.maxLength = 200
  return input
}

/** POST /api/auth/password: change this account's password. */
async function changeAccountPassword(currentPassword, newPassword) {
  if (!account) throw new Error('还没有登录')
  return accountJson('/api/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      currentPassword: String(currentPassword ?? ''),
      newPassword: String(newPassword ?? ''),
    }),
  })
}

/** POST /api/auth/delete: permanently cancel this account. */
async function deleteAccount(password) {
  if (!account) throw new Error('还没有登录')
  return accountJson('/api/auth/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: String(password ?? '') }),
  })
}

/** Tear down the local session after the account no longer exists. */
function finishAccountDeletion() {
  removePersistedAccount()
  account = null
  clearSession()
  closeSocket()
  window.location.reload()
}

let accountDialogOpen = false

/** Common shell: the gate card, a cancel button and a form submit. */
function accountDialogShell(noteText, submitText, submitClass) {
  const { wrap, card } = gateCard(noteText)
  const hint = gateHint(card)
  const actions = document.createElement('div')
  actions.className = 'web-gate-actions'
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'btn btn-ghost'
  cancel.textContent = '取消'
  const submit = document.createElement('button')
  submit.type = 'submit'
  submit.className = 'btn ' + (submitClass || 'btn-primary')
  submit.textContent = submitText
  actions.append(cancel, submit)

  let closed = false
  const onKey = (event) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    close()
  }
  function close() {
    if (closed) return
    closed = true
    accountDialogOpen = false
    document.removeEventListener('keydown', onKey)
    wrap.remove()
  }
  cancel.addEventListener('click', close)
  wrap.addEventListener('click', (event) => {
    if (event.target === wrap) close()
  })
  document.addEventListener('keydown', onKey)
  return { wrap, card, hint, actions, submit, cancel, close, isClosed: () => closed }
}

/** 修改密码 dialog. */
function openAccountPasswordDialog() {
  if (!account || accountDialogOpen) return
  accountDialogOpen = true
  const dialog = accountDialogShell(
    '修改登录密码。修改后，其他浏览器里的登录会自动失效，当前浏览器保持登录。',
    '修改密码',
  )
  const current = accountPasswordInput('current-password', '当前密码')
  const next = accountPasswordInput('new-password', '新密码（6-200 个字符）')
  const again = accountPasswordInput('new-password', '再次输入新密码')
  gateField(dialog.card, '当前密码', current)
  gateField(dialog.card, '新密码', next)
  gateField(dialog.card, '确认新密码', again)
  dialog.card.append(dialog.hint, dialog.actions)
  current.focus()

  dialog.card.addEventListener('submit', async (event) => {
    event.preventDefault()
    dialog.hint.classList.remove('is-error')
    if (!current.value) {
      dialog.hint.textContent = '请输入当前密码。'
      dialog.hint.classList.add('is-error')
      current.focus()
      return
    }
    if (next.value.length < 6 || next.value.length > 200) {
      dialog.hint.textContent = '新密码需为 6-200 个字符。'
      dialog.hint.classList.add('is-error')
      next.focus()
      return
    }
    if (next.value !== again.value) {
      dialog.hint.textContent = '两次输入的新密码不一致。'
      dialog.hint.classList.add('is-error')
      again.focus()
      return
    }
    dialog.submit.disabled = true
    dialog.cancel.disabled = true
    dialog.hint.textContent = '正在修改…'
    try {
      await changeAccountPassword(current.value, next.value)
      if (dialog.isClosed()) return
      dialog.hint.textContent = '密码已修改，其他浏览器需要重新登录。'
      window.setTimeout(() => dialog.close(), 900)
    } catch (err) {
      if (dialog.isClosed()) return
      dialog.hint.textContent = err && err.message ? err.message : '修改密码失败，请重试'
      dialog.hint.classList.add('is-error')
      dialog.submit.disabled = false
      dialog.cancel.disabled = false
      current.select()
    }
  })
}

/** 注销账号 dialog. */
function openAccountDeleteDialog() {
  if (!account || accountDialogOpen) return
  accountDialogOpen = true
  const dialog = accountDialogShell(
    '注销会永久删除账号、你在所有群的成员关系和登录会话，无法恢复。你创建的群会保留，但不再有群主，由总管理员管理。',
    '永久注销',
    'web-account-danger',
  )
  const password = accountPasswordInput('current-password', '当前密码')
  const confirmInput = document.createElement('input')
  confirmInput.type = 'text'
  confirmInput.autocomplete = 'off'
  confirmInput.placeholder = '输入「注销」确认'
  gateField(dialog.card, '当前密码', password)
  gateField(dialog.card, '确认注销', confirmInput)
  dialog.card.append(dialog.hint, dialog.actions)
  password.focus()

  dialog.card.addEventListener('submit', async (event) => {
    event.preventDefault()
    dialog.hint.classList.remove('is-error')
    if (!password.value) {
      dialog.hint.textContent = '请输入当前密码。'
      dialog.hint.classList.add('is-error')
      password.focus()
      return
    }
    if (confirmInput.value.trim() !== '注销') {
      dialog.hint.textContent = '请输入「注销」两个字以确认。'
      dialog.hint.classList.add('is-error')
      confirmInput.focus()
      return
    }
    dialog.submit.disabled = true
    dialog.cancel.disabled = true
    dialog.hint.textContent = '正在注销…'
    try {
      await deleteAccount(password.value)
      if (dialog.isClosed()) return
      dialog.hint.textContent = '账号已注销，正在返回登录…'
      window.setTimeout(() => finishAccountDeletion(), 700)
    } catch (err) {
      if (dialog.isClosed()) return
      dialog.hint.textContent = err && err.message ? err.message : '注销失败，请重试'
      dialog.hint.classList.add('is-error')
      dialog.submit.disabled = false
      dialog.cancel.disabled = false
      password.select()
    }
  })
}

/* ------------------------------------------------------------------ */
/* Turnstile — the site-wide human check on the account gate            */
/* ------------------------------------------------------------------ */

const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

/**
 * How long the full-screen gate waits before showing a "still verifying" hint
 * and a retry button. A real interactive challenge can take a while on a phone;
 * the gate must not be mistaken for a broken page.
 */
const TURNSTILE_GATE_HINT_MS = 15000

/**
 * Hard ceiling for the full-screen gate.
 *
 * The old 10 s ceiling was shorter than an interactive challenge: the gate
 * disappeared mid-verification and the login card immediately rendered a second
 * widget, which read as "登录界面需要第二次人机验证". The gate now waits a full
 * minute; if it really cannot finish, it takes its widget off screen before the
 * login card can render the single remaining attempt (never two live widgets).
 */
const TURNSTILE_GATE_TIMEOUT_MS = 60000

/** GET /api/config once; a failure is an empty config (no widget). */
let publicConfigPromise = null
function loadPublicConfig() {
  if (!publicConfigPromise) {
    publicConfigPromise = (async () => {
      try {
        const response = await fetch('/api/config', { headers: { Accept: 'application/json' } })
        if (!response.ok) return { turnstileSiteKey: '' }
        const body = await response.json().catch(() => null)
        return {
          turnstileSiteKey:
            body && typeof body.turnstileSiteKey === 'string' ? body.turnstileSiteKey : '',
          /* The Worker's own, signed proof that this browser solved a challenge
             in the last few minutes (an HttpOnly cookie the page cannot read).
             The gate and the login card use it instead of showing a second
             challenge. */
          humanVerified: body && body.humanVerified === true,
        }
      } catch {
        return { turnstileSiteKey: '' }
      }
    })()
  }
  return publicConfigPromise
}

/** Load the Turnstile script once; resolves true when window.turnstile exists. */
let turnstileScriptPromise = null
function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(true)
  if (turnstileScriptPromise) return turnstileScriptPromise
  turnstileScriptPromise = new Promise((resolve) => {
    const script = document.createElement('script')
    script.src = TURNSTILE_SCRIPT
    script.async = true
    script.defer = true
    script.onload = () => resolve(Boolean(window.turnstile))
    script.onerror = () => resolve(false)
    document.head.append(script)
  })
  return turnstileScriptPromise
}

/**
 * The one site-wide Turnstile token for this page load.
 *
 * The boot gate solves the challenge once when the site is opened. The token
 * is then reused by the login card, so a fresh visit needs exactly one
 * verification instead of one for the gate and another for the form.
 *
 * `human` is the server's answer to a different question: this browser already
 * solved a challenge and still holds the Worker's signed, short-lived
 * human-proof cookie. With it the gate is skipped, a failed password or a taken
 * nickname does not need a new widget, and the login request may go out without
 * a token at all.
 */
const turnstileState = { token: '', widget: null, human: false }

/**
 * Drop the static first-paint card in web/index.html.
 *
 * It says "正在载入…" while app.js loads. As soon as this module knows
 * whether a widget is needed — or renders the real gate — the placeholder has
 * done its job and must not paint behind the real card.
 */
function removeBootGate() {
  const placeholder = document.getElementById('web-boot-gate')
  if (placeholder) placeholder.remove()
}

/**
 * Run the opening human check before the app itself is installed.
 *
 * boot.js awaits this before calling installShim() or importing the renderer,
 * so an unverified visitor sees the verification card and not the chat
 * interface. The shim's own bootstrap calls requireTurnstileGate() later; the
 * shared promise keeps that from opening a second gate or a second widget.
 */
let humanGateDone = false
let humanGatePromise = null
export async function preloadHumanGate() {
  if (humanGatePromise) return humanGatePromise
  humanGatePromise = (async () => {
    try {
      await solveTurnstileGate()
    } catch (err) {
      /* A broken gate must not brick the page: the login card still carries its
         own challenge and will ask for one if this one could not finish. */
      console.warn('[tcpchat] opening human check failed', err)
    } finally {
      humanGateDone = true
    }
  })()
  return humanGatePromise
}

/**
 * Full-screen human-verification gate shown on every site open.
 *
 * When the server has Turnstile configured this renders the widget over the
 * whole page and resolves with the token only after it has been solved. With
 * no site key (no secret, or the caller's IP is exempt) it resolves '' and the
 * app proceeds without a challenge.
 */
async function solveTurnstileGate() {
  const config = await loadPublicConfig()
  const siteKey = config.turnstileSiteKey
  /*
   * This browser solved a challenge on this deployment only minutes ago: the
   * Worker's signed cookie is still live, so a page open (a reload, a return
   * from another tab, a fresh tab that shares the cookie) must not ask again.
   * The login/register request carries the cookie; `human` tells the login card
   * that no widget is needed either.
   */
  if (config.humanVerified) {
    turnstileState.human = true
    removeBootGate()
    return ''
  }
  if (!siteKey) {
    removeBootGate()
    return ''
  }

  const scriptReady = await Promise.race([
    loadTurnstileScript(),
    new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
  ])

  /* The static card is only the loading placeholder; the real gate replaces it
     with the same card shape plus the widget. */
  removeBootGate()
  const { wrap, card } = gateCard('请先完成人机验证，再进入聊天。')
  const turnstileBox = document.createElement('div')
  turnstileBox.className = 'web-turnstile'
  card.append(turnstileBox)

  const hint = gateHint(card)

  return new Promise((resolve) => {
    if (!scriptReady || !window.turnstile) {
      hint.textContent = '人机验证加载失败，请刷新页面重试。'
      resolve('')
      return
    }

    let widget = null
    let settled = false
    let hintTimer = null
    let timeoutTimer = null

    /* A retry on the same gate: resetting the widget keeps exactly one
       challenge on screen. It never opens a second widget or falls through to
       the login card while the first one can still answer. */
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'btn btn-ghost'
    retry.textContent = '重新验证'
    retry.hidden = true
    retry.addEventListener('click', () => {
      if (settled || widget === null || !window.turnstile) return
      try {
        window.turnstile.reset(widget)
      } catch {
        /* the next render would be a second widget; refresh is the fallback */
      }
      hint.textContent = ''
      retry.hidden = true
    })
    card.append(retry)

    function finish(value) {
      if (settled) return
      settled = true
      if (hintTimer) clearTimeout(hintTimer)
      if (timeoutTimer) clearTimeout(timeoutTimer)
      /* Take the gate (and its widget element) off screen. Deliberately no
         turnstile.remove() here: the blocked-key widget throws asynchronously
         when removed mid-challenge, and the settled guard above already makes
         every late callback harmless. The login card can only render once this
         card is gone, so the user never sees two widgets at once. */
      widget = null
      turnstileState.widget = null
      wrap.remove()
      resolve(value)
    }

    /* A real interactive challenge can take longer than the old 10 s ceiling.
       Show a hint and a same-widget retry instead of letting the login card
       render a second challenge while this one is still alive. */
    hintTimer = setTimeout(() => {
      if (settled) return
      hint.textContent = '人机验证还在进行，请完成上方验证；如果长时间没有反应，可以点「重新验证」或刷新页面。'
      retry.hidden = false
    }, TURNSTILE_GATE_HINT_MS)
    timeoutTimer = setTimeout(() => {
      if (settled) return
      turnstileState.token = ''
      finish('')
    }, TURNSTILE_GATE_TIMEOUT_MS)

    try {
      widget = window.turnstile.render(turnstileBox, {
        sitekey: siteKey,
        action: 'login',
        size: 'flexible',
        theme: 'auto',
        callback: (token) => {
          if (settled) return
          const value = String(token || '')
          if (!value) return
          turnstileState.token = value
          turnstileState.widget = widget
          finish(value)
        },
        'expired-callback': () => {
          if (settled) return
          turnstileState.token = ''
          hint.textContent = '人机验证已过期，请重新完成。'
          retry.hidden = false
        },
        'error-callback': (code) => {
          if (settled) return
          turnstileState.token = ''
          console.warn('[tcpchat] turnstile gate error', code)
          finish('')
        },
      })
    } catch {
      finish('')
    }
  })
}

/**
 * Run the site-open gate before anything else, if Turnstile is configured.
 */
async function requireTurnstileGate() {
  if (humanGateDone) return
  await preloadHumanGate()
}

/** The scaffolding both steps share: the wrapper, the card and the note. */
function gateCard(noteText) {  const wrap = document.createElement('div')
  wrap.className = 'web-gate'

  const card = document.createElement('form')
  card.className = 'web-gate-card'

  const title = document.createElement('h1')
  title.textContent = 'TCP Chat'
  card.append(title)

  const note = document.createElement('p')
  note.className = 'web-gate-note'
  note.textContent = noteText
  card.append(note)

  wrap.append(card)
  document.body.append(wrap)
  return { wrap, card }
}

/** One labelled input inside a gate card. */
function gateField(card, labelText, input) {
  const label = document.createElement('label')
  label.textContent = labelText
  label.append(input)
  card.append(label)
}

/** The line under the button that carries the error. */
function gateHint(card) {
  const hint = document.createElement('p')
  hint.className = 'web-gate-hint'
  card.append(hint)
  return hint
}

/**
 * Login or register. Resolves to the account session.
 *
 * When the server has Turnstile configured (GET /api/config answers a site key)
 * the card also carries the challenge widget, and no credentials are sent until
 * it has issued a token. The server verifies that token again; this form is the
 * entry point, not the authority. Without a site key the card is exactly the old
 * nickname + password form, which is what local development and the regression
 * suites use.
 */
async function askForAccount(reason) {
  const config = await loadPublicConfig()
  const siteKey = config.turnstileSiteKey
  /* Do not let a slow or unreachable challenge domain hide the login form
     forever: wait a bounded time, then show the card with an honest error. A
     browser that already carries the Worker's human-proof cookie needs no
     widget, so it does not wait for the challenge script at all; the script is
     fetched on demand if that proof later turns out to be gone. */
  const scriptReady = siteKey && !turnstileState.human
    ? await Promise.race([
        loadTurnstileScript(),
        new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
      ])
    : true

  return new Promise((resolve) => {
    const { wrap, card } = gateCard(
      reason || '每次打开都要登录。没有账号就先注册：一个昵称，一个密码。',
    )

    let mode = 'login'
    const tabs = document.createElement('div')
    tabs.className = 'web-gate-tabs'
    const loginTab = document.createElement('button')
    loginTab.type = 'button'
    loginTab.textContent = '登录'
    const registerTab = document.createElement('button')
    registerTab.type = 'button'
    registerTab.textContent = '注册'
    tabs.append(loginTab, registerTab)
    card.append(tabs)

    const nickInput = document.createElement('input')
    nickInput.type = 'text'
    nickInput.autocomplete = 'username'
    nickInput.placeholder = '别人看到的名字'
    gateField(card, '昵称', nickInput)

    const passwordInput = document.createElement('input')
    passwordInput.type = 'password'
    passwordInput.autocomplete = 'current-password'
    passwordInput.placeholder = '账号密码'
    gateField(card, '密码', passwordInput)

    /* The human check sits between the password and the button, so the form
       reads: who, secret, prove you are a person, submit.

       The site-open gate already solved the challenge once, so its token is
       reused here and no second widget is rendered. A browser that solved a
       challenge in the last few minutes (the Worker's signed human-proof
       cookie) needs no widget at all. Only when neither proof exists — a
       re-login after the window, or a challenge that failed — does this card
       render one. */
    const sharedToken = turnstileState.token || ''
    let turnstileToken = sharedToken
    let turnstileWidget = null
    /* The server has already accepted a human check from this browser. The
       cookie is HttpOnly, so this flag is how the card knows a tokenless
       request is allowed (and that a credentials failure must not turn into a
       second challenge). */
    let humanPassed = turnstileState.human === true
    const turnstileBox = document.createElement('div')
    turnstileBox.className = 'web-turnstile'
    /* The box is always in the card when Turnstile is configured. It stays
       hidden (`:empty`) until a widget is really needed: a shared token or the
       human-proof cookie covers this card, and a widget nobody has to solve is
       worse than no widget. */
    if (siteKey) card.append(turnstileBox)

    const button = document.createElement('button')
    button.type = 'submit'
    card.append(button)

    const hint = gateHint(card)

    /** Render the card's widget once; returns it (or null when unavailable). */
    const renderLoginWidget = () => {
      if (!siteKey || turnstileWidget !== null || !window.turnstile) return turnstileWidget
      try {
        turnstileWidget = window.turnstile.render(turnstileBox, {
          sitekey: siteKey,
          action: 'login',
          /* flexible: fill a narrow phone card instead of clipping 300px wide. */
          size: 'flexible',
          theme: 'auto',
          callback: (token) => {
            const value = String(token || '')
            turnstileToken = value
            turnstileState.token = value
          },
          'expired-callback': () => {
            turnstileToken = ''
            turnstileState.token = ''
          },
          'error-callback': () => {
            turnstileToken = ''
            turnstileState.token = ''
          },
        })
      } catch {
        turnstileWidget = null
      }
      return turnstileWidget
    }
    if (siteKey && !sharedToken && !humanPassed && scriptReady) renderLoginWidget()

    /*
     * Render a fresh login widget when it is really needed (a rejected shared
     * token, an expired human cookie, a challenge that failed).
     *
     * The script is loaded here on demand rather than up front: a browser that
     * arrives with a live human-proof cookie has no widget to solve, so making
     * it wait for challenges.cloudflare.com before the login form appears would
     * be a cost with no purpose. If the cookie turns out to have expired, this
     * is where the one widget is fetched and rendered.
     */
    let widgetLoad = null
    const ensureLoginWidget = () => {
      if (turnstileWidget !== null) return Promise.resolve(turnstileWidget)
      if (window.turnstile) {
        renderLoginWidget()
        return Promise.resolve(turnstileWidget)
      }
      if (!siteKey) return Promise.resolve(null)
      if (!widgetLoad) {
        widgetLoad = Promise.race([
          loadTurnstileScript(),
          new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
        ]).then((ready) => (ready ? renderLoginWidget() : null))
      }
      return widgetLoad
    }
    /* Tokens are single use: only a failed challenge must start a fresh widget.
       A failed password or registration is not a failed challenge. */
    const resetTurnstile = () => {
      turnstileToken = ''
      if (turnstileWidget === null || !window.turnstile) return
      try {
        window.turnstile.reset(turnstileWidget)
      } catch {
        /* The widget is gone; the next attempt will surface the failure. */
      }
    }

    const paint = () => {
      loginTab.classList.toggle('is-active', mode === 'login')
      registerTab.classList.toggle('is-active', mode === 'register')
      button.textContent = mode === 'login' ? '登录' : '注册'
      hint.textContent = ''
    }
    loginTab.addEventListener('click', () => {
      mode = 'login'
      paint()
      nickInput.focus()
    })
    registerTab.addEventListener('click', () => {
      mode = 'register'
      paint()
      nickInput.focus()
    })
    paint()
    nickInput.focus()

    card.addEventListener('submit', async (event) => {
      event.preventDefault()
      const name = nickInput.value.trim()
      const password = passwordInput.value
      if (!name) {
        hint.textContent = '先填一个昵称。'
        nickInput.focus()
        return
      }
      if (!password) {
        hint.textContent = '再填密码。'
        passwordInput.focus()
        return
      }
      if (siteKey && turnstileToken === '' && !humanPassed) {
        await ensureLoginWidget()
        if (turnstileWidget === null) {
          hint.textContent = '人机验证加载失败，请刷新页面重试。'
          return
        }
        hint.textContent = '请先完成人机验证。'
        return
      }
      button.disabled = true
      hint.textContent = mode === 'login' ? '正在登录…' : '正在注册…'
      try {
        const account = await authRequest(mode, name, password, turnstileToken)
        wrap.remove()
        resolve(account)
      } catch (err) {
        const message = err && err.message ? err.message : '失败，请重试'
        const status = Number(err && err.status) || 0
        const code = err && typeof err.code === 'string' ? err.code : ''
        if (/人机验证/.test(message)) {
          /* The challenge itself was missing, expired or rejected: drop every
             copy of it and show one fresh widget. */
          humanPassed = false
          turnstileState.human = false
          turnstileState.token = ''
          resetTurnstile()
          void ensureLoginWidget()
        } else if (status >= 400 && code !== 'seewo_device' && code !== 'invalid_input') {
          /* The Worker answered the credentials/limit step, which means its
             siteverify step already passed and it installed the signed
             human-proof cookie on this response. The token itself is now
             spent, so drop it; the retry goes through the cookie instead of a
             second human check. seewo_'s device refusal and an invalid
             nickname/password shape are answered before Turnstile, so that
             token is still unused and is kept. */
          humanPassed = true
          turnstileState.human = true
          turnstileState.token = ''
          turnstileToken = ''
        }
        hint.textContent = message
        passwordInput.select()
      } finally {
        button.disabled = false
      }
    })
  })
}

/* ------------------------------------------------------------------ */
/* Zoom — the page's own scale, since there is no webContents to zoom   */
/* ------------------------------------------------------------------ */

/**
 * Apply the interface zoom.
 *
 * CSS `zoom` scales layout but not viewport units, and scaling <body> therefore
 * made the page unfixable: #app (100dvh) painted 1296px tall in a 900px window
 * at 144%, so the composer sat off-screen; fixed dialogs were scaled but still
 * laid out against the viewport and got clipped; context menus were positioned
 * in scaled coordinates and landed outside the window. Zooming only the shell
 * (#app) with its width/height divided by the same factor (see web.css) keeps
 * the app exactly one window big at every level, while dialogs, menus and
 * toasts stay outside it at normal size and always fit.
 */
function applyZoom(level) {
  const clamped = Math.max(-3, Math.min(3, Number(level) || 0))
  const factor = Math.pow(1.2, clamped)
  document.documentElement.style.setProperty('--web-zoom', String(factor))
  const app = document.getElementById('app')
  if (app) app.style.zoom = factor === 1 ? '' : String(factor)
  /* A zoom left on <body> by an older build must not scale this one twice. */
  if (document.body.style.zoom) document.body.style.zoom = ''
}

function pickFile(accept, multiple) {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept || ''
    input.multiple = Boolean(multiple)
    input.style.position = 'fixed'
    input.style.left = '-10000px'
    document.body.append(input)
    input.addEventListener('change', () => {
      const files = Array.from(input.files || [])
      input.remove()
      resolve(files)
    })
    input.addEventListener('cancel', () => {
      input.remove()
      resolve([])
    })
    input.click()
  })
}

/* ------------------------------------------------------------------ */
/* The bridge itself                                                   */
/* ------------------------------------------------------------------ */

const EVENTS = [
  'message-added',
  'message-removed',
  'messages-reset',
  'messages-loaded',
  'room-changed',
  'permissions-changed',
  'presence',
  'call-state',
  'call-signal',
  'files-state',
  'toast',
  'status',
  'synced',
  'error',
  'diag',
  'connection',
  'settings-changed',
  'glass-state',
  'glass-luma',
  'window-state',
  'account-ready',
]

const NO_GLASS = {
  enabled: false,
  requested: false,
  supported: false,
  reason: 'web build: no native panel',
  mode: 'off',
}

function snapshot() {
  return {
    settings: settingsSnapshot(),
    messages: botMode ? botHistory.slice() : ordered.slice(),
    connection,
    status: statusText,
    stats: Object.assign({}, stats, { statusText }),
    glass: NO_GLASS,
    files: filesState,
    presence: botMode ? [] : presenceMembers.slice(),
    call: botMode ? [] : callMembers.slice(),
    hasMore: botMode ? false : hasMore,
    serverTime: lastSync,
    /* Additive: the new-member history gating state of the open room, so a host
       or a test can read it from the first snapshot without scraping the hint. */
    historyGated: botMode ? false : Boolean(historyGated && historyHidden > 0),
    hiddenCount: botMode ? 0 : historyGated ? historyHidden : 0,
  }
}

const api = {
  versions: {
    app: '26.1-web',
    electron: '—',
    chrome: navigator.userAgent.replace(/^Mozilla\/[\d.]+ /, ''),
    node: '—',
  },

  settings: {
    get: async () => settingsSnapshot(),
    update: async (patch) => {
      const next = patch && typeof patch === 'object' ? patch : {}
      const notifyWasOn = Boolean(settings.notifyOnMessage)

      /*
       * 刷新页面保持登录 is no longer a setting: the Worker installs the
       * browser-session restore cookie on every login/register and there is no
       * way (or need) to turn it off client-side, so a patch value is ignored
       * and the cached flag stays true.
       */
      const local = Object.assign({}, next)
      delete local.keepSignedIn
      settings.keepSignedIn = true
      for (const key of Object.keys(local)) {
        if (local[key] !== undefined) settings[key] = local[key]
      }
      /* Only the DeepSeek official site set exists now; an old client (or a
         reloaded settings object) may still send uiStyle, but the store keeps
         the one value the renderer applies. */
      settings.uiStyle = 'site'
      saveSettings()
      applyZoom(Number(settings.zoomLevel) || 0)
      const snap = settingsSnapshot()
      emit('settings-changed', snap)
      /* Switching notifications on in the settings dialog is an explicit yes:
         ask the browser on the user's behalf a beat after that dialog closes,
         even if this tab dismissed the boot-time prompt earlier. */
      if (!notifyWasOn && settings.notifyOnMessage) scheduleNotificationPrompt(true, 400)
      return snap
    },
    test: async () => {
      try {
        const health = await apiJson('/api/health')
        return { ok: true, message: '连接正常，服务器上有 ' + health.messages + ' 条消息' }
      } catch (err) {
        return { ok: false, message: err && err.message ? err.message : String(err) }
      }
    },
  },

  /**
   * The signed-in account and its profile.
   *
   * `profile`/`setAvatar` are the account-token routes the avatar feature uses;
   * `contacts` is the co-member directory (names + pictures + shared rooms) that
   * lets the page paint other people's avatars. All three go through accountJson,
   * so a room token can never reach them.
   */
  account: {
    current: () => (account ? { name: account.name, admin: Boolean(account.admin) } : null),
    profile: async () => {
      if (!account) throw new Error('还没有登录')
      return accountJson('/api/auth/profile', { method: 'GET' })
    },
    setAvatar: async (avatar) => {
      if (!account) throw new Error('还没有登录')
      return accountPost('/api/auth/profile', { avatar: String(avatar == null ? '' : avatar) })
    },
    contacts: async () => {
      if (!account) throw new Error('还没有登录')
      return accountJson('/api/contacts', { method: 'GET' })
    },
    /* The account's own security actions: the footer dialogs use these, and they
       are exposed so a test or a host can call them directly. changePassword
       proves the old password and revokes every other browser session; delete
       removes the account and its memberships. */
    changePassword: (currentPassword, newPassword) =>
      changeAccountPassword(currentPassword, newPassword),
    delete: (password) => deleteAccount(password),
  },

  /**
   * Room create/join and the approval-join surface.
   *
   * The account-token half (add / joinStatus / cancelJoin) is what a page without
   * a room session can call; the room-token half (joinRequests / decideJoin /
   * joinMode / setJoinMode) is moderator-only and is answered by the open room's
   * session, exactly like the other 群管理 calls. An approval room's `add`
   * answers { pending: true } instead of a session and nothing here adopts it.
   */
  rooms: {
    /**
     * Create or join a room by password.
     * @param {{password: string, title?: string, joinMode?: 'free'|'approval'}} values
     */
    add: async (values) => {
      if (!account) throw new Error('还没有登录')
      const payload = {
        password: String((values && values.password) || ''),
        title: String((values && values.title) || ''),
      }
      if (values && (values.joinMode === 'approval' || values.joinMode === 'free')) {
        payload.joinMode = values.joinMode
      }
      const answer = await accountPost('/api/rooms/add', payload)
      if (answer && answer.pending === true) {
        pendingJoins.set(answer.room, {
          title: typeof answer.title === 'string' ? answer.title : '',
          requestedAt: typeof answer.requestedAt === 'string' ? answer.requestedAt : new Date().toISOString(),
        })
      }
      return answer
    },
    /** GET /api/rooms/join-status?room=…: this account's own application state. */
    joinStatus: async (room) => {
      if (!account) throw new Error('还没有登录')
      if (typeof room !== 'string' || room === '') throw new Error('房间无效')
      const answer = await accountJson('/api/rooms/join-status?room=' + encodeURIComponent(room), { method: 'GET' })
      if (answer.member === true) pendingJoins.delete(room)
      const request = answer.request && typeof answer.request === 'object' ? answer.request : null
      if (request && request.state === 'pending') {
        pendingJoins.set(room, {
          title: typeof answer.title === 'string' ? answer.title : '',
          requestedAt: typeof request.requestedAt === 'string' ? request.requestedAt : '',
        })
      } else if (!request) {
        pendingJoins.delete(room)
      }
      return Object.assign({}, answer, { request })
    },
    /** POST /api/rooms/join-status/cancel: withdraw this account's application. */
    cancelJoin: async (room) => {
      if (!account) throw new Error('还没有登录')
      if (typeof room !== 'string' || room === '') throw new Error('房间无效')
      const answer = await accountPost('/api/rooms/join-status/cancel', { room })
      pendingJoins.delete(room)
      return answer
    },
    /**
     * The applications this page knows about (submitted or fetched), for a UI
     * that wants to show "waiting for approval" rows without a server call.
     */
    pending: async () => Array.from(pendingJoins, ([room, entry]) => Object.assign({ room }, entry)),
    /**
     * GET /api/room/join-requests: the open room's join applications.
     * @param {{all?: boolean}} [options]
     */
    joinRequests: async (options) => {
      const all = Boolean(options && options.all === true)
      const answer = await apiJson('/api/room/join-requests' + (all ? '?state=all' : ''))
      return Object.assign({}, answer, {
        requests: Array.isArray(answer.requests) ? answer.requests : [],
        joinMode: answer.joinMode === 'approval' ? 'approval' : 'free',
      })
    },
    /** POST /api/room/join-requests/decide { name, approve }. */
    decideJoin: async (name, approve) => {
      const answer = await apiJson('/api/room/join-requests/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: String(name || ''), approve: approve === true }),
      })
      /* The decision changes the room's pending count: refresh the sidebar so
         its red dot clears (or stays) without waiting for the next poll. */
      void refreshRooms().catch(() => {})
      return Object.assign({}, answer, { request: answer.request || null })
    },
    /** GET /api/room/join-mode: the open room's join mode. */
    joinMode: async () => {
      const answer = await apiJson('/api/room/join-mode')
      return Object.assign({}, answer, { joinMode: answer.joinMode === 'approval' ? 'approval' : 'free' })
    },
    /**
     * POST /api/room/join-mode { mode }; switching to free admits every pending
     * applicant, which the answer counts in approvedCount.
     * @param {'free'|'approval'} mode
     */
    setJoinMode: async (mode) => {
      const answer = await apiJson('/api/room/join-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: mode === 'approval' ? 'approval' : 'free' }),
      })
      /* Switching to free auto-approves every pending application, so the
         sidebar's count is stale either way; pick up the new list. */
      void refreshRooms().catch(() => {})
      return Object.assign({}, answer, {
        joinMode: answer.joinMode === 'approval' ? 'approval' : 'free',
        approvedCount: Number(answer.approvedCount) || 0,
      })
    },
    /**
     * POST /api/room/password { password }: replace the open room's join
     * password. The caller must be its owner or a global admin; existing members
     * keep their seats.
     * @param {string} password
     */
    setPassword: async (password) => {
      if (!activeRoom || !session) throw new Error('还没有打开房间')
      return apiJson('/api/room/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: String(password || '') }),
      })
    },
  },
  chat: {
    state: async () => {
      if (!booted) booted = bootstrap()
      await booted
      /* One status read on boot, so the composer knows before the first click
         whether files are paused. It is cheap, and a failure leaves the default
         (enabled) in place. */
      if (session) await refreshFilesState(true)
      return snapshot()
    },
    /** What the open room lets this account do; see permissionsSnapshot(). */
    permissions: async () => permissionsSnapshot(),
    /**
     * The open room's new-member history gating, as the Worker last reported it.
     * Additive: the page draws its own hint from this state; a test or the admin
     * surface can read it directly.
     */
    historyGating: async () => historyGatingSnapshot(),
    /**
     * The names of the open room's members, for the @mention picker.
     *
     * Every member may mention every other member (and 所有人), so this uses
     * the names-only /api/room/mention-members route. The full
     * /api/room/members payload stays a moderator route for 群管理.
     */
    members: async () => {
      if (!activeRoom) return []
      try {
        const payload = await apiJson('/api/room/mention-members')
        return Array.isArray(payload?.members) ? payload.members.map((name) => String(name)) : []
      } catch {
        return []
      }
    },
    /** Who is online in the open room, as last pushed by the room socket. */
    presence: async () => (botMode ? [] : presenceMembers.slice()),
    /** Who is in the open room's voice call, ordered by join time. */
    callMembers: async () => (botMode ? [] : callMembers.slice()),
    /** Join (or start) the room's voice call; media itself is peer to peer. */
    callJoin: () => sendSocketFrame({ type: 'call-join' }),
    /** Leave the room's voice call. */
    callLeave: () => sendSocketFrame({ type: 'call-leave' }),
    /** Publish this participant's microphone state for everybody's UI. */
    callMute: (muted) => sendSocketFrame({ type: 'call-mute', muted: muted === true }),
    /** Publish this participant's camera state for everybody's UI. */
    callCamera: (enabled) => sendSocketFrame({ type: 'call-camera', enabled: enabled === true }),
    /**
     * Relay one WebRTC offer / answer / ICE candidate to another participant.
     * The room object only forwards it to that account's sockets.
     */
    callSignal: (to, data) => sendSocketFrame({ type: 'call-signal', to: String(to || ''), data: data || {} }),
    /**
     * Raise one system notification on the host's behalf.
     *
     * The call UI uses it when a call starts while the page is in the background;
     * it goes through the same constructor/worker path as message notifications,
     * so it also works on Safari and iOS. A visible page is left to the in-page
     * UI and gets no OS notification.
     */
    notify: async (payload) => {
      if (botMode) return { ok: false }
      if (!document.hidden) return { ok: false, skipped: 'visible' }
      if (!('Notification' in window) || Notification.permission !== 'granted') {
        return { ok: false, skipped: 'permission' }
      }
      const title = String((payload && payload.title) || 'TCP Chat')
      const body = String((payload && payload.body) || '')
      const shown = showSystemNotification(title, { body, icon: './assets/icon.png', data: { url: location.href } })
      return { ok: shown, title, body }
    },
    reconnect: async () => {
      if (socket) {
        try {
          socket.close()
        } catch {
          /* already gone */
        }
        socket = null
      }
      reconnectDelay = 1000
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      connect()
      return { ok: true }
    },
    sendText: async (text, quote) => {
      if (botMode) return { ok: true, message: sendBotText(text, quote) }
      try {
        return await postMessage(text, quote, null, { expectedEpoch: roomEpoch })
      } catch (err) {
        /* The composer reads { ok, error } and shows the toast itself; a throw
           here would only become an unhandled rejection with a dead button. */
        if (err && err.name === 'AbortError') return { ok: false, canceled: true, error: '已取消发送' }
        return { ok: false, error: err && err.message ? err.message : '发送失败' }
      }
    },
    /**
     * Forwarding: list the account's rooms for the picker, then copy one stored
     * message into the chosen rooms. Both are capability-checked by the renderer
     * before it shows "转发" in the message menu.
     */
    forwardTargets: () => forwardTargets(),
    forwardMessage: (remoteName, roomIds, onProgress) =>
      forwardMessage(remoteName, roomIds, onProgress),
    sendFiles: (files, kind, durationMs, onProgress) =>
      botMode
        ? Promise.resolve({ results: [{ ok: false, error: BOT_ONLY_TEXT }] })
        : sendFiles(files, kind, durationMs, onProgress),
    /**
     * Cancel the file upload in flight (the composer's 取消 button calls this,
     * directly or through its cancelSend hook). The upload flow aborts its
     * request, aborts the multipart upload and deletes an object it had already
     * stored for a message that will now never be posted.
     */
    cancelSendFiles: () => {
      if (!currentUpload) return { ok: false, canceled: false, error: '没有正在发送的文件' }
      abortCurrentUpload()
      return { ok: true, canceled: true }
    },
    sendVoice: async (bytes, seconds, durationMs) => {
      if (botMode) return { ok: false, error: BOT_ONLY_TEXT }
      /* The display name is the Unicode one the chat shows (语音 12秒.webm); the
         object key gets only '.webm' from it, so nothing about the upload path is
         lost to ASCII sanitising any more. */
      const name = safeDisplayName('语音 ' + Math.round(Number(seconds) || 0) + '秒.webm')
      const file = new File([bytes], name, { type: 'audio/webm' })
      const result = await sendFiles([file], 5, durationMs)
      return result.results[0] || { ok: false, error: '录制失败' }
    },
    deleteMessage: async (remoteName) => {
      if (botMode) {
        if (!removeBotMessage(remoteName)) return { ok: false, error: '消息不存在' }
        emit('message-removed', remoteName)
        return { ok: true }
      }
      try {
        await apiJson('/api/messages/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ remoteName }),
        })
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) }
      }
      removeLocal(remoteName)
      /* Withdrawing an attachment frees its R2 object server-side; re-read the
         budget so a paused composer comes back as soon as space is free. */
      void refreshFilesState(true)
      return { ok: true }
    },
    ensureAttachment: async (remoteName) => {
      try {
        const url = await attachmentUrl(remoteName)
        return { ok: true, url }
      } catch (err) {
        /* Drop the remembered URL: the next attempt (a retry after a refusal or
           an expired token) must resolve it again instead of replaying a dead
           URL from the cache. */
        attachmentUrls.delete(remoteName)
        return { ok: false, error: err && err.message ? err.message : String(err) }
      }
    },
    /*
     * A left click on a file card means "give me this file". A page cannot hand
     * it to a local application, so it becomes the same browser download as
     * 另存为… — with the chat display name and extension, never the blob URL the
     * old implementation opened (which the browser saved as a nameless UUID).
     */
    openAttachment: async (remoteName) => downloadAttachment(remoteName),
    /*
     * Save through the browser's own downloader.
     *
     * Nothing is prefetched into the page: the hidden frame navigates straight
     * to the file URL with Content-Disposition: attachment, so the bytes stream
     * from the Worker into the browser's normal download (its own progress,
     * retry and Downloads folder), named by the message's display name. The
     * page-side blob module that used to re-materialise the file in memory and
     * click a synthetic <a download> is gone.
     */
    saveAttachment: async (remoteName) => downloadAttachment(remoteName),
    /*
     * Parallel byte-range download (web only). The renderer offers it as
     * 「加速下载（多段）」 for large attachments on browsers with the File System
     * Access API; it asks where to save, then fetches several ranges at once
     * (a single browser stream is the slow path on long routes). The normal
     * 下载附件 / 另存为 entries below are unchanged and remain the fallback for
     * every other browser.
     */
    downloadAccelerated: async (remoteName, options) => acceleratedDownload(remoteName, options),
    canAccelerate: () =>
      typeof window.showDirectoryPicker === 'function' || typeof window.showSaveFilePicker === 'function',
    openExternal: async (url) => {
      const target = String(url || '')
      if (!/^https?:\/\//i.test(target)) return { ok: false, error: '只允许 http(s) 链接' }
      window.open(target, '_blank', 'noopener')
      return { ok: true }
    },
  },

  glass: {
    status: async () => NO_GLASS,
    setEnabled: async () => NO_GLASS,
    setQuality: async () => NO_GLASS,
    retry: async () => NO_GLASS,
    setBubbles: async () => ({ ok: true }),
    stats: async () => ({ supported: false }),
  },

  files: {
    /*
     * The browser bridge can hand File objects straight from a clipboard paste
     * or a drop to the uploader. The desktop bridge's picker returns filesystem
     * paths instead, so the renderer checks this flag before treating held
     * files as sendable (and keeps its old behaviour there).
     */
    pasteSupported: true,
    pick: async (kind) => {
      const accepts = { 2: 'image/*', 3: 'video/*', 4: 'audio/*' }
      return pickFile(accepts[Number(kind)] || '', true)
    },
  },

  window: {
    state: async () => ({ maximized: false, fullScreen: false, focused: document.hasFocus() }),
    minimize: async () => ({ ok: false }),
    toggleMaximize: async () => ({ ok: false }),
    close: async () => {
      window.close()
      return { ok: true }
    },
    capture: async () => ({ ok: false, error: '网页版不提供截图到剪贴板' }),
    copyImageAt: async () => ({ ok: false }),
    setBounds: async () => ({ ok: false }),
    getBounds: async () => ({ ok: false }),
    setZoomLevel: async (level) => {
      settings.zoomLevel = Number(level) || 0
      saveSettings()
      applyZoom(settings.zoomLevel)
      return { ok: true, level: settings.zoomLevel }
    },
    getZoomLevel: async () => ({ level: Number(settings.zoomLevel) || 0 }),
  },

  app: {
    openDataDir: async () => ({ ok: false, error: '网页版没有本地数据目录' }),
    openLog: async () => ({ ok: false }),
    flash: async () => ({ ok: false }),
    copyText: async (text) => {
      try {
        await navigator.clipboard.writeText(String(text == null ? '' : text))
        return { ok: true }
      } catch {
        return { ok: false }
      }
    },
    openMicSettings: async () => ({ ok: false }),
    platform: 'web',
  },

  on,
  events: EVENTS.slice(),
}

/* ------------------------------------------------------------------ */
/* Browser notifications — the permission flow                         */
/* ------------------------------------------------------------------ */

/** Session-scoped mark: this tab already asked, so a reload does not repeat it. */
const NOTIFY_PROMPT_KEY = 'tcpchat.web.notifyPromptShown'

/**
 * How long the browser may sit on Notification.requestPermission before the
 * prompt reports "no answer" and hands its buttons back. Safari in a normal tab
 * never settles the promise (there is nothing to ask there), and that is what
 * used to leave the prompt looking dead: both buttons disabled, hint stuck on
 * 正在请求…, no way forward.
 */
const NOTIFY_REQUEST_TIMEOUT_MS = 10000

/** 'granted' | 'denied' | 'default' | 'unsupported'. */
function notificationPermission() {
  return 'Notification' in window ? Notification.permission : 'unsupported'
}

/**
 * Is this iOS/iPadOS WebKit?
 *
 * iPadOS 13+ sends the desktop "Macintosh" user agent, so the touch count is
 * the tell that it is not a Mac. Every iOS browser is WebKit underneath and the
 * notification rules are the system's, not one browser's.
 */
function isIosWebKit() {
  const ua = String(navigator.userAgent || '')
  if (/iPad|iPhone|iPod/.test(ua)) return true
  return /Macintosh/.test(ua) && Number(navigator.maxTouchPoints) > 1
}

/** True when the page runs from a Home Screen icon / installed web app. */
function isStandaloneApp() {
  try {
    if (navigator.standalone === true) return true
    return window.matchMedia('(display-mode: standalone)').matches
  } catch {
    return false
  }
}

/**
 * What this browser lets the page do about notifications, and which prompt it
 * therefore needs.
 *
 * iOS/iPadOS exposes the notification permission only to a web app added to the
 * Home Screen (iOS 16.4+). A Safari tab cannot get it: WebKit answers 'denied'
 * or goes silent, which is exactly the "nothing happens" report, so that case
 * gets install guidance instead of a request. An installed web app on an older
 * iOS has no Notification API at all and gets the version guidance.
 *
 * @returns {{ mode: 'ok'|'ios-install'|'ios-unsupported'|'unsupported',
 *   permission: string, ios: boolean }}
 */
function notificationSupport() {
  const ios = isIosWebKit()
  const permission = notificationPermission()
  if (ios && !isStandaloneApp()) return { mode: 'ios-install', permission, ios }
  if (!('Notification' in window)) {
    return { mode: ios ? 'ios-unsupported' : 'unsupported', permission: 'unsupported', ios }
  }
  return { mode: 'ok', permission, ios }
}

/**
 * Ask the browser for notification permission, and always answer.
 *
 * Older Safari engines only speak the callback form of requestPermission: a
 * promise-only call leaves the page waiting forever. Both forms are wired here,
 * the timeout turns "the browser said nothing" into a visible answer, and a
 * thrown request falls back to the permission as it stands.
 *
 * @returns {Promise<'granted'|'denied'|'default'|'unsupported'>}
 */
function requestNotificationPermission() {
  return new Promise((resolve) => {
    if (!('Notification' in window) || typeof Notification.requestPermission !== 'function') {
      resolve('unsupported')
      return
    }
    let settled = false
    let timer = null
    const settle = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    const finish = (value) => {
      settle(value === 'granted' || value === 'denied' ? value : notificationPermission())
    }
    /* 'timeout' is its own answer, not "still default": the prompt tells the
       user the browser stayed silent instead of pretending they can retry a
       request that did nothing. */
    timer = setTimeout(() => settle('timeout'), NOTIFY_REQUEST_TIMEOUT_MS)
    try {
      /* The callback is ignored by promise-only browsers and required by the
         callback-only Safari engines; whichever answers first wins. */
      const result = Notification.requestPermission(finish)
      if (result && typeof result.then === 'function') {
        result.then(finish, () => finish(notificationPermission()))
      }
    } catch {
      finish(notificationPermission())
    }
  })
}

function notifyPromptAlreadyShown() {
  try {
    return sessionStorage.getItem(NOTIFY_PROMPT_KEY) === '1'
  } catch {
    return false
  }
}

function markNotifyPromptShown() {
  try {
    sessionStorage.setItem(NOTIFY_PROMPT_KEY, '1')
  } catch {
    /* a browser refusing storage just means the prompt may repeat */
  }
}

/** One prompt at a time: a second one would stack two modals. */
let notifyPromptOpen = false

/**
 * Ask about notification permission through the page's own prompt.
 *
 * Shown after the workspace is ready — a browser permission dialog fired before
 * the user has seen the app is the one people reflexively deny — and only when
 * the setting is on and the permission is not already granted. `force` is used
 * by the settings toggle: switching notifications on is an explicit request and
 * deserves an answer even if this tab dismissed the prompt earlier. Either way
 * the request itself is only made from the prompt's own button, never on load.
 */
async function promptNotificationPermission(force) {
  if (!settings.notifyOnMessage) return
  if (notifyPromptOpen) return
  const support = notificationSupport()
  if (support.mode === 'unsupported') return
  if (support.permission === 'granted') return
  if (support.mode === 'ok' && support.permission !== 'default' && support.permission !== 'denied') return
  if (!force && notifyPromptAlreadyShown()) return
  markNotifyPromptShown()
  notifyPromptOpen = true
  try {
    const result = await openNotificationPrompt({
      permission: support.permission,
      mode: support.mode,
      ios: support.ios,
      onEnable: requestNotificationPermission,
    })
    if (result === 'enabled') emit('status', '已开启浏览器通知')
  } finally {
    notifyPromptOpen = false
  }
}

/** Schedule the prompt a beat after the UI that triggered it has settled. */
function scheduleNotificationPrompt(force, delay) {
  setTimeout(() => {
    void promptNotificationPermission(force)
  }, typeof delay === 'number' ? delay : 800)
}

/* ------------------------------------------------------------------ */
/* Delivering a notification                                          */
/* ------------------------------------------------------------------ */

/**
 * The notification service worker.
 *
 * Safari — macOS and iOS — has no constructible Notification object: the only
 * way a page can raise a system notification there is
 * ServiceWorkerRegistration.showNotification, so this worker exists purely to be
 * that registration. It caches nothing and intercepts no fetches (the app is
 * one page whose assets change on deploy).
 */
let notificationWorker = null

function ensureNotificationWorker() {
  if (notificationWorker) return notificationWorker
  if (!('serviceWorker' in navigator)) return null
  try {
    notificationWorker = navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => {
      /* A page served over plain http that is not localhost cannot register a
         worker; that is a browser rule, not an app failure. */
      console.warn('[tcpchat] notification worker registration failed', err)
      return null
    })
  } catch {
    notificationWorker = null
  }
  return notificationWorker
}

/**
 * Raise one system notification through whichever mechanism this browser has.
 *
 * Chromium and Android accept the Notification constructor; Safari does not, so
 * the worker registration is the fallback that makes notifications actually
 * appear there.
 *
 * @returns {boolean} whether one of the two mechanisms accepted the request
 */
function showSystemNotification(title, options) {
  try {
    if (typeof Notification === 'function') {
      new Notification(title, options)
      return true
    }
  } catch {
    /* Safari exposes the interface but its constructor is illegal. */
  }
  try {
    if (!ensureNotificationWorker()) return false
    Promise.race([
      navigator.serviceWorker.ready,
      new Promise((done) => setTimeout(() => done(null), 4000)),
    ])
      .then((registration) => (
        registration && typeof registration.showNotification === 'function'
          ? registration.showNotification(title, options)
          : null
      ))
      .catch(() => {})
    return true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* Incoming messages — notifications and @mentions                     */
/* ------------------------------------------------------------------ */

/** The one mention that addresses the whole room. */
const MENTION_ALL_NAME = '所有人'

/**
 * Which mentions a message body carries.
 *
 * Uses the same token rule the Markdown renderer highlights: an `@` at a token
 * boundary (not preceded by a letter, digit or underscore) followed by a run of
 * letters/digits/underscores. A token equal to this account's name is "@me";
 * the literal 所有人 is "@所有人". Mentions are plain text, not metadata: the
 * composer's picker is what keeps ordinary members from inserting 所有人, and
 * nothing here trusts the text for more than a display-level hint.
 *
 * @param {string} text
 * @param {string} self the signed-in account name
 * @returns {{ all: boolean, me: boolean }}
 */
function mentionsIn(text, self) {
  const found = { all: false, me: false }
  const source = String(text || '')
  if (source.indexOf('@') === -1) return found
  const pattern = /@([\p{L}\p{N}_]+)/gu
  let match
  while ((match = pattern.exec(source)) !== null) {
    const prev = match.index === 0 ? '' : source[match.index - 1]
    if (prev && /[\p{L}\p{N}_]/u.test(prev)) continue
    if (match[1] === MENTION_ALL_NAME) found.all = true
    else if (self && match[1].toLowerCase() === String(self).toLowerCase()) found.me = true
  }
  return found
}

/** One-line preview for a notification body or mention toast. */
function notificationPreview(message) {
  const text = String(message.text || '').replace(/\s+/g, ' ').trim()
  if (text) return text.slice(0, 140)
  if (message.attach && message.attach.name) return '[附件] ' + message.attach.name
  return '（新消息）'
}

/**
 * Tell the user about a new message.
 *
 * A hidden tab gets a system notification as before; mentioning text makes the
 * title say so (@所有人 / @了你), which is the part that matters when the phone
 * is in a pocket. A visible tab gets no system notification — that is noise
 * while the user is already looking at the room — but an @mention still has to
 * be seen, so it becomes the renderer's normal toast.
 */
function notifyIncoming(message) {
  if (botMode || !settings.notifyOnMessage) return
  const from = String(message.from || '')
  const self = session && session.name ? session.name : settings.nickname || ''
  const own = self && from.toLowerCase() === self.toLowerCase()
  const mentions = mentionsIn(message.text, self)
  const preview = notificationPreview(message)

  /* Your own message (including your own uploads) never needs to be announced
     to you. The visible branch below already ignored it, but the system
     notification branch ran first and only checked document.hidden — so an own
     message sent while the tab was in the background produced a notification. */
  if (own) return

  if (document.hidden) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return
    const title = mentions.all
      ? (from ? from + ' @所有人' : '@所有人')
      : mentions.me
        ? (from ? from + ' @了你' : '有人@了你')
        : (from || '新消息')
    showSystemNotification(title, {
      body: preview,
      icon: './assets/icon.png',
      data: { url: location.href },
    })
    return
  }

  if (own || (!mentions.all && !mentions.me)) return
  const lead = mentions.all ? from + ' @所有人：' : from + ' @了你：'
  emit('toast', { text: (lead + preview).slice(0, 160) })
}


/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

let booted = null

async function bootstrap() {
  /* One human-verification challenge for every site open, before any account
     work. For an exempt IP the server reports no site key, so this resolves
     immediately and the owner is never asked for one. */
  await requireTurnstileGate()
  await ensureAccount()
  emit('settings-changed', settingsSnapshot())
  bindFocusRefresh()
  /* Register the notification worker early: Safari can only raise a system
     notification through it, and the first incoming message should not have to
     wait for a registration triggered at that moment. A failure is harmless. */
  void ensureNotificationWorker()
  /* The chat has no fixed room any more: this reopens the last one the account
     used, opens the first room on the list, or leaves the shell in its no-room
     state. History for the opened room is loaded before the renderer reads its
     first snapshot, which is why a room switch later has to emit messages-loaded
     instead. */
  await startRoomWorkspace()
  workspaceReady = true
  flushBotOpenPending()
  startRoomListRefresh()
  applyZoom(Number(settings.zoomLevel) || 0)
  /* Only now is there a workspace to put the notification prompt over — never
     on top of the login gate, which is what the user is still reading until
     this point. */
  scheduleNotificationPrompt(false, 900)
}

/**
 * Track whether the last input was a pointer or a keyboard.
 *
 * tokens.css uses `html[data-input-modality=pointer]` to hide the DSH focus
 * ring for pointer/touch users. Without it, a tap can leave a control with the
 * rectangular keyboard focus outline — the box users report as a stray
 * "hit-test frame" — while a keyboard user would lose the ring that actually
 * helps them.
 */
function installInputModality() {
  const root = document.documentElement
  const set = (mode) => {
    root.dataset.inputModality = mode
  }
  set('pointer')
  document.addEventListener('pointerdown', () => set('pointer'), true)
  document.addEventListener('keydown', () => set('keyboard'), true)
}

/**
 * The empty message-list area does not offer a browser context menu.
 * Right-clicking a message is untouched — that is the app's own message menu.
 */
function suppressEmptyListContextMenu() {
  const list = document.getElementById('msg-list')
  if (!list) return
  list.addEventListener('contextmenu', (event) => {
    const target = event.target
    if (target instanceof Element && target.closest('.msg, .msg-day, .load-older')) return
    event.preventDefault()
  })
}

function installShim() {
  window.tcpchat = api
  /* boot.js reveals the app after the opening human check; a host that installs
     the shim directly (not through boot.js) still gets a visible interface, and
     does not leave web.css's pre-verification hide-rule in place forever. */
  document.body.dataset.human = 'ready'
  installInputModality()
  suppressEmptyListContextMenu()
  const announcementEdit = document.getElementById('web-announcement-edit')
  if (announcementEdit) {
    announcementEdit.addEventListener('click', () => void handleEditAnnouncement())
  }
  /* Apply the saved zoom before the renderer's first paint, so a reload at a
     non-default zoom does not show one frame of the 100% layout. */
  applyZoom(Number(settings.zoomLevel) || 0)
  window.addEventListener('online', () => connect())
  window.addEventListener('offline', () =>
    setConnection({ ok: false, message: '网络已断开', connected: false }),
  )
  /*
   * A reload or a closed tab must not leave an upload half-written, and the
   * message it was going to post can never be sent. Abort the upload and issue
   * the cleanup requests with keepalive: they outlive the document, so the
   * multipart upload is aborted server-side and a stored object is removed
   * instead of counting against the R2 ledger forever.
   */
  window.addEventListener('beforeunload', () => {
    const record = currentUpload
    if (!record) return
    abortCurrentUpload()
    const headers = { 'Content-Type': 'application/json' }
    if (record.token) headers.Authorization = 'Bearer ' + record.token
    try {
      if (record.mode === 'multipart' && record.uploadId) {
        void fetch('/api/files/upload/abort', {
          method: 'POST',
          headers,
          body: JSON.stringify({ uploadId: record.uploadId, name: record.path }),
          keepalive: true,
        }).catch(() => {})
      } else if (record.path) {
        discardUploadedAttachment(record.path, record.token, { keepalive: true })
      }
    } catch {
      /* a browser that refuses keepalive still gets the normal cleanup path */
    }
  })
  /* Coming back to the tab is a cheap moment to re-read the ledger: a delete in
     another window may have re-enabled files. Throttled to a minute. */
  window.addEventListener('focus', () => {
    if (session && Date.now() - filesFetchedAt > 60000) void refreshFilesState(true)
  })
}

export { api, installShim, notifyIncoming }
