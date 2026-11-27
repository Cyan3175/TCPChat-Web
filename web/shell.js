/**
 * The WeChat shell: view state, the icon rail / bottom tabs, the conversation
 * header, the ＋ panel, the 我 page and the avatar upload flow.
 *
 * It sits between the existing web shim (which owns rooms, messages and the
 * socket) and the DOM: it never talks to the Worker directly except through the
 * small `window.tcpchat` extensions, and it never re-implements room opening —
 * clicking a chat row still goes through the shim's own handler, and the shell
 * reacts to `room-changed` instead. That keeps one code path for switching rooms.
 */

import { fillIcons, iconSvg } from './icons.js'
import {
  installAvatars,
  refreshAvatars,
  refreshSocial,
  refreshSelfProfile,
  selfName,
  contactsLoaded,
  roomMemberCount,
  avatarUrlFor,
  onAvatarsChange,
  setSelfAvatar,
} from './avatars.js'
import {
  installContacts,
  refreshContactsPage,
  openContactProfile,
  hideContactSheet,
  setContactsSearch,
} from './contacts.js'

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id)
const qs = (selector) => document.querySelector(selector)
const qsa = (selector) => Array.from(document.querySelectorAll(selector))

function isMobile() {
  return window.matchMedia('(max-width: 720px)').matches
}

let toastTimer = null

/** A renderer-independent toast in the same visual language as the app's. */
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
  /* Never let toasts stack up forever when a burst of failures arrives. */
  const all = box.querySelectorAll('.toast')
  if (all.length > 3) all[0].remove()
}

function tcpchat() {
  return window.tcpchat || null
}

/* ------------------------------------------------------------------ */
/* View state                                                          */
/* ------------------------------------------------------------------ */

/** chats | contacts | discover | me | chat | profile */
let view = 'chats'
/** Where a mobile back button returns to. */
let backView = 'chats'

export function currentView() {
  return view
}

/**
 * Switch the shell's page.
 * @param {'chats'|'contacts'|'discover'|'me'|'chat'|'profile'} next
 */
export function go(next) {
  if (!next) return
  const previous = view
  if (next !== 'chat' && next !== 'profile') backView = next
  view = next
  document.body.dataset.wxView = next
  if (next === 'contacts') refreshContactsPage()
  if (next === 'me') paintMePage()
  if (next === 'discover') paintDiscoverPage()
  if (next !== 'profile') closeProfile()
  hideContactSheet()
  if (next === 'chats') {
    /* Coming back to the list: get the badge state and previews fresh. */
    void refreshSocial({ maxAgeMs: 15000 })
  }
  if (previous === 'discover' && next !== 'discover') {
    /* nothing to unwind */
  }
}

function toggleSearch(rowId, button) {
  const row = $(rowId)
  if (!row) return
  const open = row.classList.toggle('is-open')
  if (button) button.setAttribute('aria-expanded', open ? 'true' : 'false')
  const input = row.querySelector('input')
  if (open && input) input.focus()
}

/* ------------------------------------------------------------------ */
/* Conversation header                                                 */
/* ------------------------------------------------------------------ */

let botMode = false
let activeRoom = ''
let presenceCount = 0
let canManage = false
let wxSettings = null

/** A short placeholder is all a phone input row can show; the desktop keeps the
    renderer's full hint (the e2e suite checks it there). */
function paintComposerPlaceholder() {
  const input = $('composer-input')
  if (!input) return
  if (!isMobile()) return
  const tcp = tcpchat()
  const bot = Boolean(tcp && tcp.rooms && tcp.rooms.isBot && tcp.rooms.isBot())
  if (input.disabled) {
    if (!bot) input.placeholder = '先新建或加入一个房间'
    return
  }
  input.placeholder = '输入消息'
}

