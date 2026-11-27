/**
 * The WeChat-style layout and skin for the existing shell.
 *
 * This module only arranges and paints the pages the app already had: the room
 * list becomes WeChat's chat list, the chat view becomes WeChat's conversation
 * pane, and on phones the same two views become full-screen pages (list, then
 * conversation with a back button). It does not add pages or new functional
 * surfaces — settings, search, room management, calls, the emoji panel and the
 * composer all keep their original controls and handlers.
 *
 * It sits between the existing web shim (which owns rooms, messages and the
 * socket) and the DOM: switching rooms still goes through the shim's own
 * handlers, and the shell reacts to `room-changed` instead of duplicating the
 * logic.
 */

import { fillIcons, iconSvg } from './icons.js'
import {
  installAvatars,
  refreshAvatars,
  refreshSocial,
  setSelfAvatar,
} from './avatars.js'

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id)
const qsa = (selector) => Array.from(document.querySelectorAll(selector))

function isMobile() {
  return window.matchMedia('(max-width: 720px)').matches
}

let toastTimer = null

/** A small toast in the app's visual language (the renderer has its own). */
export function wxToast(text, bad = false, timeout = 3200) {
  const box = $('toasts')
  if (!box || !text) return
  const node = document.createElement('div')
  node.className = 'toast' + (bad ? ' bad' : '')
  node.textContent = String(text)
  box.append(node)
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    node.classList.add('is-out')
    setTimeout(() => node.remove(), 220)
  }, timeout)
  const all = box.querySelectorAll('.toast')
  if (all.length > 3) all[0].remove()
}

function tcpchat() {
  return window.tcpchat || null
}

/* ------------------------------------------------------------------ */
/* View state: the two existing views, list and conversation           */
/* ------------------------------------------------------------------ */

/** 'chats' | 'chat' */
let view = 'chats'

/** Switch which of the two existing views a phone shows. */
export function go(next) {
  if (next !== 'chats' && next !== 'chat') return
  view = next
  document.body.dataset.wxView = next
  if (next === 'chats') void refreshSocial({ maxAgeMs: 15000 })
}

/* ------------------------------------------------------------------ */
/* Conversation header                                                 */
/* ------------------------------------------------------------------ */

let botMode = false
let activeRoom = ''

function paintChatHeader() {
  const title = $('titlebar-room')
  const tcp = tcpchat()
  if (!title || !tcp) return
  botMode = Boolean(tcp.rooms && tcp.rooms.isBot && tcp.rooms.isBot())
  activeRoom = tcp.rooms && tcp.rooms.active ? tcp.rooms.active() : ''
  if (botMode) {
    title.textContent = '小T'
    title.hidden = false
    return
  }
  if (!activeRoom) {
    title.textContent = ''
    title.hidden = true
    return
  }
  const roomTitle = (tcp.rooms && tcp.rooms.title && tcp.rooms.title(activeRoom)) || ''
  title.textContent = roomTitle
  title.hidden = roomTitle === ''
}

/* ------------------------------------------------------------------ */
/* History cutoff hint                                                 */
/* ------------------------------------------------------------------ */

function paintHistoryHint(info) {
  const hint = $('wx-history-hint')
  if (!hint) return
  const gated = Boolean(info && info.gated)
  if (!gated) {
    hint.classList.add('hidden')
    hint.textContent = ''
    return
  }
  const hidden = Number(info.hidden) || 0
  hint.textContent =
    hidden > 0
      ? '你加入群聊前的 ' + hidden + ' 条消息已隐藏（新成员看不到入群前的聊天）'
      : '你加入群聊前的消息已隐藏（新成员看不到入群前的聊天）'
  hint.classList.remove('hidden')
}

/* ------------------------------------------------------------------ */
/* Chat-list search                                                    */
/* ------------------------------------------------------------------ */

function filterChatList(rawQuery) {
  const query = String(rawQuery || '').trim().toLowerCase()
  const list = $('room-list')
  let visible = 0
  if (list) {
    for (const item of list.querySelectorAll('.room-item')) {
      const title = (item.querySelector('.room-item-title')?.textContent || '').toLowerCase()
      const hit = query === '' || title.includes(query)
      item.hidden = !hit
      if (hit) visible += 1
    }
    const empty = list.querySelector('.wx-search-empty')
    if (query !== '' && visible === 0) {
      if (!empty) {
        const node = document.createElement('p')
        node.className = 'wx-search-empty room-empty'
        node.textContent = '没有找到相关聊天'
        list.append(node)
      }
    } else if (empty) {
      empty.remove()
    }
  }
  const friend = $('bot-friend-item')
  if (friend) friend.hidden = query !== '' && !'小t'.includes(query) && !query.includes('小')
}

/* ------------------------------------------------------------------ */
/* ＋ panel: the composer's existing actions in WeChat's grid shape     */
/* ------------------------------------------------------------------ */

function closePlusPanel() {
  $('wx-plus-panel')?.classList.add('hidden')
}

