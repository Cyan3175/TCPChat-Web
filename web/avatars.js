/**
 * Avatars — WeChat-style profile pictures everywhere in the shell.
 *
 * The account's avatar is one small data URL on the server (`/api/auth/profile`);
 * every other avatar comes from `GET /api/contacts`, the co-members of the rooms
 * this account is in (name → picture, plus the per-room member lists used for the
 * WeChat group-icon collages). This module owns that cache and paints it into the
 * DOM declaratively:
 *
 *   <span data-avatar-name="兰君丽">          one person's picture/initial
 *   <span data-avatar-room="<roomId>"          a group: up to four member tiles
 *          data-avatar-title="学习小组">        (or the title's initial)
 *   <span data-avatar-self>                    the signed-in account
 *
 * A MutationObserver fills anything the renderer or the room list adds later, so
 * no other module needs to know how avatars are stored. A user without a picture
 * gets a deterministic coloured initial rather than the grey default of the real
 * client, which keeps a list of unseen accounts readable.
 */

import { iconSvg } from './icons.js'

const PALETTE = [
  '#5b8def', '#57c07a', '#f0a04b', '#e8684a', '#7b68ee',
  '#2fb5c5', '#d977b8', '#8a9b6e', '#e6b422', '#6086a8',
]

const BOT_NAME = '小T'

/** A small SVG for 小T: the local bot friend, drawn once as a data URL. */
const BOT_AVATAR = (() => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">' +
    '<rect width="40" height="40" rx="5" fill="#07c160"/>' +
    '<path d="M20 8.4c-7.2 0-12.8 4.5-12.8 10.2 0 3 1.7 5.7 4.5 7.5-.3 1.5-1 2.8-2.1 3.8 2.5 0 4.7-.7 6.3-1.9 1.3.3 2.7.4 4.1.4 7.2 0 12.8-4.5 12.8-10.2S27.2 8.4 20 8.4z" fill="#fff"/>' +
    '</svg>'
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
})()

const state = {
  selfName: '',
  selfAvatar: '',
  /** lower-case name → data URL */
  avatars: new Map(),
  /** the GET /api/contacts answer, normalised */
  contacts: [],
  /** roomId → [{ name, avatar }] (co-members only; self is added when painting) */
  roomMembers: new Map(),
  roomCounts: new Map(),
  loaded: false,
  loadedAt: 0,
  inflight: null,
  selfLoadPending: false,
}

const changeHandlers = new Set()
let observer = null

function emitChange(reason) {
  for (const handler of changeHandlers) {
    try {
      handler(reason)
    } catch (err) {
      console.error('[tcpchat] avatar change handler threw', err)
    }
  }
}

/** Subscribe to "the avatar data changed" (contacts page rerenders on it). */
export function onAvatarsChange(handler) {
  if (typeof handler !== 'function') return () => {}
  changeHandlers.add(handler)
  return () => changeHandlers.delete(handler)
}

/* ------------------------------------------------------------------ */
/* Deterministic fallbacks                                             */
/* ------------------------------------------------------------------ */

function hashOf(text) {
  let hash = 0
  const value = String(text || '')
  for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) | 0
  return Math.abs(hash)
}

export function avatarColor(name) {
  return PALETTE[hashOf(String(name || '').toLowerCase()) % PALETTE.length]
}

/** The character shown on a pictureless avatar: 小T → T, Bob → B, 兰君丽 → 兰. */
export function avatarInitial(name) {
  const text = String(name == null ? '' : name).trim()
  if (text === '') return '?'
  const first = Array.from(text)[0]
  return /[a-z]/i.test(first) ? first.toUpperCase() : first
}

/** The stored picture for a display name, or ''. */
export function avatarUrlFor(name) {
  const key = String(name == null ? '' : name).toLowerCase()
  if (!key) return ''
  return state.avatars.get(key) || ''
}

/* ------------------------------------------------------------------ */
/* Painting                                                            */
/* ------------------------------------------------------------------ */

/** Paint one element as a single person's avatar. */
function paintPerson(node, name) {
  const label = String(name || '')
  node.classList.add('wx-avatar')
  node.dataset.avatarPainted = label
  const url = label === BOT_NAME ? BOT_AVATAR : avatarUrlFor(label) || (label && label.toLowerCase() === state.selfName.toLowerCase() ? state.selfAvatar : '')
  if (url) {
    node.classList.add('has-photo')
    node.style.backgroundImage = 'url("' + url + '")'
    node.style.backgroundColor = ''
    if (node.childElementCount > 0) node.replaceChildren()
    node.textContent = ''
  } else {
    node.classList.remove('has-photo')
    node.style.backgroundImage = ''
    node.style.backgroundColor = avatarColor(label)
    if (node.childElementCount > 0) node.replaceChildren()
    node.textContent = avatarInitial(label)
  }
}

