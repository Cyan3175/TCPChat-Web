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
  uiStyle: 'default',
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
  plainBackgroundFit: 'cover',
  plainBackgroundPath: '',
  plainBackgroundRecent: [],
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus'])

const CONTENT_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  pdf: 'application/pdf', txt: 'text/plain', json: 'application/json',
  zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const extensionOf = (name) => {
  const hit = /\.([A-Za-z0-9]+)$/.exec(String(name || ''))
  return hit ? hit[1].toLowerCase() : ''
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

/** Only [A-Za-z0-9._-], never a leading dot, and short — the server's rule too. */
function sanitizeFileName(name) {
  const cleaned = String(name == null ? '' : name).replace(/[^A-Za-z0-9._-]+/g, '_')
  const capped = cleaned.length > 80 ? cleaned.slice(cleaned.length - 80) : cleaned
  const trimmed = capped.replace(/^[.]+/, '')
  return trimmed === '' ? 'file' : trimmed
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
 * The Edge（Fluent 2）UI set is gone. A saved settings object from before that
 * still names it would leave the store agreeing with a picker that no longer
 * offers it; the renderer would fall back silently, but the saved value should
 * fall back too, once, here. The renderer keeps its own unknown-style guard as
 * the second line of defence.
 */
if (settings.uiStyle === 'edge') {
  settings.uiStyle = 'default'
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

/** The account token, and the room token, are both memory-only. */
function sessionToken() {
  return session ? session.token : ''
}

function setSession(next) {
  roomEpoch += 1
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

function internalFromWire(wire, remoteName) {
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

function authHeaders(extra) {
  const headers = Object.assign({}, extra || {})
  const value = sessionToken()
  if (value) headers.Authorization = 'Bearer ' + value
  return headers
}

async function apiJson(path, options) {
  const opts = Object.assign({}, options || {})
  opts.headers = authHeaders(opts.headers)
  const response = await fetch(path, opts)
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
 * Largest attachment the Worker accepts. The live value comes from
 * /api/files-status (maxUploadBytes); this fallback keeps the pre-upload check
 * working before the first answer, or when the status call fails. It must match
 * the Worker's MAX_UPLOAD_BYTES — 100 MiB.
 */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

/**
 * Size of one chunk for files above the single-request body ceiling. Each
 * chunk is a separate PUT and must stay comfortably under Cloudflare's
 * request-body limit (25 MiB), and above R2 multipart's 5 MiB minimum part
 * size. 10 MiB satisfies both and keeps the part count reasonable.
 */
const UPLOAD_CHUNK_BYTES = 10 * 1024 * 1024

/** R2 multipart's minimum part size; the client keeps every part at or above it. */
const MPU_MIN_PART_BYTES = 5 * 1024 * 1024

/**
 * Files up to this size still travel as one PUT (Cloudflare's request-body
 * ceiling). Anything above it is split into chunks. Keeps the client's split
 * point aligned with the Worker's buffered-upload ceiling.
 */
const SINGLE_REQUEST_MAX_BYTES = 25 * 1024 * 1024

/**
 * Human size for an upload refusal, rounded UP to one decimal: 100 MiB + 1 byte
 * must not render as "100.0 MB" next to a "100 MB" limit.
 */
function uploadSizeText(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '未知大小'
  if (n < 1024) return `${Math.trunc(n)} B`
  const roundUp = (value, places) => (Math.ceil(value * 10 ** places) / 10 ** places).toFixed(places)
  if (n < 1024 * 1024) return `${roundUp(n / 1024, 1)} KB`
  if (n < 1024 * 1024 * 1024) return `${roundUp(n / (1024 * 1024), 1)} MB`
  return `${roundUp(n / (1024 * 1024 * 1024), 2)} GB`
}

/** The configured limit as the UI names it: exactly "100 MB", not "100.0 MB". */
function uploadLimitText(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return uploadSizeText(n)
  if (n >= 1024 * 1024 * 1024) return `${Math.trunc(n / (1024 * 1024 * 1024))} GB`
  if (n >= 1024 * 1024) return `${Math.trunc(n / (1024 * 1024))} MB`
  if (n >= 1024) return `${Math.trunc(n / 1024)} KB`
  return `${Math.trunc(n)} B`
}

/**
 * PUT a body over XMLHttpRequest so the caller gets upload progress and speed.
 *
 * `fetch` cannot report the progress of a streaming body, so uploads go through
 * XHR here. `onProgress(loaded, total, speedBytesPerSec)` is called as bytes
 * move; `onProgress` may be omitted for callers that do not need it.
 */
function xhrPut(url, body, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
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
      let body = null
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        body = null
      }
      resolve({ status: xhr.status, body })
    }
    xhr.onerror = () => reject(new Error('网络错误，上传失败'))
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
 */
function xhrGet(url, headers) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', url, true)
    xhr.responseType = 'arraybuffer'
    for (const key of Object.keys(headers || {})) xhr.setRequestHeader(key, headers[key])
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ status: xhr.status, arrayBuffer: xhr.response })
      } else {
        reject(Object.assign(new Error('HTTP ' + xhr.status), { status: xhr.status }))
      }
    }
    xhr.onerror = () => reject(new Error('网络错误，下载失败'))
    xhr.send()
  })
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
    maxUploadBytes: MAX_UPLOAD_BYTES,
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
  const advertisedMax = Number(stats.maxUploadBytes)
  return {
    available: true,
    month: typeof stats.month === 'string' ? stats.month : '',
    uploadEnabled: stats.uploadsEnabled !== false,
    downloadEnabled: stats.downloadsEnabled !== false,
    reason: reasons[0] || '',
    reasons,
    percent: Number(stats.percent) || 0,
    maxUploadBytes: Number.isSafeInteger(advertisedMax) && advertisedMax > 0 ? advertisedMax : MAX_UPLOAD_BYTES,
    storage: {
      used: Number(stats.storageBytes) || 0,
      limit: Number(stats.storageLimit) || 0,
      cap: Number(stats.storageRoll) || Number(stats.storageCap) || 0,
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
    files.maxUploadBytes,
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
  /* One event for the whole page: the renderer swaps its list in a single
     render. Replaying message-added per row would re-run Markdown, KaTeX and
     highlighting for every message of a 500-row page, which is exactly what a
     room switch must not do. */
  emit('messages-loaded', ordered.slice())
  emit('synced', lastSync)
  statusText = '已同步 ' + ordered.length + ' 条'
  emit('status', statusText)
}

/** The page an open response carried, or null when the client must fetch it. */
function pageInOpenResponse(opened) {
  if (!opened || !Array.isArray(opened.messages)) return null
  return {
    messages: opened.messages,
    hasMore: opened.messagesHasMore === true,
    serverTime: typeof opened.serverTime === 'string' ? opened.serverTime : null,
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

async function postMessage(text, quote, attach) {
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
  /* Draw it now rather than waiting for the broadcast to come back. */
  const local = internalFromWire(wire, remoteName)
  local.text = text || ''
  local.quote = quote || null
  local.attach = attach || null
  byRemoteName.set(remoteName, local)
  sortAndStore()
  return { ok: true, message: local }
}

async function uploadAttachment(file, kind, durationMs, onProgress) {
  if (!(file instanceof Blob)) throw new Error('文件数据无效，请重新选择要发送的文件')
  const name = sanitizeFileName(file.name || 'file')
  const remoteName = 'att_' + Date.now() + '_' + randomHex(3) + '_' + name

  /*
   * Refuse an oversized file before reading a single byte. The check is local,
   * so a 100 MB (or larger) file never has to be loaded into the page or sent
   * to the server just to be told it does not fit. The composer pre-filters the
   * normal picker/paste/drop flows too; this guard is what covers a direct
   * chat.sendFiles() call.
   */
  const maxBytes =
    filesState.available && Number.isSafeInteger(filesState.maxUploadBytes) && filesState.maxUploadBytes > 0
      ? filesState.maxUploadBytes
      : MAX_UPLOAD_BYTES
  if (Number.isFinite(file.size) && file.size > maxBytes) {
    throw new Error(
      '「' + name + '」大小 ' + uploadSizeText(file.size) +
      '，超过单个文件上限 ' + uploadLimitText(maxBytes) + '，未发送',
    )
  }

  /* Near the R2 free tier the Worker refuses the PUT; refuse it here first so a
     paused feature does not even send a request, and so the user gets the same
     Chinese reason the server would have sent. */
  if (!filesState.available) await refreshFilesState(true)
  if (filesState.available && filesState.uploadEnabled === false) {
    throw new Error('文件发送已暂停：' + (filesState.reason || 'R2 免费额度接近上限'))
  }

  /*
   * Above Cloudflare's request-body ceiling (25 MiB) the whole file cannot go
   * through one PUT: the edge rejects it with 413 before the Worker runs. Split
   * it into chunks and let the Worker assemble a multipart object instead.
   * Everything at or below the ceiling keeps the single-request, content-deduped
   * path exactly as before.
   */
  if (Number.isFinite(file.size) && file.size > SINGLE_REQUEST_MAX_BYTES) {
    return await uploadAttachmentChunked(file, kind, durationMs, remoteName, name, onProgress)
  }

  /*
   * Hand the File itself to XHR rather than fetch(): the browser streams it
   * from disk and XHR reports upload progress and speed.
   */
  const response = await xhrPut(
    '/api/files/' + encodeURIComponent(remoteName),
    file,
    authHeaders({ 'Content-Type': 'application/octet-stream' }),
    onProgress,
  )
  if (response.status !== 200) {
    /* A 413 can come from the Worker (JSON, the explicit 100 MB message) or from
       Cloudflare itself when the zone's plan caps the request body (HTML, no
       Worker ever runs). The fallback keeps the second case understandable. */
    const fallback = response.status === 413
      ? '文件太大，超过服务器允许的单文件上限'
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
 * Upload a file larger than the single-request body ceiling as R2 multipart.
 *
 * Flow: init (the Worker opens the multipart upload), then one PUT per chunk,
 * then complete. The part PUTs are small enough to clear the edge's body limit;
 * the Worker reassembles them into one object under the same key a single
 * upload would have used. On any failure the upload is aborted so no partial
 * multipart state (or reserved bytes) is left behind.
 */
async function uploadAttachmentChunked(file, kind, durationMs, remoteName, name, onProgress) {
  let uploadId = ''
  const parts = []
  try {
    const init = await apiJson('/api/files/upload/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: remoteName, size: file.size }),
    })
    uploadId = init && typeof init.uploadId === 'string' ? init.uploadId : ''
    if (!uploadId) throw new Error('服务器开小差了，请重试')

    const total = Number.isFinite(file.size) ? file.size : 0
    /* R2 requires every part except the last to be at least 5 MiB. With a fixed
       10 MiB chunk the last part can fall below that for some file sizes, which
       the server rejects. Shrink the chunk so the final part still reaches the
       minimum, keeping every part at or above 5 MiB (and under the body limit). */
    let chunkSize = UPLOAD_CHUNK_BYTES
    if (total > MPU_MIN_PART_BYTES) {
      const partCount = Math.ceil(total / UPLOAD_CHUNK_BYTES)
      const lastSize = total - UPLOAD_CHUNK_BYTES * (partCount - 1)
      if (lastSize > 0 && lastSize < MPU_MIN_PART_BYTES) {
        const adjusted = Math.floor((total - MPU_MIN_PART_BYTES) / (partCount - 1))
        if (adjusted >= MPU_MIN_PART_BYTES && adjusted <= UPLOAD_CHUNK_BYTES) {
          chunkSize = adjusted
        }
      }
    }
    let offset = 0
    let partNumber = 1
    let uploaded = 0
    while (offset < total) {
      const end = Math.min(offset + chunkSize, total)
      const chunk = file.slice(offset, end)
      const partResponse = await xhrPut(
        '/api/files/upload/part?uploadId=' + encodeURIComponent(uploadId) + '&partNumber=' + partNumber,
        chunk,
        authHeaders({ 'Content-Type': 'application/octet-stream' }),
        (loaded, partTotal, speed) => {
          if (onProgress) onProgress(uploaded + loaded, total, speed)
        },
      )
      if (partResponse.status !== 200) {
        throw new Error((partResponse.body && partResponse.body.error) || '文件发送失败')
      }
      parts.push({ partNumber, etag: partResponse.body && typeof partResponse.body.etag === 'string' ? partResponse.body.etag : '' })
      uploaded += chunk.size
      offset = end
      partNumber += 1
    }

    const done = await apiJson('/api/files/upload/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId, name: remoteName, parts }),
    })
    return {
      name,
      path: done && typeof done.name === 'string' && done.name !== '' ? done.name : remoteName,
      size: done && Number.isSafeInteger(done.size) ? done.size : file.size,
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
        })
      } catch {
        /* The abort is best effort; the original error is what matters. */
      }
    }
    throw err
  }
}