function paintChatHeader() {
  const title = $('titlebar-room')
  const sub = $('wx-chat-sub')
  const tcp = tcpchat()
  if (!title || !tcp) return
  const current = tcp.account && tcp.account.current ? tcp.account.current() : null
  botMode = Boolean(tcp.rooms && tcp.rooms.isBot && tcp.rooms.isBot())
  activeRoom = tcp.rooms && tcp.rooms.active ? tcp.rooms.active() : ''
  canManage = Boolean(tcp.rooms && tcp.rooms.canManage && tcp.rooms.canManage())
  if (botMode) {
    title.textContent = '小T'
    title.hidden = false
    if (sub) sub.textContent = '本地好友 · AI'
    document.body.dataset.chatKind = 'friend'
    return
  }
  if (!activeRoom) {
    title.textContent = ''
    title.hidden = true
    if (sub) sub.textContent = ''
    return
  }
  const roomTitle = (tcp.rooms && tcp.rooms.title && tcp.rooms.title(activeRoom)) || ''
  title.textContent = roomTitle
  title.hidden = roomTitle === ''
  document.body.dataset.chatKind = 'group'
  if (sub) {
    const members = roomMemberCount(activeRoom)
    const pieces = []
    if (members > 0) pieces.push(members + ' 位成员')
    if (presenceCount > 0) pieces.push('在线 ' + presenceCount)
    sub.textContent = pieces.length ? pieces.join(' · ') : current ? '' : ''
  }
}

function openMembersDrawer() {
  const panel = $('presence-panel')
  if (!panel) return
  panel.hidden = false
}

function closeMembersDrawer() {
  const panel = $('presence-panel')
  if (panel) panel.hidden = true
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
/* ＋ panel and the extra composer actions                             */
/* ------------------------------------------------------------------ */

function closePlusPanel() {
  $('wx-plus-panel')?.classList.add('hidden')
}

function togglePlusPanel() {
  const panel = $('wx-plus-panel')
  if (!panel) return
  const willOpen = panel.classList.contains('hidden')
  if (willOpen) {
    /* Only one floating composer panel at a time. */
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
    if (failed) {
      wxToast(failed.error || '发送失败', true)
    } else {
      wxToast('已发送 ' + files.length + ' 个文件')
    }
  } catch (err) {
    wxToast(err && err.message ? err.message : '发送失败', true)
  }
}

function onPlusAction(action) {
  const tcp = tcpchat()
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
    case 'location':
      wxToast('位置功能暂未开放')
      break
    case 'favorite':
      wxToast('收藏功能暂未开放')
      break
    case 'card':
      wxToast('个人名片功能暂未开放')
      break
    case 'call':
      $('btn-call')?.click()
      break
    default:
      break
  }
  if (!tcp) return
}

/* ------------------------------------------------------------------ */
/* Chat "more" menu                                                    */
/* ------------------------------------------------------------------ */

let chatMenu = null

function closeChatMenu() {
  if (chatMenu) {
    chatMenu.remove()
    chatMenu = null
  }
}

function openChatMenu(anchor) {
  closeChatMenu()
  const tcp = tcpchat()
  if (!tcp) return
  const menu = document.createElement('div')
  menu.className = 'wx-popmenu'
  const items = []
  if (tcp.rooms && tcp.rooms.active && tcp.rooms.active() && !tcp.rooms.isBot()) {
    items.push({ label: '在线成员', action: openMembersDrawer })
    if (tcp.rooms.canManage()) items.push({ label: '群管理', action: () => $('btn-room-manage')?.click() })
  }
  if (tcp.rooms && tcp.rooms.isBot()) items.push({ label: '开启新对话', action: () => $('btn-bot-new')?.click() })
  items.push({ label: '搜索聊天记录', action: () => $('btn-search')?.click() })
  items.push({ label: '设置', action: () => $('btn-settings')?.click() })
  for (const item of items) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'wx-popmenu-item'
    button.textContent = item.label
    button.addEventListener('click', () => {
      closeChatMenu()
      item.action()
    })
    menu.append(button)
  }
  document.body.append(menu)
  const rect = anchor.getBoundingClientRect()
  menu.style.top = rect.bottom + 6 + 'px'
  menu.style.right = Math.max(8, window.innerWidth - rect.right) + 'px'
  chatMenu = menu
}

/* ------------------------------------------------------------------ */
/* Profile page (contact detail)                                       */
/* ------------------------------------------------------------------ */

function closeProfile() {
  const page = $('wx-profilepage')
  if (page) page.classList.add('is-closed')
}

async function showContactProfile(contact) {
  const page = $('wx-profilepage')
  if (!page) return
  openContactProfile(contact, (roomId) => {
    void selectRoomFromShell(roomId)
  })
  page.classList.remove('is-closed')
  go('profile')
}