function memberTile(name) {
  const tile = document.createElement('span')
  tile.className = 'wx-avatar-cell'
  const url = avatarUrlFor(name)
  if (url) {
    tile.style.backgroundImage = 'url("' + url + '")'
  } else {
    tile.style.backgroundColor = avatarColor(name)
    tile.textContent = avatarInitial(name)
  }
  tile.title = name
  return tile
}

/** Paint one element as a group avatar (WeChat's member-tile collage). */
function paintRoom(node, roomId) {
  const title = String(node.dataset.avatarTitle || '')
  node.classList.add('wx-avatar', 'wx-avatar-room')
  node.dataset.avatarPainted = 'room:' + roomId
  const members = state.roomMembers.get(roomId) || []
  /* The collage shows the account itself first (WeChat includes you), then the
     other members; the contacts payload deliberately leaves self out. */
  const people = []
  if (state.selfName) people.push(state.selfName)
  for (const member of members) {
    if (!member || !member.name) continue
    if (member.name.toLowerCase() === state.selfName.toLowerCase()) continue
    people.push(member.name)
  }
  const tiles = people.slice(0, 4)
  node.replaceChildren()
  node.style.backgroundImage = ''
  node.classList.remove('collage-1', 'collage-2', 'collage-3', 'collage-4')
  if (tiles.length >= 2) {
    node.classList.add('collage', 'collage-' + tiles.length)
    node.style.backgroundColor = '#d8d8d8'
    node.textContent = ''
    for (const name of tiles) node.append(memberTile(name))
    return
  }
  node.classList.remove('collage')
  node.style.backgroundColor = avatarColor(title || '群聊')
  node.textContent = avatarInitial(title || '群')
}

function fillElement(node) {
  if (!(node instanceof Element)) return
  if (node.hasAttribute('data-avatar-self')) {
    node.classList.add('wx-avatar')
    paintPerson(node, state.selfName || node.dataset.avatarName || '')
    return
  }
  const room = node.getAttribute('data-avatar-room')
  if (room) {
    paintRoom(node, room)
    return
  }
  if (node.hasAttribute('data-avatar-name')) paintPerson(node, node.dataset.avatarName)
}

function fillTree(root) {
  if (!(root instanceof Element)) return
  if (
    root.hasAttribute('data-avatar-name') ||
    root.hasAttribute('data-avatar-room') ||
    root.hasAttribute('data-avatar-self')
  ) {
    fillElement(root)
  }
  for (const node of root.querySelectorAll('[data-avatar-name],[data-avatar-room],[data-avatar-self]')) {
    fillElement(node)
  }
}

/** Repaint every avatar currently in the document. */
export function refreshAvatars(root = document.body) {
  fillTree(root)
}

function watchDom() {
  if (observer) return
  observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType === 1) fillTree(node)
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

/* ------------------------------------------------------------------ */
/* Data                                                               */
/* ------------------------------------------------------------------ */

function applyContacts(payload) {
  const list = Array.isArray(payload && payload.contacts) ? payload.contacts : []
  const avatars = new Map()
  const contacts = []
  for (const row of list) {
    if (!row || typeof row.name !== 'string' || row.name === '') continue
    const avatar = typeof row.avatar === 'string' ? row.avatar : ''
    const shared = Array.isArray(row.sharedRooms) ? row.sharedRooms.filter((id) => typeof id === 'string') : []
    contacts.push({
      name: row.name,
      avatar,
      admin: row.admin === true,
      sharedRooms: shared,
      lastJoined: typeof row.lastJoined === 'string' ? row.lastJoined : '',
    })
    if (avatar) avatars.set(row.name.toLowerCase(), avatar)
  }
  contacts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const roomMembers = new Map()
  const roomCounts = new Map()
  const source = payload && payload.roomMembers && typeof payload.roomMembers === 'object' ? payload.roomMembers : {}
  for (const [room, rows] of Object.entries(source)) {
    if (typeof room !== 'string' || !Array.isArray(rows)) continue
    const members = []
    for (const row of rows) {
      if (!row || typeof row.name !== 'string' || row.name === '') continue
      const avatar = typeof row.avatar === 'string' ? row.avatar : ''
      members.push({ name: row.name, avatar })
      if (avatar) avatars.set(row.name.toLowerCase(), avatar)
    }
    roomMembers.set(room, members)
    roomCounts.set(room, members.length + 1 < 0 ? 0 : members.length + 1)
  }

  state.contacts = contacts
  state.avatars = avatars
  state.roomMembers = roomMembers
  state.roomCounts = roomCounts
  state.loaded = true
  state.loadedAt = Date.now()
}