function togglePlusPanel() {
  const panel = $('wx-plus-panel')
  if (!panel) return
  const willOpen = panel.classList.contains('hidden')
  if (willOpen) {
    const emoji = $('emoji-panel')
    if (emoji && !emoji.classList.contains('hidden')) $('btn-emoji')?.click()
    panel.classList.remove('hidden')
  } else {
    panel.classList.add('hidden')
  }
}

async function pickAndSendFiles(kind) {
  const tcp = tcpchat()
  if (!tcp || !tcp.files || !tcp.chat) return
  closePlusPanel()
  let files = []
  try {
    files = await tcp.files.pick(kind)
  } catch (err) {
    wxToast(err && err.message ? err.message : '选择文件失败', true)
    return
  }
  if (!Array.isArray(files) || files.length === 0) return
  try {
    const result = await tcp.chat.sendFiles(files, typeof kind === 'number' ? kind : 0)
    const results = Array.isArray(result && result.results) ? result.results : []
    const failed = results.find((row) => row && row.ok === false)
    if (failed) wxToast(failed.error || '发送失败', true)
    else wxToast('已发送 ' + files.length + ' 个文件')
  } catch (err) {
    wxToast(err && err.message ? err.message : '发送失败', true)
  }
}

function onPlusAction(action) {
  switch (action) {
    case 'album':
    case 'camera':
      void pickAndSendFiles(2)
      break
    case 'file':
      void pickAndSendFiles('')
      break
    case 'music':
      void pickAndSendFiles(4)
      break
    default:
      break
  }
}

/* ------------------------------------------------------------------ */
/* Avatar upload (inside the existing settings dialog)                 */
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
    wxToast('头像已更新')
  } catch (err) {
    wxToast(err && err.message ? err.message : '头像更新失败', true)
  }
}

/**
 * Add the avatar row to the existing settings dialog when it opens.
 *
 * The dialog is the renderer's; it is rebuilt on every open, so this watches
 * for a fresh `.modal-body` that belongs to the settings card (`#set-ui` is its
 * own control) and prepends one group. Nothing else in the dialog is touched.
 */
