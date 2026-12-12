/**
 * Avatars — the one feature kept from the WeChat round, on the original UI.
 *
 * The account's avatar is a small data URL on the server
 * (`GET/POST /api/auth/profile`); other people's avatars come from
 * `GET /api/contacts`, the co-members of this account's rooms. This module owns
 * both caches and paints them into the existing DOM declaratively:
 *
 *   <span data-avatar-name="兰君丽">   one person's picture (or coloured initial)
 *   <span data-avatar-self>            the signed-in account
 *
 * Nothing else in the app changes: the avatar upload button lives inside the
 * existing settings dialog (a new group in that dialog), and the pictures show
 * up beside messages, in the online list, in the 群管理 member list and in the
 * settings row. A MutationObserver fills elements the renderer or the room list
 * creates later, so no other module needs to know how avatars are stored.
 */

const PALETTE = [
  '#5b8def', '#57c07a', '#f0a04b', '#e8684a', '#7b68ee',
  '#2fb5c5', '#d977b8', '#8a9b6e', '#e6b422', '#6086a8',
]

const state = {
  selfName: '',
  selfAvatar: '',
  /** lower-case name → data URL */
  avatars: new Map(),
  loaded: false,
  loadedAt: 0,
  inflight: null,
  selfLoadPending: false,
}

let observer = null
let installed = false

function tcpchat() {
  return typeof window !== 'undefined' ? window.tcpchat : null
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

/** The character shown on a pictureless avatar: Bob → B, 兰君丽 → 兰. */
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
  const url = state.avatars.get(key)
  if (url) return url
  if (state.selfName && key === state.selfName.toLowerCase()) return state.selfAvatar
  return ''
}

/* ------------------------------------------------------------------ */
/* Painting                                                            */
/* ------------------------------------------------------------------ */

function paintPerson(node, name) {
  const label = String(name || '')
  node.dataset.avatarPainted = label
  const url = avatarUrlFor(label)
  if (url) {
    node.classList.add('has-avatar')
    node.style.backgroundImage = 'url("' + url + '")'
    node.style.backgroundColor = ''
    if (node.childElementCount > 0) node.replaceChildren()
    node.textContent = ''
  } else {
    node.classList.remove('has-avatar')
    node.style.backgroundImage = ''
    node.style.backgroundColor = avatarColor(label)
    if (node.childElementCount > 0) node.replaceChildren()
    node.textContent = avatarInitial(label)
  }
}

function fillElement(node) {
  if (!(node instanceof Element)) return
  if (node.hasAttribute('data-avatar-self')) {
    paintPerson(node, state.selfName || node.dataset.avatarName || '')
    return
  }
  if (node.hasAttribute('data-avatar-name')) paintPerson(node, node.dataset.avatarName)
}

function fillTree(root) {
  if (!(root instanceof Element)) return
  if (root.hasAttribute('data-avatar-name') || root.hasAttribute('data-avatar-self')) fillElement(root)
  for (const node of root.querySelectorAll('[data-avatar-name],[data-avatar-self]')) fillElement(node)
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
  for (const row of list) {
    if (!row || typeof row.name !== 'string' || row.name === '') continue
    const avatar = typeof row.avatar === 'string' ? row.avatar : ''
    if (avatar) avatars.set(row.name.toLowerCase(), avatar)
  }
  state.avatars = avatars
  state.loaded = true
  state.loadedAt = Date.now()
}

function applySelfProfile(payload) {
  if (!payload || typeof payload !== 'object') return
  const name = typeof payload.name === 'string' ? payload.name : state.selfName
  if (name) state.selfName = name
  state.selfAvatar =
    typeof payload.avatar === 'string' && payload.avatar.startsWith('data:image/') ? payload.avatar : ''
  if (state.selfAvatar && state.selfName) state.avatars.set(state.selfName.toLowerCase(), state.selfAvatar)
}

/** Read the signed-in account's own profile (avatar included). */
export async function refreshSelfProfile() {
  if (state.selfLoadPending) return
  const tcp = tcpchat()
  if (!tcp || !tcp.account || !tcp.account.current()) return
  state.selfLoadPending = true
  try {
    const payload = await tcp.account.profile()
    applySelfProfile(payload)
    refreshAvatars()
  } catch {
    /* older Worker without the profile route, or offline: initials stay */
  } finally {
    state.selfLoadPending = false
  }
}

/** Read the co-member avatar directory. Throttled and failure-tolerant. */
export async function refreshSocial(options) {
  const opts = options || {}
  const tcp = tcpchat()
  if (!tcp || !tcp.account || !tcp.account.current()) return
  if (state.inflight) return state.inflight
  if (!opts.force && state.loaded && Date.now() - state.loadedAt < (opts.maxAgeMs || 45000)) return
  if (!state.selfName) {
    const current = tcp.account.current()
    if (current) state.selfName = current.name
  }
  state.inflight = (async () => {
    try {
      const payload = await tcp.account.contacts()
      applyContacts(payload)
      refreshAvatars()
    } catch {
      /* avatars are decoration; a failure leaves the coloured initials */
    } finally {
      state.inflight = null
    }
  })()
  return state.inflight
}

/** Save a new picture for the signed-in account. @param {string} dataUrl */
export async function setSelfAvatar(dataUrl) {
  const tcp = tcpchat()
  if (!tcp || !tcp.account) throw new Error('还没有登录')
  const payload = await tcp.account.setAvatar(String(dataUrl || ''))
  const avatar = payload && typeof payload.avatar === 'string' ? payload.avatar : ''
  state.selfAvatar = avatar
  if (state.selfName) {
    if (avatar) state.avatars.set(state.selfName.toLowerCase(), avatar)
    else state.avatars.delete(state.selfName.toLowerCase())
  }
  refreshAvatars()
  return avatar
}