function applySelfProfile(payload) {
  if (!payload || typeof payload !== 'object') return
  const name = typeof payload.name === 'string' ? payload.name : state.selfName
  if (name) state.selfName = name
  state.selfAvatar = typeof payload.avatar === 'string' && payload.avatar.startsWith('data:image/') ? payload.avatar : ''
  if (state.selfAvatar) state.avatars.set(state.selfName.toLowerCase(), state.selfAvatar)
}

/** Read the signed-in account's own profile (avatar included). */
export async function refreshSelfProfile() {
  if (state.selfLoadPending) return
  const tcpchat = typeof window !== 'undefined' ? window.tcpchat : null
  if (!tcpchat || !tcpchat.account || !tcpchat.account.current()) return
  state.selfLoadPending = true
  try {
    const payload = await tcpchat.account.profile()
    applySelfProfile(payload)
    refreshAvatars()
    emitChange('self')
  } catch {
    /* No profile route (older Worker) or offline: initials stay. */
  } finally {
    state.selfLoadPending = false
  }
}

/** Read the co-member directory (avatars + room member lists). Throttled. */
export async function refreshSocial(options) {
  const opts = options || {}
  const tcpchat = typeof window !== 'undefined' ? window.tcpchat : null
  if (!tcpchat || !tcpchat.account || !tcpchat.account.current()) return
  if (state.inflight) return state.inflight
  if (!opts.force && state.loaded && Date.now() - state.loadedAt < (opts.maxAgeMs || 45000)) return
  if (!state.selfName) state.selfName = tcpchat.account.current().name || ''
  state.inflight = (async () => {
    try {
      const payload = await tcpchat.account.contacts()
      applyContacts(payload)
      if (!state.selfName) {
        const current = tcpchat.account.current()
        if (current) state.selfName = current.name
      }
      refreshAvatars()
      emitChange('contacts')
    } catch {
      /* Contacts are decoration; a failure leaves the initial avatars. */
    } finally {
      state.inflight = null
    }
  })()
  return state.inflight
}

/** Save a new picture for the signed-in account. @param {string} dataUrl */
export async function setSelfAvatar(dataUrl) {
  const tcpchat = typeof window !== 'undefined' ? window.tcpchat : null
  if (!tcpchat || !tcpchat.account) throw new Error('还没有登录')
  const payload = await tcpchat.account.setAvatar(String(dataUrl || ''))
  const avatar = payload && typeof payload.avatar === 'string' ? payload.avatar : ''
  state.selfAvatar = avatar
  if (state.selfName) {
    if (avatar) state.avatars.set(state.selfName.toLowerCase(), avatar)
    else state.avatars.delete(state.selfName.toLowerCase())
  }
  refreshAvatars()
  emitChange('self')
  return avatar
}

/* ------------------------------------------------------------------ */
/* Queries used by the shell and the contacts page                     */
/* ------------------------------------------------------------------ */

export function selfName() {
  return state.selfName
}

export function selfAvatar() {
  return state.selfAvatar
}

export function contactsList() {
  return state.contacts.slice()
}

export function roomMemberNames(roomId) {
  const members = state.roomMembers.get(roomId) || []
  return members.map((member) => member.name)
}

export function roomMemberCount(roomId) {
  const count = state.roomCounts.get(roomId)
  if (typeof count === 'number') return count
  return 0
}

export function contactsLoaded() {
  return state.loaded
}

/** Who shares each room with the account: roomId → contact names. */
export function contactsByRoom() {
  const map = new Map()
  for (const contact of state.contacts) {
    for (const roomId of contact.sharedRooms) {
      if (!map.has(roomId)) map.set(roomId, [])
      map.get(roomId).push(contact.name)
    }
  }
  return map
}

/* ------------------------------------------------------------------ */
/* Install                                                            */
/* ------------------------------------------------------------------ */

let installed = false

export function installAvatars() {
  if (installed) return
  installed = true
  watchDom()
  refreshAvatars()

  const tcpchat = typeof window !== 'undefined' ? window.tcpchat : null
  if (tcpchat && typeof tcpchat.on === 'function') {
    tcpchat.on('account-ready', (info) => {
      if (info && typeof info.name === 'string' && info.name) state.selfName = info.name
      void refreshSelfProfile()
      void refreshSocial({ force: true })
    })
    tcpchat.on('room-changed', () => {
      /* A new room can bring members the directory has not seen yet. */
      void refreshSocial({ maxAgeMs: 15000 })
    })
  }
  window.addEventListener('focus', () => {
    void refreshSocial({ maxAgeMs: 45000 })
  })
  /* The shell asks for the bot glyph directly; export the constant through a
     function so nothing else duplicates it. */
}

export { BOT_AVATAR, BOT_NAME }

/** Replace one avatar image element's mark with the group-collage path. */
export function botAvatarUrl() {
  return BOT_AVATAR
}

/** A tiny preview block for the "add avatar" dialog: icon + two lines. */
export function avatarIconSvg(name) {
  return iconSvg(name)
}
