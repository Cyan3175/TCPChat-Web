/**
 * 通讯录 — the WeChat contacts page.
 *
 * It is built from what the account can legitimately see: the co-members of the
 * rooms it is in (GET /api/contacts — never a global user directory) and the
 * rooms themselves. Rows are grouped by the pinyin initial of the display name,
 * with the same quick entries and A–Z rail as the reference: 新的朋友 / 群聊 /
 * 标签, 星标朋友 (小T), then the lettered friends and an "N个朋友" footer.
 *
 * Everything here is presentation; opening a room or the local friend goes back
 * through the shim's own room-switching path (the callbacks installed by
 * web/shell.js).
 */

import { iconSvg } from './icons.js'
import {
  contactsList,
  contactsLoaded,
  roomMemberCount,
  contactsByRoom,
  onAvatarsChange,
} from './avatars.js'
import { initialOf, INDEX_LETTERS, RAIL_LETTERS, compareNames } from './pinyin.js'

const $ = (id) => document.getElementById(id)

const handlers = {
  onOpenRoom: () => {},
  onOpenBot: () => {},
  onOpenProfile: () => {},
  onToast: () => {},
  onSelectRoomList: () => {},
}

let searchQuery = ''
let installed = false
let sheet = null
let lastRenderKey = ''

/** 2026-11-27T… → 今天 / 昨天 / 11月20日 */
function dayText(iso) {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const when = new Date(time)
  const now = new Date()
  const start = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((start(now) - start(when)) / 86400000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 7) return days + ' 天前'
  if (when.getFullYear() === now.getFullYear()) return when.getMonth() + 1 + '月' + when.getDate() + '日'
  return when.getFullYear() + '/' + (when.getMonth() + 1) + '/' + when.getDate()
}

function tcpchat() {
  return window.tcpchat || null
}

function roomsList() {
  const tcp = tcpchat()
  if (!tcp || !tcp.rooms) return []
  return tcp.rooms.list()
}

function roomTitleOf(roomId) {
  const room = roomsList().find((entry) => entry && entry.room === roomId)
  return room ? room.title || '未命名房间' : '群聊'
}

/* ------------------------------------------------------------------ */
/* Small DOM helpers                                                   */
/* ------------------------------------------------------------------ */

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function icon(name) {
  const span = el('span', 'wx-ico')
  span.innerHTML = iconSvg(name)
  return span
}

function avatar(name) {
  const span = el('span', 'wx-avatar')
  span.dataset.avatarName = name
  return span
}