async function selectRoomFromShell(roomId) {
  const tcp = tcpchat()
  if (!tcp || !tcp.rooms) return
  if (tcp.rooms.active() === roomId) {
    go(isMobile() ? 'chat' : 'chats')
    return
  }
  try {
    await tcp.rooms.select(roomId)
    go(isMobile() ? 'chat' : 'chats')
  } catch {
    wxToast('进入房间失败', true)
  }
}

/* ------------------------------------------------------------------ */
/* 我 page                                                             */
/* ------------------------------------------------------------------ */

function paintMePage() {
  const tcp = tcpchat()
  if (!tcp || !tcp.account) return
  const current = tcp.account.current()
  const name = current ? current.name : selfName()
  const nameNode = $('wx-me-name')
  const idNode = $('wx-me-id')
  const adminNode = $('wx-me-admin')
  const versionNode = $('wx-me-version')
  const notifyNode = $('wx-me-notify')
  if (nameNode) nameNode.textContent = name || '—'
  if (idNode) idNode.textContent = name ? 'TCP Chat 号：' + name : ''
  if (adminNode) adminNode.hidden = !(current && current.admin)
  if (versionNode && tcp.versions) versionNode.textContent = 'v' + tcp.versions.app
  if (notifyNode) {
    const supported = 'Notification' in window
    const permission = supported ? Notification.permission : 'unsupported'
    const enabled = !wxSettings || wxSettings.notifyOnMessage !== false
    notifyNode.textContent = !supported
      ? '不支持'
      : !enabled
        ? '已关闭'
        : permission === 'granted'
          ? '已开启'
          : '未开启'
  }
  refreshAvatars()
}

/** Toggle the in-app notification switch (the browser permission flow stays in
    the renderer's settings dialog / boot prompt). */
async function toggleNotify() {
  const tcp = tcpchat()
  if (!tcp || !tcp.settings) return
  const settings = await tcp.settings.get()
  const next = settings.notifyOnMessage === false
  await tcp.settings.update({ notifyOnMessage: next })
  wxSettings = Object.assign({}, settings, { notifyOnMessage: next })
  paintMePage()
  wxToast(next ? '新消息通知已开启' : '新消息通知已关闭')
}

/* ------------------------------------------------------------------ */
/* Avatar upload                                                       */
/* ------------------------------------------------------------------ */

/** Read an image file into an <img> with a usable object URL. */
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

/**
 * Centre-crop an image to a square and encode it small enough for the server's
 * profile cap (40000 chars of data URL). 128px at quality 0.85 lands around
 * 6–10 KB for a photo and looks right in a 40–64 px avatar.
 */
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

/* ------------------------------------------------------------------ */
/* 发现 page                                                           */
/* ------------------------------------------------------------------ */