function installSettingsAvatar() {
  const seen = new WeakSet()
  const observer = new MutationObserver(() => {
    for (const body of document.querySelectorAll('.modal-mask .modal .modal-body')) {
      if (seen.has(body)) continue
      const modal = body.closest('.modal')
      if (!modal || !modal.querySelector('#set-ui') || body.querySelector('#wx-avatar-setting')) {
        seen.add(body)
        continue
      }
      seen.add(body)
      const group = document.createElement('div')
      group.className = 'settings-group'
      group.id = 'wx-avatar-setting'
      group.innerHTML =
        '<div class="settings-group-title">头像</div>' +
        '<div class="wx-avatar-setting">' +
        '<span class="wx-avatar wx-avatar-setting-preview" data-avatar-self="1"></span>' +
        '<div class="wx-avatar-setting-copy">' +
        '<button class="btn" id="wx-avatar-pick" type="button">更换头像</button>' +
        '<div class="caption">选择一张图片，会裁成正方形小图保存在账号里，并显示在会话和消息旁。</div>' +
        '</div>' +
        '</div>'
      body.prepend(group)
      group.querySelector('#wx-avatar-pick')?.addEventListener('click', () => void pickAvatar())
      refreshAvatars(group)
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

let installed = false

export function installShell() {
  if (installed) return
  installed = true

  fillIcons()
  /* The renderer's four tool buttons ship emoji glyphs; the WeChat toolbar is
     monochrome, so paint SVG icons over them. The original glyph stays in the
     DOM (visually hidden) because the renderer's voice-recording state rewrites
     the button's text and the e2e suite also pins the 😊 label. */
  const toolIcons = {
    'btn-emoji': ['smiley', '😊'],
    'btn-attach': ['folder', '📎'],
    'btn-voice': ['mic', '🎤'],
    'btn-call': ['phone', '📞'],
  }
  const paintToolIcon = (button, name, glyph) => {
    button.innerHTML = iconSvg(name) + '<span class="wx-tool-glyph" aria-hidden="true">' + glyph + '</span>'
  }
  for (const [id, [name, glyph]] of Object.entries(toolIcons)) {
    const button = $(id)
    if (button) paintToolIcon(button, name, glyph)
  }
  const voiceButton = $('btn-voice')
  if (voiceButton) {
    new MutationObserver(() => {
      if (voiceButton.classList.contains('recording')) return
      if (voiceButton.querySelector('svg')) return
      paintToolIcon(voiceButton, 'mic', '🎤')
    }).observe(voiceButton, { childList: true })
  }
  installAvatars()
  installSettingsAvatar()

  /* Rail: the avatar opens the existing settings dialog (its avatar row lets
     the account change the picture); the chat icon returns a phone to the list. */
  $('wx-rail-avatar')?.addEventListener('click', () => $('btn-settings')?.click())
  $('wx-nav-chats')?.addEventListener('click', () => go('chats'))

  /* The room-list search field. */
  const chatSearchInput = $('wx-chat-search-input')
  if (chatSearchInput) {
    chatSearchInput.addEventListener('input', () => filterChatList(chatSearchInput.value))
    chatSearchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        chatSearchInput.value = ''
        filterChatList('')
        chatSearchInput.blur()
      }
    })
  }
  $('wx-chat-search-btn')?.addEventListener('click', () => {
    const page = $('room-sidebar')
    if (!page) return
    const searching = page.classList.toggle('wx-searching')
    if (searching) {
      chatSearchInput?.focus()
      chatSearchInput?.select()
    } else {
      if (chatSearchInput) chatSearchInput.value = ''
      filterChatList('')
    }
  })

  /* Conversation header. */
  $('wx-chat-back')?.addEventListener('click', () => go('chats'))

  /* On a phone the list is a page of its own: tapping a chat opens the
     conversation page. The shim only emits room-changed when the room changes,
     so tapping the room that is already open still has to navigate. */
  const openChatOnPhone = (event) => {
    if (!isMobile()) return
    if (event.target.closest && event.target.closest('.room-item-del')) return
    const row = event.target.closest('#bot-friend-item') || event.target.closest('.room-item')
    if (!row) return
    if (row.id === 'bot-friend-item' || row.classList.contains('is-active')) go('chat')
  }
  $('wx-chat-scroll')?.addEventListener('click', openChatOnPhone)

  /* Composer extras. */
  $('btn-plus')?.addEventListener('click', (event) => {
    event.stopPropagation()
    togglePlusPanel()
  })
  $('btn-emoji')?.addEventListener('click', () => closePlusPanel())
  for (const item of qsa('[data-plus]')) {
    item.addEventListener('click', () => onPlusAction(item.dataset.plus))
  }
  const composerInput = $('composer-input')
  const syncComposerState = () => {
    if (!composerInput) return
    document.body.classList.toggle('wx-composer-has-text', composerInput.value.trim() !== '')
  }
  if (composerInput) {
    composerInput.addEventListener('input', syncComposerState)
    composerInput.addEventListener('focus', () => closePlusPanel())
    /* The renderer clears the textarea programmatically after a send (and on a
       room switch), which fires no input event; re-sync on those paths so the
       phone's ＋/发送 toggle never sticks. */
    $('btn-send')?.addEventListener('click', () => setTimeout(syncComposerState, 0))
    composerInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        setTimeout(syncComposerState, 0)
      }
    })
  }
  tcpchat()?.on?.('room-changed', () => setTimeout(syncComposerState, 0))

  document.addEventListener('click', (event) => {
    const panel = $('wx-plus-panel')
    const plusButton = $('btn-plus')
    if (
      panel &&
      !panel.classList.contains('hidden') &&
      !panel.contains(event.target) &&
      !(plusButton && plusButton.contains(event.target))
    ) {
      panel.classList.add('hidden')
    }
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    closePlusPanel()
    const page = $('room-sidebar')
    if (page && page.classList.contains('wx-searching')) {
      page.classList.remove('wx-searching')
      if (chatSearchInput) chatSearchInput.value = ''
      filterChatList('')
    }
  })

  /* The shim's events drive everything that depends on server state. */
  const tcp = tcpchat()
  if (tcp && typeof tcp.on === 'function') {
    tcp.on('account-ready', () => {
      paintChatHeader()
      go('chats')
    })
    tcp.on('room-changed', (info) => {
      closePlusPanel()
      paintChatHeader()
      if (info && info.room) {
        go(isMobile() ? 'chat' : 'chats')
      } else {
        go('chats')
        paintHistoryHint(null)
      }
    })
    tcp.on('permissions-changed', () => paintChatHeader())
    tcp.on('history-gated', (info) => paintHistoryHint(info))
    tcp.on('messages-reset', () => paintHistoryHint(null))
    tcp.on('error', (text) => {
      if (typeof text === 'string' && text) wxToast(text, true)
    })
  }
  /* Mobile placeholder: the desktop keeps the renderer's full hint (the e2e
     suite checks it there), a phone shows a one-line placeholder. */
  const paintComposerPlaceholder = () => {
    const input = $('composer-input')
    if (!input || !isMobile()) return
    const bot = Boolean(tcp && tcp.rooms && tcp.rooms.isBot && tcp.rooms.isBot())
    if (input.disabled) {
      if (!bot) input.placeholder = '先新建或加入一个房间'
      return
    }
    input.placeholder = '输入消息'
  }
  tcp?.on?.('room-changed', () => paintComposerPlaceholder())

  const media = window.matchMedia('(max-width: 720px)')
  const onBreakpoint = () => {
    if (!media.matches && view === 'chat') go('chats')
    paintChatHeader()
    paintComposerPlaceholder()
  }
  if (media.addEventListener) media.addEventListener('change', onBreakpoint)

  window.__wxShell = {
    go,
    toast: wxToast,
    repaintHeader: paintChatHeader,
    /* Test/diagnostic hook: the same resize+upload path the avatar button uses,
       without a native file-picker dialog. */
    uploadAvatar: async (file) => {
      const dataUrl = await avatarDataUrlFromFile(file)
      await setSelfAvatar(dataUrl)
      refreshAvatars()
      return dataUrl
    },
  }
  go(isMobile() ? 'chats' : 'chats')
  paintChatHeader()
  paintComposerPlaceholder()
}