function roomAvatar(roomId, title) {
  const span = el('span', 'wx-avatar')
  span.dataset.avatarRoom = roomId
  span.dataset.avatarTitle = title || ''
  return span
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function quickRow(iconName, tone, label, note, onClick) {
  const row = el('button', 'wx-quick-row')
  row.type = 'button'
  const iconBox = el('span', 'wx-quick-icon ' + tone)
  iconBox.append(icon(iconName))
  row.append(iconBox, el('span', 'wx-quick-label', label))
  if (note) row.append(el('span', 'wx-cell-note', note))
  row.append(icon('forward'))
  row.addEventListener('click', onClick)
  return row
}

function contactRow(contact, options) {
  const row = el('button', options && options.bot ? 'wx-contact-row wx-starred-row' : 'wx-contact-row')
  row.type = 'button'
  row.append(avatar(contact.name), el('span', 'wx-contact-name', contact.name))
  if (contact.admin) row.append(el('span', 'wx-contact-badge', '管理员'))
  if (options && options.star) {
    const star = el('span', 'wx-contact-star')
    star.innerHTML = iconSvg('star')
    row.append(star)
  }
  row.addEventListener('click', () => handlers.onOpenProfile(contact))
  return row
}

function groupContacts(list) {
  const buckets = new Map()
  for (const contact of list) {
    const letter = initialOf(contact.name)
    if (!buckets.has(letter)) buckets.set(letter, [])
    buckets.get(letter).push(contact)
  }
  const ordered = []
  for (const letter of INDEX_LETTERS) {
    const rows = buckets.get(letter)
    if (!rows || rows.length === 0) continue
    rows.sort((a, b) => compareNames(a.name, b.name))
    ordered.push([letter, rows])
  }
  return ordered
}

/** Everything a contact list render depends on, so a repaint can be skipped. */
function renderKey() {
  const contacts = contactsList()
  const rooms = roomsList()
  const parts = [searchQuery]
  for (const contact of contacts) parts.push(contact.name, contact.avatar ? '1' : '0', contact.admin ? 'a' : '', contact.sharedRooms.join(','))
  for (const room of rooms) parts.push(room.room, room.title || '', room.isOwner ? 'o' : '')
  return parts.join('\u0000')
}

export function refreshContactsPage(force) {
  const list = $('wx-contacts-body')
  const quick = $('wx-contact-quick')
  const foot = $('wx-contacts-foot')
  if (!list || !quick) return
  const key = renderKey()
  if (!force && key === lastRenderKey) return
  lastRenderKey = key

  const query = searchQuery.trim().toLowerCase()
  const all = contactsList()
  const filtered = query === '' ? all : all.filter((contact) => contact.name.toLowerCase().includes(query))

  quick.replaceChildren()
  quick.hidden = query !== ''

  if (query === '') {
    quick.append(
      quickRow('person-add', 'wx-tone-orange', '新的朋友', '', () => openRecentMembersSheet()),
      quickRow('group-chat', 'wx-tone-green', '群聊', String(roomsList().length) + ' 个', () =>
        handlers.onSelectRoomList(),
      ),
      quickRow('tag', 'wx-tone-blue', '标签', '', () => handlers.onToast('暂无标签')),
    )
  }

  list.replaceChildren()

  if (query === '') {
    /* 我的房间及房间联系人 — the account's own groups, the local equivalent of
       WeChat's 我的企业及企业联系人 block. */
    list.append(el('p', 'wx-section-h', '我的房间及房间联系人'))
    const roomCount = roomsList().length
    const memberRow = el('button', 'wx-contact-row')
    memberRow.type = 'button'
    const iconBox = el('span', 'wx-quick-icon wx-tone-green')
    iconBox.append(icon('office'))
    memberRow.append(iconBox, el('span', 'wx-contact-name', '房间成员'), el('span', 'wx-contact-meta', roomCount + ' 个群聊'), icon('forward'))
    memberRow.addEventListener('click', openRoomMembersSheet)
    list.append(memberRow)

    /* 星标朋友: 小T is the one friend that is always there. */
    list.append(el('p', 'wx-section-h', '星标朋友'))
    const botRow = contactRow({ name: '小T', admin: false, sharedRooms: [] }, { bot: true, star: true })
    botRow.classList.add('wx-bot-row')
    botRow.addEventListener(
      'click',
      (event) => {
        event.stopImmediatePropagation()
        handlers.onOpenBot()
      },
      { capture: true },
    )
    list.append(botRow)
  }

  const groups = groupContacts(filtered)
  if (groups.length === 0) {
    const empty = el('p', 'wx-contacts-empty room-empty')
    empty.textContent = query !== ''
      ? '没有找到相关联系人'
      : contactsLoaded()
        ? '还没有一起聊过天的联系人：加一个房间，或让群主把你加进群聊'
        : '正在加载联系人…'
    list.append(empty)
  } else {
    for (const [letter, rows] of groups) {
      const head = el('p', 'wx-letter-h', letter)
      head.dataset.letter = letter
      list.append(head)
      for (const contact of rows) list.append(contactRow(contact))
    }
  }

  if (foot) foot.textContent = all.length > 0 ? all.length + '个朋友' : ''
  renderIndex(groups.map(([letter]) => letter))
}

/* ------------------------------------------------------------------ */
/* A–Z index rail                                                      */
/* ------------------------------------------------------------------ */

function renderIndex(letters) {
  const nav = $('wx-contact-index')
  if (!nav) return
  nav.replaceChildren()
  const present = new Set(letters)
  /* WeChat's rail always shows the whole alphabet; the sections that exist are
     the only ones that jump, the rest are dimmed placeholders. */
  for (const letter of RAIL_LETTERS) {
    const item = el('span', '', letter)
    const has = present.has(letter)
    item.classList.toggle('is-present', has)
    item.addEventListener('click', () => {
      if (!has) return
      const target = $('wx-contacts-body')?.querySelector('.wx-letter-h[data-letter="' + letter + '"]')
      target?.scrollIntoView({ block: 'start' })
      for (const sibling of nav.children) sibling.classList.toggle('is-active', sibling === item)
    })
    nav.append(item)
  }
}

/* ------------------------------------------------------------------ */
/* Sheets: 新的朋友 and 房间成员                                       */
/* ------------------------------------------------------------------ */

export function hideContactSheet() {
  if (sheet) {
    sheet.remove()
    sheet = null
  }
}

function openSheet(title, build) {
  hideContactSheet()
  const mask = el('div', 'wx-sheet-mask')
  const panel = el('div', 'wx-sheet')
  const head = el('div', 'wx-sheet-head')
  head.append(el('span', 'wx-sheet-title', title))
  const close = el('button', 'wx-iconbtn wx-sheet-close')
  close.type = 'button'
  close.title = '关闭'
  close.innerHTML = iconSvg('close')
  close.addEventListener('click', hideContactSheet)
  head.append(close)
  panel.append(head)
  const body = el('div', 'wx-sheet-body')
  build(body)
  panel.append(body)
  mask.append(panel)
  mask.addEventListener('click', (event) => {
    if (event.target === mask) hideContactSheet()
  })
  document.body.append(mask)
  sheet = mask
}

function sheetEmpty(body, text) {
  body.append(el('p', 'wx-sheet-empty', text))
}

/** 新的朋友: the people this account shares a room with, newest join first. */
function openRecentMembersSheet() {
  const contacts = contactsList().slice()
  contacts.sort((a, b) => {
    const left = Date.parse(a.lastJoined) || 0
    const right = Date.parse(b.lastJoined) || 0
    return right - left
  })
  openSheet('新的朋友', (body) => {
    if (contacts.length === 0) {
      sheetEmpty(body, '还没有一起聊过天的朋友。新建或加入一个房间，就能在这里看到群里的成员。')
      return
    }
    for (const contact of contacts) {
      const row = el('button', 'wx-sheet-row')
      row.type = 'button'
      row.append(avatar(contact.name), el('span', 'wx-contact-name', contact.name))
      const joined = dayText(contact.lastJoined)
      if (joined) row.append(el('span', 'wx-contact-meta', joined + '加入'))
      row.addEventListener('click', () => {
        hideContactSheet()
        handlers.onOpenProfile(contact)
      })
      body.append(row)
    }
  })
}

/** 房间成员: every room with its members, so a room can be opened from here. */
function openRoomMembersSheet() {
  const rooms = roomsList()
  const byRoom = contactsByRoom()
  openSheet('房间成员', (body) => {
    if (rooms.length === 0) {
      sheetEmpty(body, '还没有房间。点右上角的 ＋ 新建或加入一个房间。')
      return
    }
    for (const room of rooms) {
      const title = room.title || '未命名房间'
      const row = el('button', 'wx-sheet-row')
      row.type = 'button'
      row.append(roomAvatar(room.room, title), el('span', 'wx-contact-name', title))
      const members = (byRoom.get(room.room) || []).slice(0, 6)
      const names = members.map((name) => name).join('、')
      row.append(el('span', 'wx-contact-meta', (roomMemberCount(room.room) || 1) + ' 人'))
      row.title = names
      row.addEventListener('click', () => {
        hideContactSheet()
        handlers.onOpenRoom(room.room)
      })
      body.append(row)
    }
  })
}

/* ------------------------------------------------------------------ */
/* Contact profile                                                     */
/* ------------------------------------------------------------------ */

export function openContactProfile(contact, onOpenRoom) {
  const body = $('wx-profile-body')
  if (!body) return
  body.replaceChildren()

  const card = el('div', 'wx-profile-card')
  card.append(avatar(contact.name), el('div', 'wx-profile-name', contact.name))
  const metaParts = []
  if (contact.admin) metaParts.push('总管理员')
  metaParts.push(contact.sharedRooms.length + ' 个共同群聊')
  card.append(el('div', 'wx-profile-meta', metaParts.join(' · ')))
  card.append(el('div', 'wx-profile-meta', 'TCP Chat 号：' + contact.name))
  body.append(card)

  const rooms = roomsList()
  const shared = rooms.filter((room) => contact.sharedRooms.includes(room.room))
  body.append(el('p', 'wx-section-h', '共同群聊'))
  const list = el('div', 'wx-profile-rooms')
  if (shared.length === 0) {
    list.append(el('p', 'wx-sheet-empty', '还没有共同群聊'))
  }
  for (const room of shared) {
    const title = room.title || '未命名房间'
    const row = el('button', 'wx-profile-room')
    row.type = 'button'
    row.append(roomAvatar(room.room, title), el('span', 'wx-profile-room-name', title), icon('forward'))
    row.addEventListener('click', () => onOpenRoom(room.room))
    list.append(row)
  }
  body.append(list)
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

export function setContactsSearch(query) {
  searchQuery = String(query || '')
  refreshContactsPage(true)
}

/* ------------------------------------------------------------------ */
/* Install                                                             */
/* ------------------------------------------------------------------ */

export function installContacts(options) {
  if (options && typeof options === 'object') {
    if (typeof options.onOpenRoom === 'function') handlers.onOpenRoom = options.onOpenRoom
    if (typeof options.onOpenBot === 'function') handlers.onOpenBot = options.onOpenBot
    if (typeof options.onOpenProfile === 'function') handlers.onOpenProfile = options.onOpenProfile
    if (typeof options.onToast === 'function') handlers.onToast = options.onToast
    if (typeof options.onSelectRoomList === 'function') handlers.onSelectRoomList = options.onSelectRoomList
  }
  if (installed) return
  installed = true
  onAvatarsChange(() => {
    const page = $('wx-contactspage')
    if (page && !page.classList.contains('hidden')) refreshContactsPage()
    else refreshContactsPage()
  })
  refreshContactsPage(true)
}