function paintDiscoverPage() {
  const count = $('wx-discover-presence')
  if (count) count.textContent = presenceCount > 0 ? String(presenceCount) : ''
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

let installed = false

export function installShell() {
  if (installed) return
  installed = true

  fillIcons()
  /* The renderer's four tool buttons ship emoji glyphs; WeChat's toolbar is
     monochrome, so paint SVG icons over them. The original glyph stays in the
     DOM (visually hidden) because the renderer's voice-recording state rewrites
     the button's text, and the e2e suite also pins the 😊 label. */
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
  /* Recording clears #btn-voice and restores it to the 🎤 glyph; put the icon
     back once the recording state is over. */
  const voiceButton = $('btn-voice')
  if (voiceButton) {
    new MutationObserver(() => {
      if (voiceButton.classList.contains('recording')) return
      if (voiceButton.querySelector('svg')) return
      paintToolIcon(voiceButton, 'mic', '🎤')
    }).observe(voiceButton, { childList: true })
  }
  installAvatars()
  installContacts({
    onOpenRoom: (roomId) => void selectRoomFromShell(roomId),
    onOpenBot: () => {
      const tcp = tcpchat()
      if (!tcp || !tcp.rooms) return
      tcp.rooms.openBot()
      go(isMobile() ? 'chat' : 'chats')
    },
    onOpenProfile: (contact) => void showContactProfile(contact),
    onToast: (text, bad) => wxToast(text, bad),
    onSelectRoomList: () => go('chats'),
  })

  /* Navigation: rail + tab bar share data-wx-go. */
  for (const button of qsa('[data-wx-go]')) {
    button.addEventListener('click', () => {
      const next = button.dataset.wxGo
      if (!next) return
      go(next)
    })
  }

  /* On a phone the room list is a page of its own: tapping a chat opens the
     conversation page. The shim only emits room-changed when the room actually
     changes, so tapping the room that is already open still has to navigate. */
  const openChatOnPhone = (event) => {
    if (!isMobile()) return
    if (event.target.closest && event.target.closest('.room-item-del')) return
    const row = event.target.closest('#bot-friend-item') || event.target.closest('.room-item')
    if (!row) return
    if (row.id === 'bot-friend-item' || row.classList.contains('is-active')) go('chat')
  }
  $('wx-chat-scroll')?.addEventListener('click', openChatOnPhone)

  /* Removing a chat on a phone: long-press the row (WeChat hides the delete
     action behind a long-press, and a permanent × on every row is not WeChat). */
  let pressTimer = null
  let longPressed = false
  const cancelPress = () => {
    if (pressTimer) {
      clearTimeout(pressTimer)
      pressTimer = null
    }
  }
  $('room-list')?.addEventListener('pointerdown', (event) => {
    if (!isMobile()) return
    const row = event.target.closest('.room-item')
    if (!row || event.target.closest('.room-item-del')) return
    longPressed = false
    cancelPress()
    pressTimer = setTimeout(() => {
      pressTimer = null
      longPressed = true
      const tcp = tcpchat()
      const room = tcp && tcp.rooms ? tcp.rooms.list().find((entry) => entry.room === row.dataset.room) : null
      if (room && tcp.rooms.remove) tcp.rooms.remove(room)
    }, 550)
  })
  $('room-list')?.addEventListener('pointerup', cancelPress)
  $('room-list')?.addEventListener('pointercancel', cancelPress)
  $('room-list')?.addEventListener('pointermove', cancelPress)
  $('room-list')?.addEventListener('click', (event) => {
    if (!longPressed) return
    longPressed = false
    event.stopPropagation()
    event.preventDefault()
  }, true)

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
  const chatSearchBtn = $('wx-chat-search-btn')
  if (chatSearchBtn) {
    chatSearchBtn.addEventListener('click', () => {
      const page = $('wx-chatpage')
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
  }

  /* Contacts search. */
  const contactsSearchBtn = $('wx-contacts-search-btn')
  const contactsSearchInput = $('wx-contacts-search-input')
  const contactsPage = $('wx-contactspage')
  if (contactsSearchBtn && contactsPage) {
    contactsSearchBtn.addEventListener('click', () => {
      const open = contactsPage.classList.toggle('wx-searching')
      if (open) {
        contactsSearchInput?.focus()
      } else {
        if (contactsSearchInput) contactsSearchInput.value = ''
        setContactsSearch('')
      }
    })
  }
  if (contactsSearchInput) {
    contactsSearchInput.addEventListener('input', () => setContactsSearch(contactsSearchInput.value))
  }
  $('wx-contacts-add')?.addEventListener('click', () => $('room-add')?.click())

  /* Conversation header. */
  $('wx-chat-back')?.addEventListener('click', () => {
    closeMembersDrawer()
    closePlusPanel()
    go('chats')
  })
  $('wx-chat-more')?.addEventListener('click', (event) => {
    event.stopPropagation()
    openChatMenu(event.currentTarget)
  })
  $('wx-chat-members')?.addEventListener('click', openMembersDrawer)
  $('wx-members-close')?.addEventListener('click', closeMembersDrawer)

  /* Subpages / profile back. */
  $('wx-discover-back')?.addEventListener('click', () => go('chats'))
  $('wx-me-back')?.addEventListener('click', () => go('chats'))
  $('wx-profile-back')?.addEventListener('click', () => {
    closeProfile()
    go(isMobile() ? 'contacts' : 'contacts')
  })

  /* Rail avatar opens the profile (我) page. */
  $('wx-rail-avatar')?.addEventListener('click', () => go('me'))
  $('wx-me-profile')?.addEventListener('click', () => void pickAvatar())
  $('wx-me-signout')?.addEventListener('click', () => $('room-signout')?.click())

  /* 我 / 发现 action rows. */
  for (const cell of qsa('[data-wx-action]')) {
    cell.addEventListener('click', () => {
      const action = cell.dataset.wxAction
      if (action === 'settings') $('btn-settings')?.click()
      else if (action === 'call') $('btn-call')?.click()
      else if (action === 'presence') openMembersDrawer()
      else if (action === 'search') $('btn-search')?.click()
      else if (action === 'notify') void toggleNotify()
      else if (action === 'about') wxToast('TCP Chat 网页版 · v' + (tcpchat()?.versions?.app || ''))
    })
  }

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
  if (composerInput) {
    composerInput.addEventListener('input', () => {
      document.body.classList.toggle('wx-composer-has-text', composerInput.value.trim() !== '')
    })
    composerInput.addEventListener('focus', () => {
      closePlusPanel()
    })
  }

  /* Close floating menus on an outside click or Escape. Sheets close through
     their own mask/close button (or Escape) — closing them from this handler
     would also close the sheet on the very click that opened it. */
  document.addEventListener('click', (event) => {
    if (chatMenu && !chatMenu.contains(event.target)) closeChatMenu()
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
    closeChatMenu()
    closePlusPanel()
    closeMembersDrawer()
    hideContactSheet()
    const page = $('wx-chatpage')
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
      paintMePage()
      paintChatHeader()
      paintComposerPlaceholder()
      go(isMobile() ? 'chats' : 'chats')
      if (tcp.settings && tcp.settings.get) {
        tcp.settings.get().then((settings) => {
          wxSettings = settings
          if (view === 'me') paintMePage()
        }).catch(() => {})
      }
    })
    tcp.on('room-changed', (info) => {
      closeMembersDrawer()
      closePlusPanel()
      closeChatMenu()
      paintChatHeader()
      paintComposerPlaceholder()
      if (tcp.rooms && tcp.rooms.isBot && tcp.rooms.isBot()) paintHistoryHint(null)
      if (info && info.room) {
        backView = 'chats'
        go(isMobile() ? 'chat' : view === 'contacts' || view === 'profile' ? 'chats' : 'chats')
      } else {
        go('chats')
        paintHistoryHint(null)
      }
    })
    tcp.on('permissions-changed', () => paintChatHeader())
    tcp.on('presence', (members) => {
      presenceCount = Array.isArray(members) ? members.length : 0
      paintChatHeader()
      paintDiscoverPage()
    })
    tcp.on('history-gated', (info) => paintHistoryHint(info))
    tcp.on('messages-reset', () => paintHistoryHint(null))
    tcp.on('error', (text) => {
      if (typeof text === 'string' && text) wxToast(text, true)
    })
    tcp.on('settings-changed', (settings) => {
      wxSettings = settings
      if (view === 'me') paintMePage()
    })
  }
  onAvatarsChange(() => {
    paintChatHeader()
    if (view === 'chats' || view === 'contacts') refreshContactsPage()
  })

  /* The slim viewport changes the page graph: entering the phone layout while
     on a conversation keeps the conversation full screen. */
  const media = window.matchMedia('(max-width: 720px)')
  const onBreakpoint = () => {
    if (!media.matches && (view === 'chat' || view === 'profile')) {
      go(view === 'profile' ? 'profile' : 'chats')
    }
    if (media.matches && view === 'profile') go('profile')
    paintChatHeader()
    paintComposerPlaceholder()
  }
  if (media.addEventListener) media.addEventListener('change', onBreakpoint)

  window.__wxShell = {
    go,
    toast: wxToast,
    repaintHeader: paintChatHeader,
    openMembers: openMembersDrawer,
    /* Test/diagnostic hook: the same resize+upload path the profile card uses,
       without a native file-picker dialog. */
    uploadAvatar: async (file) => {
      const dataUrl = await avatarDataUrlFromFile(file)
      await setSelfAvatar(dataUrl)
      refreshAvatars()
      return dataUrl
    },
  }
  go('chats')
  paintChatHeader()
  paintComposerPlaceholder()
  paintMePage()
  paintDiscoverPage()
}