async function sendFiles(files, kind, durationMs, onProgress) {
  const list = Array.from(files || [])
  const results = []
  for (const file of list) {
    try {
      const attach = await uploadAttachment(file, kind, durationMs, onProgress)
      const sent = await postMessage('', null, attach)
      results.push({ ok: true, remoteName: sent.message.remoteName, deduped: attach.deduped === true })
    } catch (err) {
      results.push({ ok: false, error: err && err.message ? err.message : String(err) })
    }
    /* Uploads move the ledger (Class A + bytes), so the composer's state must
       follow immediately — including a refusal that just paused the feature. */
    await refreshFilesState(true)
  }
  return { results }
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

function attachmentName(remoteName) {
  const item = byRemoteName.get(remoteName)
  if (item && item.attach && item.attach.name) return item.attach.name
  const parts = String(remoteName).split('_')
  return parts.length > 3 ? parts.slice(3).join('_') : remoteName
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
 * The URL the in-page viewers (image, video, audio, voice and the lightbox)
 * should draw. It is the same Worker URL the browser's downloader uses —
 * room token and display name in the query string — so:
 *
 *   - the browser streams the object instead of the page buffering the whole
 *     file in memory first: images paint as bytes arrive and a video can start
 *     playing (and seeking) after only a few KB;
 *   - byte ranges work, so seeking and resuming do not re-download the file;
 *   - the browser's HTTP cache (private, immutable) serves repeat views and the
 *     subsequent native download without another round trip.
 *
 * Chromium ignores Content-Disposition on subresources, so the attachment
 * response displays fine in <img>/<video>. Only when there is no room session
 * (a bare page or a test harness outside a room) does this fall back to fetching
 * the bytes and handing back a blob: URL.
 *
 * @param {string} remoteName message remote name, or an attachment key
 * @returns {Promise<string>}
 */
async function attachmentUrl(remoteName) {
  const cached = attachmentUrls.get(remoteName)
  if (cached) return cached
  const token = sessionToken()
  if (token) {
    const url = attachmentDownloadUrl(attachmentPath(remoteName), attachmentName(remoteName))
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
  const query = new URLSearchParams()
  query.set('token', sessionToken())
  if (name) query.set('name', name)
  return '/api/files/' + encodeURIComponent(path) + '?' + query.toString()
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
    throw new Error((body && body.error) || 'HTTP ' + response.status)
  }
  return body
}

/** POST /api/auth/<login|register>; resolves to the account session. */
function authRequest(kind, name, password, turnstileToken) {
  const payload = { name, password }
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

/** The title of one room from the current list, or '' when it is not there. */
function roomTitle(roomId) {
  const entry = rooms.find((room) => room && room.room === roomId)
  return entry ? displayTitleOf(entry) : ''
}

/** Put the account name in the sidebar and bind the add/manage/sign-out buttons. */
function mountRoomUI() {
  if (!account) return
  mountRoomsUI({
    onAdd: () => void handleAddRoom(),
    onSelect: (room) => void handleSelectRoom(room.room),
    onRemove: (room) => void handleRemoveRoom(room),
    onManage: () => void handleManageRoom(),
    onSignOut: () => void signOut(),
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
    return
  }
  paintBotFriendActive()
  if (!node) return
  const title = activeRoom ? roomTitle(activeRoom) || activeRoomTitle : ''
  node.textContent = title
  node.hidden = !title
  document.title = title ? 'TCP Chat · ' + title : 'TCP Chat'
}

/**
 * A composer with no room behind it would only produce 401s, so it says what is
 * missing instead of accepting a message it cannot send.
 */
function setComposerEnabled(enabled) {
  const input = document.getElementById('composer-input')
  if (input) {
    input.disabled = !enabled
    input.placeholder = enabled ? '输入消息，Enter 发送，Shift+Enter 换行 · Ctrl+V或右键粘贴文件 · 群主/管理员可以@成员或@所有人' : '先新建或加入一个房间'
  }
  for (const id of ['btn-send', 'btn-attach', 'btn-voice', 'btn-call', 'btn-emoji']) {
    const node = document.getElementById(id)
    if (node) node.disabled = !enabled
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
  syncActivePermissions()
  renderRooms()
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
  leaveBotMode()
  setSession(opened)
  activeRoom = opened.room
  activeRoomTitle = typeof opened.title === 'string' ? opened.title : ''
  roomCanManage = Boolean(opened.canManage)
  roomIsOwner = Boolean(opened.isOwner)
  roomOwnerName = typeof opened.owner === 'string' ? opened.owner : ''
  writeLastRoom(account.name, activeRoom)

  /* Opening a room counts as activity, so it moves to the top of the sidebar
     the way the server's lastSeen ordering will on the next real refresh. */
  const entry = rooms.find((room) => room && room.room === activeRoom)
  if (entry) {
    entry.lastSeen = new Date().toISOString()
    rooms = [entry, ...rooms.filter((room) => room && room.room !== activeRoom)]
  }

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
  /* Drop the previous room's store before the fetch, not after it: if the fetch
     fails, the socket's seed must land in an empty store rather than beside the
     old room's rows. */
  byRemoteName.clear()
  ordered = []
  hasMore = false
  historySeq = 0
  if (!opts.initial) emit('messages-reset', [])
  /* The open that bought this session answers with the room's newest page, so
     the common path draws it without a second request. A server that did not
     seed one (or an old Worker) falls back to GET /api/state. */
  const seeded = pageInOpenResponse(opened)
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
  /* The room being left may still have a history fetch in flight; its answer
     must not be applied after the click. */
  roomEpoch += 1
  try {
    if (!opts.initial) setConnection({ ok: false, message: '正在进入房间…', connected: false })
    closeSocket()
    const opened = await accountPost('/api/rooms/open', { room: roomId })
    await adoptRoom(opened, opts)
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
  try {
    await refreshRooms()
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

  if (rooms.length === 0) {
    clearActiveRoom()
    setConnection({ ok: false, message: '还没有房间', connected: false })
    return
  }

  const remembered = readLastRoom(account.name)
  const order = rooms.slice()
  const preferred = order.findIndex((room) => room.room === remembered)
  if (preferred > 0) order.unshift(order.splice(preferred, 1)[0])

  for (const room of order) {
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
  clearActiveRoom()
  setConnection({ ok: false, message: '登录已过期', connected: false })
  try {
    account = await askForAccount(reason)
  } catch {
    return
  }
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
 * "New room or join one": one password, and a name that only creation uses.
 * A join that lands on an existing room keeps that room's title, which is what
 * the server answers with; the dialog closing is the signal it worked.
 */
async function handleAddRoom() {
  if (!account) return
  try {
    await openAddRoomDialog({
      onPreview: (password, title) => previewRoomPassword(password, title),
      onCheckName: (title) => checkRoomName(title),
      onSubmit: async (values) => {
        const opened = await accountPost('/api/rooms/add', {
          password: values.password,
          title: values.title,
        })
        try {
          await refreshRooms()
        } catch {
          /* adoptRoom redraws the list from whatever it just learned */
        }
        closeSocket()
        await adoptRoom(opened, {})
        const title = displayTitleOf({ title: opened.title })
        const created = opened.created === true
        /* What the user actually typed, which may differ from the name the
           existing room kept (the dialog passes the canonical title as title). */
        const typed = typeof values.typedTitle === 'string'
          ? values.typedTitle.trim()
          : typeof values.title === 'string'
            ? values.title.trim()
            : ''
        /* A visible toast, not just the (hidden on web) status bar: joining an
           existing room can legitimately keep a different name than the one the
           user typed, and that must never happen silently. */
        let message = (created ? '已创建房间「' : '已加入已有房间「') + title + '」'
        if (!created && typed !== '' && typed !== title) message += '（名称以房间为准）'
        emit('toast', message)
        statusText = message
        emit('status', statusText)
        return opened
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
  const title = displayTitleOf(room)
  const confirmed = await confirmRemoveRoom(title)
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
  if (!account || !activeRoom || !roomCanManage) return
  try {
    openRoomManageDialog({
      title: roomTitle(activeRoom) || activeRoomTitle,
      onLoadMembers: async () => {
        const payload = await apiJson('/api/room/members')
        return Object.assign({ selfName: account.name }, payload)
      },
      onRename: async (title) => {
        const saved = await apiJson('/api/room/rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title }),
        })
        applyRoomTitle(saved && saved.title ? saved.title : title)
        emit('status', '群名称已修改')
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

  const restored = await restoreKeptSession()
  if (restored) {
    account = restored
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
  account = null
  clearSession()
  closeSocket()
  window.location.reload()
}

/* ------------------------------------------------------------------ */
/* Turnstile — the site-wide human check on the account gate            */
/* ------------------------------------------------------------------ */

const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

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
 */
const turnstileState = { token: '', widget: null }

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
  if (!siteKey) return ''

  const scriptReady = await Promise.race([
    loadTurnstileScript(),
    new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
  ])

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
    /*
     * A rendered widget is not a promise that it will ever answer. A blocked
     * key, a browser Cloudflare refuses, or a challenge that never completes
     * used to leave this full-screen gate up forever with the login card
     * unreachable. After 10 s the gate gives way to the account card, which
     * renders its own widget and still will not submit without a token — the
     * server enforces the challenge either way.
     */
    const timer = setTimeout(() => {
      finish('')
    }, 10000)
    function finish(value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      wrap.remove()
      resolve(value)
    }

    try {
      widget = window.turnstile.render(turnstileBox, {
        sitekey: siteKey,
        action: 'login',
        size: 'flexible',
        theme: 'auto',
        callback: (token) => {
          const value = String(token || '')
          if (!value) return
          turnstileState.token = value
          turnstileState.widget = widget
          finish(value)
        },
        'expired-callback': () => {
          turnstileState.token = ''
          hint.textContent = '人机验证已过期，请重新完成。'
        },
        'error-callback': (code) => {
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
  await solveTurnstileGate()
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
     forever: wait a bounded time, then show the card with an honest error. */
  const scriptReady = siteKey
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
       reused here and no second widget is rendered. Only when there is no
       shared token (e.g. a mid-session re-login long after it expired) does
       this card render a fresh one. */
    const sharedToken = turnstileState.token || ''
    let turnstileToken = sharedToken
    let turnstileWidget = null
    const turnstileBox = document.createElement('div')
    turnstileBox.className = 'web-turnstile'
    /* The box is always in the card when Turnstile is configured. It stays
       hidden (`:empty`) when the site-open token is reused, and is filled with
       a fresh widget when that token is rejected and a re-solve is needed. */
    if (siteKey) card.append(turnstileBox)

    const button = document.createElement('button')
    button.type = 'submit'
    card.append(button)

    const hint = gateHint(card)

    if (siteKey && !sharedToken && scriptReady) {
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
    }
    /** Render a fresh login widget when the shared token was rejected. */
    const ensureLoginWidget = () => {
      if (!siteKey || !scriptReady || turnstileWidget !== null || !window.turnstile) return
      try {
        turnstileWidget = window.turnstile.render(turnstileBox, {
          sitekey: siteKey,
          action: 'login',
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
    }
    /* Tokens are single use: every failed attempt must start a fresh widget. */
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
      if (siteKey) {
        if (turnstileToken === '') {
          ensureLoginWidget()
          if (!scriptReady || turnstileWidget === null) {
            hint.textContent = '人机验证加载失败，请刷新页面重试。'
            return
          }
          hint.textContent = '请先完成人机验证。'
          return
        }
      }
      button.disabled = true
      hint.textContent = mode === 'login' ? '正在登录…' : '正在注册…'
      try {
        const account = await authRequest(mode, name, password, turnstileToken)
        wrap.remove()
        resolve(account)
      } catch (err) {
        resetTurnstile()
        const message = err && err.message ? err.message : '失败，请重试'
        /* A rejected shared token must be dropped and re-solved with a fresh
           widget rather than reused. */
        if (turnstileState.token && /人机验证/.test(message)) {
          turnstileState.token = ''
          ensureLoginWidget()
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

/* ------------------------------------------------------------------ */
/* Background picture — the plain theme's backdrop, kept in the browser */
/* ------------------------------------------------------------------ */

const BACKGROUND_KEY = 'tcpchat.web.background'

function readBackground() {
  return readJson(BACKGROUND_KEY, { url: '', path: '', fit: settings.plainBackgroundFit || 'cover' })
}

function writeBackground(value) {
  try {
    localStorage.setItem(BACKGROUND_KEY, JSON.stringify(value))
  } catch {
    /* a picture too large for the quota simply is not kept */
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('读取失败'))
    reader.readAsDataURL(file)
  })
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
     * The names of the open room's members, for the @mention picker.
     *
     * /api/room/members is a moderator route, and only owners/admins may
     * mention, so a failed fetch (or a room with no power) yields an empty list
     * and the composer simply does not open a picker.
     */
    members: async () => {
      if (!activeRoom) return []
      try {
        const payload = await apiJson('/api/room/members')
        return Array.isArray(payload?.members) ? payload.members.map((m) => String(m.name)) : []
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
    sendText: (text, quote) =>
      botMode ? Promise.resolve({ ok: true, message: sendBotText(text, quote) }) : postMessage(text, quote, null),
    sendFiles: (files, kind, durationMs, onProgress) =>
      botMode
        ? Promise.resolve({ results: [{ ok: false, error: BOT_ONLY_TEXT }] })
        : sendFiles(files, kind, durationMs, onProgress),
    sendVoice: async (bytes, seconds, durationMs) => {
      if (botMode) return { ok: false, error: BOT_ONLY_TEXT }
      const name = sanitizeFileName('语音 ' + Math.round(Number(seconds) || 0) + '秒.webm')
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
    background: async () => {
      const stored = readBackground()
      return { url: stored.url || null, path: stored.path || '', fit: stored.fit || 'cover' }
    },
    backgroundRecents: async () => {
      const stored = readBackground()
      return stored.url ? [{ url: stored.url, path: stored.path || '' }] : []
    },
    pickBackground: async () => {
      const files = await pickFile('image/*', false)
      if (!files.length) return { ok: false, canceled: true }
      const url = await fileToDataUrl(files[0])
      const value = { url, path: files[0].name, fit: settings.plainBackgroundFit || 'cover' }
      writeBackground(value)
      settings.plainBackgroundPath = files[0].name
      saveSettings()
      return { ok: true, url, path: files[0].name }
    },
    useBackground: async (file) => {
      const stored = readBackground()
      if (!stored.url) return { ok: false, error: '这张图已经不在浏览器里了' }
      settings.plainBackgroundPath = String(file || stored.path)
      saveSettings()
      return { ok: true, url: stored.url, path: settings.plainBackgroundPath }
    },
    setBackgroundFit: async (fit) => {
      const stored = readBackground()
      stored.fit = String(fit || 'cover')
      writeBackground(stored)
      settings.plainBackgroundFit = stored.fit
      saveSettings()
      return { ok: true, fit: stored.fit }
    },
    clearBackground: async () => {
      writeBackground({ url: '', path: '', fit: 'cover' })
      settings.plainBackgroundPath = ''
      saveSettings()
      return { ok: true }
    },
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
  applyZoom(Number(settings.zoomLevel) || 0)
  /* Only now is there a workspace to put the notification prompt over — never
     on top of the login gate, which is what the user is still reading until
     this point. */
  scheduleNotificationPrompt(false, 900)
}

function installShim() {
  window.tcpchat = api
  /* Apply the saved zoom before the renderer's first paint, so a reload at a
     non-default zoom does not show one frame of the 100% layout. */
  applyZoom(Number(settings.zoomLevel) || 0)
  window.addEventListener('online', () => connect())
  window.addEventListener('offline', () =>
    setConnection({ ok: false, message: '网络已断开', connected: false }),
  )
  /* Coming back to the tab is a cheap moment to re-read the ledger: a delete in
     another window may have re-enabled files. Throttled to a minute. */
  window.addEventListener('focus', () => {
    if (session && Date.now() - filesFetchedAt > 60000) void refreshFilesState(true)
  })
}

export { api, installShim, notifyIncoming }