/* ------------------------------------------------------------------ */
/* Avatar upload                                                       */
/* ------------------------------------------------------------------ */

function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('这张图片无法读取'))
    }
    image.src = url
  })
}

/** Centre-crop to a square and encode small enough for the profile cap. */
async function avatarDataUrlFromFile(file) {
  const image = await readImageFile(file)
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器无法处理这张图片')
  const scale = Math.max(size / image.width, size / image.height || 1)
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const dx = Math.round((size - width) / 2)
  const dy = Math.round((size - height) / 2)
  ctx.fillStyle = '#f2f2f2'
  ctx.fillRect(0, 0, size, size)
  ctx.drawImage(image, dx, dy, width, height)
  let quality = 0.85
  let dataUrl = canvas.toDataURL('image/jpeg', quality)
  while (dataUrl.length > 39000 && quality > 0.4) {
    quality -= 0.12
    dataUrl = canvas.toDataURL('image/jpeg', quality)
  }
  if (dataUrl.length > 39000) throw new Error('头像图片太大，换一张小一点的吧')
  return dataUrl
}

/** The renderer's own toasts live in overlays.js; the page must not import it
    here, so this small notice duplicates the same DOM shape. */
function notice(text, bad) {
  const box = document.getElementById('toasts')
  if (!box || !text) return
  const node = document.createElement('div')
  node.className = 'toast' + (bad ? ' bad' : '')
  node.textContent = String(text)
  box.append(node)
  setTimeout(() => node.remove(), 3200)
}

async function pickAvatar() {
  const tcp = tcpchat()
  if (!tcp || !tcp.files) return
  let files = []
  try {
    files = await tcp.files.pick(2)
  } catch {
    return
  }
  if (!Array.isArray(files) || files.length === 0) return
  try {
    const dataUrl = await avatarDataUrlFromFile(files[0])
    await setSelfAvatar(dataUrl)
    refreshAvatars()
    notice('头像已更新')
    const preview = document.querySelector('.avatar-setting-preview')
    if (preview) refreshAvatars(preview.parentElement || document.body)
  } catch (err) {
    notice(err && err.message ? err.message : '头像更新失败', true)
  }
}

/* ------------------------------------------------------------------ */
/* The avatar row inside the existing settings dialog                  */
/* ------------------------------------------------------------------ */

function installSettingsAvatar() {
  const seen = new WeakSet()
  const dialogObserver = new MutationObserver(() => {
    for (const body of document.querySelectorAll('.modal-mask .modal .modal-body')) {
      if (seen.has(body)) continue
      const modal = body.closest('.modal')
      /* #set-save identifies the settings dialog now that the style picker
         (#set-ui) is gone; the add/confirm dialogs do not have it. */
      if (!modal || !modal.querySelector('#set-save') || body.querySelector('#avatar-setting')) {
        seen.add(body)
        continue
      }
      seen.add(body)
      const group = document.createElement('div')
      group.className = 'settings-group'
      group.id = 'avatar-setting'
      group.innerHTML =
        '<div class="settings-group-title">头像</div>' +
        '<div class="avatar-setting">' +
        '<span class="avatar-setting-preview" data-avatar-self="1"></span>' +
        '<div class="avatar-setting-copy">' +
        '<button class="btn" id="avatar-pick" type="button">更换头像</button>' +
        '<div class="caption">选择一张图片，会裁成正方形小图保存在账号里，并显示在消息、在线列表和群成员列表里。</div>' +
        '</div>' +
        '</div>'
      body.prepend(group)
      group.querySelector('#avatar-pick')?.addEventListener('click', () => void pickAvatar())
      refreshAvatars(group)
    }
  })
  dialogObserver.observe(document.body, { childList: true, subtree: true })
}

/* ------------------------------------------------------------------ */
/* Install                                                            */
/* ------------------------------------------------------------------ */

export function installAvatars() {
  if (installed) return
  installed = true
  watchDom()
  refreshAvatars()
  installSettingsAvatar()

  const tcp = tcpchat()
  if (tcp && typeof tcp.on === 'function') {
    tcp.on('account-ready', (info) => {
      if (info && typeof info.name === 'string' && info.name) state.selfName = info.name
      void refreshSelfProfile()
      void refreshSocial({ force: true })
    })
    /* A room switch can bring members the directory has not seen yet. */
    tcp.on('room-changed', () => void refreshSocial({ maxAgeMs: 15000 }))
    /* A message from somebody missing from the cache means the membership
       changed since the last directory read (or this page just met them); read
       the directory again so the picture replaces the coloured initial. */
    tcp.on('message-added', (message) => {
      const from = message && message.from
      if (!from || state.inflight) return
      if (avatarUrlFor(from)) return
      if (state.loaded && Date.now() - state.loadedAt < 3000) return
      void refreshSocial({ maxAgeMs: 3000 })
    })
  }
  window.addEventListener('focus', () => void refreshSocial({ maxAgeMs: 45000 }))
  window.__avatarShell = {
    uploadAvatar: async (file) => {
      const dataUrl = await avatarDataUrlFromFile(file)
      await setSelfAvatar(dataUrl)
      refreshAvatars()
      return dataUrl
    },
    refresh: () => {
      void refreshSelfProfile()
      void refreshSocial({ force: true })
    },
  }
}
