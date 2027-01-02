'use strict'

import { renderMarkdown } from '../renderer/js/markdown.js'
import {
  announcementEmbedPaths,
  announcementFileMarkdown,
  decodeAnnouncementFile,
} from './announcement-files.js'

/** Must match MAX_ANNOUNCEMENT_LENGTH in worker/src/index.js. */
const MAX_ANNOUNCEMENT_CHARS = 20000

/** Human-readable size for an embedded announcement file card. */
function formatFileSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return value + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return (size >= 10 ? size.toFixed(0) : size.toFixed(1)) + ' ' + units[unit]
}

function announcementFileExtension(name) {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name || ''))
  return match ? match[1].toUpperCase().slice(0, 6) : ''
}

function announcementFileIcon(meta) {
  if (meta.kind === 3) return '🎬'
  if (meta.kind === 4) return '🎵'
  const ext = announcementFileExtension(meta.name).toLowerCase()
  if (ext === 'pdf') return '📕'
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜️'
  if (['doc', 'docx', 'txt', 'md', 'rtf'].includes(ext)) return '📄'
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '📊'
  return '📎'
}

/**
 * Swap the internal embed links/images inside a rendered announcement fragment
 * for rich cards using URLs from the current room session.
 */
function enhanceAnnouncementEmbeds(root, fileUrl) {
  if (!root || typeof fileUrl !== 'function') return
  const nodes = root.querySelectorAll('a[href^="/__tcpchat_file__/"], img[src^="/__tcpchat_file__/"]')
  for (const node of nodes) {
    const raw = node.tagName === 'IMG' ? node.getAttribute('src') : node.getAttribute('href')
    const meta = decodeAnnouncementFile(raw)
    if (!meta) continue
    const inlineUrl = fileUrl(meta, true)
    const downloadUrl = fileUrl(meta, false)
    if (!inlineUrl || !downloadUrl) continue

    if (node.tagName === 'IMG') {
      const wrap = document.createElement('span')
      wrap.className = 'announcement-embed announcement-embed-image'
      const preview = document.createElement('a')
      preview.className = 'announcement-embed-preview'
      preview.href = inlineUrl
      preview.target = '_blank'
      preview.rel = 'noopener'
      preview.title = '在新标签页打开图片'
      const img = document.createElement('img')
      img.src = inlineUrl
      img.alt = meta.name
      img.loading = 'lazy'
      img.addEventListener('error', () => {
        const failed = document.createElement('span')
        failed.className = 'announcement-embed-missing'
        failed.textContent = '图片无法加载，可能已被清理'
        preview.replaceChildren(failed)
        preview.removeAttribute('href')
        preview.removeAttribute('target')
        preview.removeAttribute('rel')
        preview.classList.add('is-missing')
      })
      preview.append(img)
      const caption = document.createElement('span')
      caption.className = 'announcement-embed-caption'
      const name = document.createElement('span')
      name.className = 'announcement-embed-name'
      name.textContent = meta.name
      const info = document.createElement('span')
      info.className = 'announcement-embed-meta'
      info.textContent = '图片 · ' + formatFileSize(meta.size)
      const download = document.createElement('a')
      download.className = 'announcement-embed-action'
      download.href = downloadUrl
      download.download = meta.name
      download.textContent = '下载'
      download.title = '下载 ' + meta.name
      caption.append(name, info, download)
      wrap.append(preview, caption)
      node.replaceWith(wrap)
      continue
    }

    const card = document.createElement('a')
    card.className = 'announcement-embed announcement-embed-file'
    card.href = downloadUrl
    card.download = meta.name
    card.title = '下载 ' + meta.name
    const icon = document.createElement('span')
    icon.className = 'announcement-embed-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = announcementFileIcon(meta)
    const copy = document.createElement('span')
    copy.className = 'announcement-embed-copy'
    const name = document.createElement('span')
    name.className = 'announcement-embed-name'
    name.textContent = meta.name
    const info = document.createElement('span')
    info.className = 'announcement-embed-meta'
    const ext = announcementFileExtension(meta.name)
    info.textContent = (ext ? ext + ' · ' : '') + formatFileSize(meta.size)
    copy.append(name, info)
    const action = document.createElement('span')
    action.className = 'announcement-embed-action'
    action.textContent = '下载'
    card.append(icon, copy, action)
    node.replaceWith(card)
  }
}

/**
 * The room sidebar, and the two dialogs that change what is in it.
 *
 * This module is DOM only: it draws the list it is handed, reports what the user
 * clicked, and resolves a dialog with the values the user typed. It never talks
 * to the server and never decides which room is open — that is the shim's job,
 * next to every other place this page talks to the Worker. Keeping the split
 * this way means the sidebar can be re-rendered from a fresh list after any
 * mutation without a network call hiding inside the view.
 *
 * The sidebar shell itself lives in index.html so the page has its two panes
 * before any script runs; everything inside the list is built here because it
 * is per-account data. Room names are user data: they are only ever written
 * with textContent, never as HTML.
 */

/** What the sidebar calls when the user acts on a room. Installed once. */
const handlers = {
  onAdd: () => {},
  onStartDirect: () => {},
  onSelect: () => {},
  onRemove: () => {},
  onManage: () => {},
  onSignOut: () => {},
  onChangePassword: () => {},
  onDeleteAccount: () => {},
}

/** Bind the statically present controls. Safe to call more than once. */
let mounted = false

function listEl() {
  return document.getElementById('room-list')
}

function accountEl() {
  return document.getElementById('room-account')
}

function noRoomEl() {
  return document.getElementById('web-no-room')
}

/** A small element factory, so the builders below stay readable. */
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * The name a room is shown under.
 *
 * A room created before titles existed has none; it still needs a label, and
 * "未命名房间" says why it has no name rather than inventing one.
 */
export function displayTitleOf(room) {
  const title = room && typeof room.title === 'string' ? room.title.trim() : ''
  return title || '未命名房间'
}

/**
 * The approval-join surface the shim publishes on `window.tcpchat.rooms`.
 *
 * Join modes are an additive Worker feature; an older bridge (or an older page
 * load during an update) simply has no such methods. Every caller here looks a
 * method up at use time and hides the feature when it is missing, so the rest of
 * the dialog keeps its old behaviour instead of throwing.
 */
function roomsJoinApi() {
  const bridge = typeof window === 'object' && window ? window.tcpchat : null
  const rooms = bridge && typeof bridge === 'object' ? bridge.rooms : null
  return rooms && typeof rooms === 'object' ? rooms : null
}

/** One method of the join surface, or null when this bridge has no such method. */
function joinApiMethod(name) {
  const rooms = roomsJoinApi()
  return rooms && typeof rooms[name] === 'function' ? rooms[name].bind(rooms) : null
}

/** Did /api/rooms/add answer "application recorded, no room session yet"? */
function isPendingJoin(result) {
  return Boolean(result && result.pending === true && typeof result.room === 'string' && result.room !== '')
}

/** Whole seconds since an ISO timestamp, for the waiting card's counter. */
function waitSecondsSince(iso) {
  if (typeof iso !== 'string' || iso === '') return null
  const started = Date.parse(iso)
  if (!Number.isFinite(started)) return null
  return Math.max(0, Math.round((Date.now() - started) / 1000))
}

/**
 * "今天 17:20", "昨天 09:03", "3 天前", "10月31日" — a room's last activity.
 *
 * Short because it sits under the title in a narrow sidebar and is a hint about
 * where the conversation is, not a timestamp anybody reads to the minute.
 */
function roomMeta(iso) {
  if (typeof iso !== 'string' || iso === '') return ''
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const when = new Date(time)
  const now = new Date()
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(when)) / 86400000)
  const clock = String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0')
  if (days <= 0) return '今天 ' + clock
  if (days === 1) return '昨天 ' + clock
  if (days < 7) return days + ' 天前'
  return when.getMonth() + 1 + '月' + when.getDate() + '日'
}

/** Put the signed-in account's name in the sidebar foot. */
export function setAccountName(name) {
  const node = accountEl()
  if (node) node.textContent = typeof name === 'string' && name !== '' ? name : '—'
}

/**
 * Wire the sidebar's buttons to the shim. The handlers are replaced on every
 * call, so a re-boot after a session expiry never ends up with two of them.
 */
export function mountRoomsUI(next) {
  if (next && typeof next === 'object') {
    if (typeof next.onAdd === 'function') handlers.onAdd = next.onAdd
    if (typeof next.onStartDirect === 'function') handlers.onStartDirect = next.onStartDirect
    if (typeof next.onSelect === 'function') handlers.onSelect = next.onSelect
    if (typeof next.onRemove === 'function') handlers.onRemove = next.onRemove
    if (typeof next.onManage === 'function') handlers.onManage = next.onManage
    if (typeof next.onSignOut === 'function') handlers.onSignOut = next.onSignOut
    if (typeof next.onChangePassword === 'function') handlers.onChangePassword = next.onChangePassword
    if (typeof next.onDeleteAccount === 'function') handlers.onDeleteAccount = next.onDeleteAccount
  }
  if (mounted) return
  mounted = true
  const noRoomAdd = document.getElementById('web-no-room-add')
  if (noRoomAdd) noRoomAdd.addEventListener('click', () => handlers.onAdd())
  const manage = document.getElementById('btn-room-manage')
  if (manage) manage.addEventListener('click', () => handlers.onManage())
  const signOut = document.getElementById('room-signout')
  if (signOut) signOut.addEventListener('click', () => handlers.onSignOut())
  const changePassword = document.getElementById('room-password')
  if (changePassword) changePassword.addEventListener('click', () => handlers.onChangePassword())
  const deleteAccount = document.getElementById('room-delete')
  if (deleteAccount) deleteAccount.addEventListener('click', () => handlers.onDeleteAccount())
}

/**
 * Show or hide the title-bar 群管理 entry.
 *
 * Only a room's owner (the account that created it) or a global admin may
 * manage it; the server enforces the same rule, so this is presentation only.
 */
export function setManageVisible(visible) {
  const button = document.getElementById('btn-room-manage')
  if (button) button.hidden = !visible
}

/** Draw the whole list from the server's answer. */
export function renderRoomList(rooms, activeRoom) {
  const list = listEl()
  if (!list) return
  list.replaceChildren()

  const entries = Array.isArray(rooms) ? rooms : []
  const valid = entries.filter((room) => room && typeof room.room === 'string' && room.room !== '')
  const directRooms = valid
    .filter((room) => room.kind === 'dm')
    .sort((left, right) => {
      const leftTime = String(left.lastActivity || '') || String(left.createdAt || '') || String(left.joinedAt || '')
      const rightTime = String(right.lastActivity || '') || String(right.createdAt || '') || String(right.joinedAt || '')
      return rightTime.localeCompare(leftTime) || String(left.room).localeCompare(String(right.room))
    })
  const groupRooms = valid.filter((room) => room.kind !== 'dm')

  const sectionHead = (title, addKind) => {
    const head = el('div', 'room-section-head')
    head.append(el('span', 'room-section-title', title))
    if (addKind === 'dm' || addKind === 'group') {
      const add = el('button', 'room-section-add' + (addKind === 'dm' ? ' dm-start' : ''), '＋')
      add.type = 'button'
      if (addKind === 'dm') {
        add.id = 'dm-start'
        add.title = '发起私聊'
        add.setAttribute('aria-label', '发起私聊')
        add.addEventListener('click', () => handlers.onStartDirect())
      } else {
        add.id = 'room-add'
        add.title = '新建或加入房间'
        add.setAttribute('aria-label', '新建或加入房间')
        add.addEventListener('click', () => handlers.onAdd())
      }
      head.append(add)
    }
    return head
  }

  const roomRow = (room) => {
    const direct = room.kind === 'dm'

    const item = el('div', 'room-item')
    item.dataset.room = room.room
    item.tabIndex = 0
    item.setAttribute('role', 'button')
    item.title = displayTitleOf(room)
    if (room.room === activeRoom) {
      item.classList.add('is-active')
      item.setAttribute('aria-current', 'true')
    }

    const main = el('div', 'room-item-main')
    const titleRow = el('div', 'room-item-title-row')
    titleRow.append(el('span', 'room-item-title', displayTitleOf(room)))
    if (direct) {
      titleRow.append(el('span', 'room-item-tag is-dm', '私聊'))
    } else if (Number.isSafeInteger(Number(room.groupNo)) && Number(room.groupNo) > 0) {
      const tag = el('span', 'room-item-tag is-group-no', '#' + Number(room.groupNo))
      tag.title = '群号 ' + Number(room.groupNo)
      titleRow.append(tag)
    }
    /* A red dot means "this room's 群管理 has applications waiting". The server
       only sends a non-zero count to the room's owner and to global admins, so
       the render does not re-check the permission. */
    if (Number(room.pendingJoinRequests) > 0) {
      const dot = el('span', 'room-item-pending')
      dot.title = '有待审批的加入申请'
      dot.setAttribute('aria-label', '有待审批的加入申请')
      titleRow.append(dot)
    }
    main.append(titleRow)
    /* The time is the room's last message/file. Opening or managing the room
       does not move it, and an empty room shows no time. */
    const meta = roomMeta(room.lastActivity)
    if (meta) main.append(el('span', 'room-item-meta', meta))
    item.append(main)

    if (!direct && room.isOwner) item.append(el('span', 'room-item-owner', '群主'))

    /* BIG群 is mandatory: the server refuses to remove it, so the cross is not
       offered at all. */
    if (!room.reserved) {
      const remove = el('button', 'room-item-del', '×')
      remove.type = 'button'
      remove.title = direct ? '从列表移除私聊' : '从我的列表删除'
      remove.setAttribute('aria-label', (direct ? '从列表移除私聊 ' : '删除房间 ') + displayTitleOf(room))
      remove.addEventListener('click', (event) => {
        /* The row underneath selects the room; removing one is a different act. */
        event.stopPropagation()
        handlers.onRemove(room)
      })
      item.append(remove)
    }

    const select = () => handlers.onSelect(room)
    item.addEventListener('click', select)
    item.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      select()
    })

    list.append(item)
  }

  list.append(sectionHead('私聊', 'dm'))
  if (directRooms.length === 0) {
    list.append(el('p', 'dm-empty-hint', '还没有私聊，点 ＋ 发起'))
  } else {
    for (const room of directRooms) roomRow(room)
  }
  list.append(sectionHead('群聊', 'group'))
  if (groupRooms.length === 0) {
    list.append(el('p', 'room-empty', '还没有房间'))
  } else {
    for (const room of groupRooms) roomRow(room)
  }
}

/** Mark one room as the open one and keep it visible in a scrolled list. */
export function setActiveRoom(roomId) {
  const list = listEl()
  if (!list) return
  for (const item of list.querySelectorAll('.room-item')) {
    const active = item.dataset.room === roomId
    item.classList.toggle('is-active', active)
    if (active) {
      item.setAttribute('aria-current', 'true')
      item.scrollIntoView({ block: 'nearest' })
    } else {
      item.removeAttribute('aria-current')
    }
  }
}

/**
 * The chat-pane overlay that stands in when no room is open.
 *
 * A room-less account can still use the app shell (and the sidebar's add
 * button), so the chat area says what to do instead of showing a dead list.
 */
export function showNoRoom(on) {
  const node = noRoomEl()
  if (node) node.classList.toggle('hidden', !on)
}

/** The overlay over everything, shared by both dialogs. */
function openModal(card, dismiss) {
  const overlay = el('div', 'web-gate web-modal')
  overlay.append(card)
  document.body.append(overlay)
  const onKeydown = (event) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    dismiss()
  }
  document.addEventListener('keydown', onKeydown)
  return {
    close() {
      document.removeEventListener('keydown', onKeydown)
      overlay.remove()
    },
  }
}

/**
 * The buttons row at the bottom of each dialog card.
 *
 * A primary confirm is a real submit button so Enter in either field does the
 * obvious thing. The danger button is not: the gate card's own submit styling
 * would paint over .btn-danger, and the confirmation is a click, not a form.
 */
function dialogActions(cancelLabel, confirmLabel, danger) {
  const row = el('div', 'web-gate-actions')
  const cancel = el('button', 'btn btn-ghost', cancelLabel)
  cancel.type = 'button'
  const confirm = el('button', danger ? 'btn btn-danger' : 'btn btn-primary', confirmLabel)
  confirm.type = danger ? 'button' : 'submit'
  row.append(cancel, confirm)
  return { row, cancel, confirm }
}

/**
 * "New room or join one": name + password, one button 进入房间.
 *
 * The name is the room's globally unique identity and the password is its key;
 * a name that does not exist creates the room, an existing name joins it after
 * the password is checked. Both fields are required and the submit button stays
 * disabled until they are filled. There is deliberately no preview line, no
 * name-check text and no other small helper copy: a wrong password answers
 * exactly 密码错误.
 *
 * An approval room answers { pending: true } instead of a session: the dialog
 * turns into a waiting card (polling the application state), and an account
 * that is already a member only closes the dialog.
 *
 * 加入方式 is only shown and enabled while 创建新群 is checked. Unchecked
 * submissions use 自由加入 for a new group and never carry a hidden approval
 * selection when joining an existing group.
 *
 * @param {{
 *   onSubmit: (values: { title: string, password: string, groupNo?: string, create?: boolean, joinMode?: 'free'|'approval' }) => Promise<any>,
 *   onJoinStatus?: (room: string) => Promise<object>,
 *   onOpenRoom?: (room: string) => Promise<void>,
 * }} options
 * @returns {Promise<any|null>} the onSubmit result, or null when cancelled
 */
export function openAddRoomDialog(options) {
  return new Promise((resolve) => {
    let settled = false
    let sending = false
    let joinMode = 'free'
    let wait = null

    const card = document.createElement('form')
    card.className = 'web-gate-card web-room-dialog'
    card.autocomplete = 'off'
    card.append(el('h1', '', '新建或加入房间'))

    const titleLabel = el('label')
    titleLabel.append(el('span', '', '群名'))
    const titleInput = document.createElement('input')
    titleInput.type = 'text'
    titleInput.name = 'room-title'
    titleInput.maxLength = 40
    titleInput.autocomplete = 'off'
    titleInput.autocapitalize = 'off'
    titleInput.spellcheck = false
    titleLabel.append(titleInput)
    card.append(titleLabel)

    /* 群号 identifies one group when several share a name, and can also be used
       on its own with the password. It is optional for a unique name. */
    const groupNoLabel = el('label')
    groupNoLabel.append(el('span', '', '群号（可选）'))
    const groupNoInput = document.createElement('input')
    groupNoInput.type = 'text'
    groupNoInput.name = 'room-group-no'
    groupNoInput.inputMode = 'numeric'
    groupNoInput.maxLength = 10
    groupNoInput.autocomplete = 'off'
    groupNoInput.spellcheck = false
    groupNoInput.placeholder = '同名群或已知群号时填写'
    groupNoLabel.append(groupNoInput)
    card.append(groupNoLabel)

    const passwordLabel = el('label')
    passwordLabel.append(el('span', '', '密码'))
    const passwordInput = document.createElement('input')
    passwordInput.type = 'password'
    passwordInput.name = 'room-password'
    passwordInput.autocomplete = 'new-password'
    passwordInput.spellcheck = false
    passwordLabel.append(passwordInput)
    card.append(passwordLabel)

    /* 创建新群 is also the switch that unlocks 加入方式: joining an existing
       room keeps that room's own mode, so the choice is hidden and disabled
       until the user explicitly chooses to create a new group. */
    const createLabel = el('label', 'web-room-create')
    const createInput = document.createElement('input')
    createInput.type = 'checkbox'
    createInput.name = 'room-create'
    createLabel.append(createInput, el('span', '', '创建新群（即使已有同名群）'))
    card.append(createLabel)

    /* 加入方式 is only offered once 创建新群 is checked; an unchecked
       submission always uses 自由加入, even if a radio was selected earlier. */
    const joinModeSection = el('div', 'web-room-joinmode')
    joinModeSection.append(el('div', 'web-room-joinmode-label', '加入方式'))
    const joinModeOptions = el('div', 'web-room-joinmode-options')
    const joinModeInputs = []
    for (const [value, label] of [
      ['free', '自由加入'],
      ['approval', '审批加入'],
    ]) {
      const option = document.createElement('label')
      option.className = 'web-room-joinmode-option'
      const input = document.createElement('input')
      input.type = 'radio'
      input.name = 'room-join-mode'
      input.value = value
      input.checked = value === 'free'
      input.addEventListener('change', () => {
        if (!input.checked) return
        joinMode = value
      })
      joinModeInputs.push(input)
      option.append(input, el('span', '', label))
      joinModeOptions.append(option)
    }
    joinModeSection.append(joinModeOptions)
    joinModeSection.hidden = true
    card.append(joinModeSection)

    /* The waiting card replaces the action row while an approval application
       is outstanding. */
    const waitBox = el('div', 'web-room-wait')
    waitBox.hidden = true
    const waitTitle = el('p', 'web-room-wait-title')
    const waitDetail = el('p', 'web-room-wait-detail')
    const waitActions = el('div', 'web-room-wait-actions')
    const refreshWait = el('button', 'btn', '刷新状态')
    refreshWait.type = 'button'
    const reapplyWait = el('button', 'btn', '重新申请')
    reapplyWait.type = 'button'
    reapplyWait.hidden = true
    const cancelWait = el('button', 'btn btn-ghost', '取消申请')
    cancelWait.type = 'button'
    waitActions.append(refreshWait, reapplyWait, cancelWait)
    waitBox.append(waitTitle, waitDetail, waitActions)
    card.append(waitBox)

    const { row, cancel, confirm } = dialogActions('取消', '进入房间', false)
    card.append(row)
    const hint = el('p', 'web-gate-hint')
    card.append(hint)

    const modal = openModal(card, () => finish(null))

    const syncCreateMode = () => {
      const creating = createInput.checked
      const locked = Boolean(wait)
      groupNoInput.disabled = creating || locked
      groupNoInput.placeholder = creating ? '创建新群时不使用群号' : '同名群或已知群号时填写'
      joinModeSection.hidden = !creating || locked
      for (const radio of joinModeInputs) radio.disabled = !creating || locked
      if (!creating) {
        joinMode = 'free'
        for (const radio of joinModeInputs) radio.checked = radio.value === 'free'
      }
    }

    /* A group number can replace the name when joining an existing group. When
       creating, a name is always required. */
    const refreshSubmit = () => {
      const hasTitle = titleInput.value.trim() !== ''
      const hasGroupNo = groupNoInput.value.trim() !== ''
      const filled = passwordInput.value !== ''
        && (createInput.checked ? hasTitle : (hasTitle || hasGroupNo))
      confirm.disabled = !filled || sending
    }
    titleInput.addEventListener('input', refreshSubmit)
    groupNoInput.addEventListener('input', refreshSubmit)
    passwordInput.addEventListener('input', refreshSubmit)
    createInput.addEventListener('change', () => {
      syncCreateMode()
      refreshSubmit()
    })
    syncCreateMode()
    refreshSubmit()

    function stopWaitTimers() {
      if (!wait) return
      if (wait.pollTimer) {
        clearInterval(wait.pollTimer)
        wait.pollTimer = null
      }
      if (wait.tickTimer) {
        clearInterval(wait.tickTimer)
        wait.tickTimer = null
      }
      if (wait.focusHandler) {
        window.removeEventListener('focus', wait.focusHandler)
        wait.focusHandler = null
      }
    }

    function finish(value) {
      if (settled) return
      settled = true
      stopWaitTimers()
      wait = null
      modal.close()
      resolve(value)
    }

    function dialogValues() {
      return {
        title: titleInput.value.trim(),
        password: passwordInput.value,
        groupNo: groupNoInput.value.trim(),
        create: createInput.checked,
        /* Unchecked means joining (or a default free new group): a hidden
           radio selection must never leak an approval mode into that path. */
        joinMode: createInput.checked ? joinMode : 'free',
      }
    }

    function waitSecondsSince(iso) {
      if (typeof iso !== 'string' || iso === '') return null
      const started = Date.parse(iso)
      if (!Number.isFinite(started)) return null
      return Math.max(0, Math.round((Date.now() - started) / 1000))
    }

    function waitElapsedText(iso) {
      const seconds = waitSecondsSince(iso)
      return seconds === null ? '等待群主或管理员审批。' : '已等待 ' + seconds + ' 秒。'
    }

    function lockForm(locked) {
      titleInput.disabled = locked
      passwordInput.disabled = locked
      createInput.disabled = locked
      syncCreateMode()
      row.hidden = locked
    }

    function enterWaiting(pending) {
      if (settled) return
      stopWaitTimers()
      const joinStatus = typeof options.onJoinStatus === 'function' ? options.onJoinStatus : joinApiMethod('joinStatus')
      if (typeof joinStatus !== 'function') {
        finish(pending)
        return
      }
      /* The server names the group it matched. Keep that number for the
         re-submission after approval so a same-name group created in the
         meantime cannot make the approved join ambiguous. */
      if (Number.isSafeInteger(Number(pending.groupNo)) && Number(pending.groupNo) > 0) {
        groupNoInput.value = String(Number(pending.groupNo))
      }
      createInput.checked = false
      syncCreateMode()
      wait = {
        room: pending.room,
        requestedAt: typeof pending.requestedAt === 'string' ? pending.requestedAt : '',
        joinStatus,
        busy: false,
        joining: false,
        approved: false,
        rejected: false,
        pollTimer: null,
        tickTimer: null,
        focusHandler: null,
      }
      lockForm(true)
      waitBox.hidden = false
      waitBox.dataset.state = 'pending'
      waitTitle.textContent = '等待审批中…'
      waitDetail.textContent = waitElapsedText(wait.requestedAt)
      refreshWait.hidden = false
      refreshWait.disabled = false
      reapplyWait.hidden = true
      cancelWait.hidden = false
      cancelWait.disabled = false
      cancelWait.textContent = '取消申请'
      hint.textContent = ''
      wait.focusHandler = () => {
        void refreshWaitStatus()
      }
      window.addEventListener('focus', wait.focusHandler)
      wait.tickTimer = setInterval(() => {
        if (!wait || wait.approved || wait.rejected) return
        waitDetail.textContent = waitElapsedText(wait.requestedAt)
      }, 1000)
      wait.pollTimer = setInterval(() => {
        void refreshWaitStatus()
      }, 2500)
      void refreshWaitStatus()
    }

    async function refreshWaitStatus() {
      if (settled || !wait || wait.busy || wait.joining) return
      wait.busy = true
      let answer = null
      try {
        answer = await wait.joinStatus(wait.room)
      } catch {
        answer = null
      } finally {
        wait.busy = false
      }
      if (settled || !wait || !answer || answer.ok !== true) return
      if (answer.member === true) {
        void joinApproved()
        return
      }
      const request = answer.request && typeof answer.request === 'object' ? answer.request : null
      if (request && typeof request.requestedAt === 'string' && request.requestedAt !== '') {
        wait.requestedAt = request.requestedAt
      }
      if (request && request.state === 'rejected') {
        showRejected()
        return
      }
      if (!request) {
        showReapply('加入申请已不存在，可以重新申请。')
        return
      }
      waitDetail.textContent = waitElapsedText(wait.requestedAt)
    }

    function showRejected() {
      if (!wait || wait.rejected) return
      stopWaitTimers()
      wait.rejected = true
      waitBox.dataset.state = 'rejected'
      waitTitle.textContent = '加入申请被拒绝'
      waitDetail.textContent = ''
      refreshWait.hidden = true
      reapplyWait.hidden = false
      reapplyWait.disabled = false
      cancelWait.hidden = false
      cancelWait.disabled = false
      cancelWait.textContent = '取消'
      hint.textContent = ''
    }

    function showReapply() {
      stopWaitTimers()
      if (settled) return
      if (!wait) {
        lockForm(false)
        waitBox.hidden = true
        return
      }
      wait.rejected = true
      waitBox.dataset.state = 'rejected'
      waitTitle.textContent = '申请已不存在'
      waitDetail.textContent = ''
      refreshWait.hidden = true
      reapplyWait.hidden = false
      reapplyWait.disabled = false
      cancelWait.hidden = false
      cancelWait.textContent = '取消'
    }

    async function joinApproved() {
      if (settled || !wait || wait.joining) return
      wait.joining = true
      wait.approved = true
      waitTitle.textContent = '审批已通过'
      waitDetail.textContent = '正在进入房间…'
      refreshWait.hidden = true
      reapplyWait.hidden = true
      cancelWait.hidden = true
      try {
        const result = await options.onSubmit(dialogValues())
        if (settled) return
        if (isPendingJoin(result)) {
          wait.joining = false
          wait.approved = false
          waitTitle.textContent = '等待审批中…'
          waitDetail.textContent = waitElapsedText(wait.requestedAt)
          refreshWait.hidden = false
          cancelWait.hidden = false
          cancelWait.textContent = '取消申请'
          return
        }
        if (result && result.alreadyMember === true && typeof options.onOpenRoom === 'function') {
          await options.onOpenRoom(result.room)
        }
        finish(result)
      } catch {
        wait.joining = false
        wait.approved = true
        waitTitle.textContent = '审批已通过，进入失败'
        waitDetail.textContent = '稍后自动重试…'
        refreshWait.hidden = false
        cancelWait.hidden = false
      }
    }

    async function reapplyJoin() {
      if (settled || !wait || sending) return
      sending = true
      reapplyWait.disabled = true
      cancelWait.disabled = true
      try {
        const result = await options.onSubmit(dialogValues())
        if (settled) return
        if (isPendingJoin(result)) enterWaiting(result)
        else finish(result)
      } catch (err) {
        if (settled) return
        hint.textContent = err && err.message ? err.message : '重新申请失败，请重试'
        reapplyWait.disabled = false
        cancelWait.disabled = false
      } finally {
        sending = false
      }
    }

    async function cancelApplication() {
      if (!wait || settled) return
      const cancelJoin = joinApiMethod('cancelJoin')
      if (typeof cancelJoin !== 'function') return
      const current = wait
      cancelWait.disabled = true
      refreshWait.disabled = true
      try {
        await cancelJoin(current.room)
        if (settled || wait !== current) return
        stopWaitTimers()
        wait = null
        lockForm(false)
        waitBox.hidden = true
        hint.textContent = ''
      } catch (err) {
        if (settled) return
        hint.textContent = err && err.message ? err.message : '取消申请失败，请重试'
        cancelWait.disabled = false
        refreshWait.disabled = false
      }
    }

    refreshWait.addEventListener('click', () => {
      void refreshWaitStatus()
    })
    reapplyWait.addEventListener('click', () => {
      void reapplyJoin()
    })
    cancelWait.addEventListener('click', () => {
      if (!wait) return
      if (wait.rejected) {
        finish(null)
        return
      }
      void cancelApplication()
    })
    cancel.addEventListener('click', () => finish(null))

    card.addEventListener('submit', async (event) => {
      event.preventDefault()
      const values = dialogValues()
      if (values.title === '' || values.password === '') {
        refreshSubmit()
        return
      }
      if (sending || settled || wait) return
      sending = true
      confirm.disabled = true
      cancel.disabled = true
      hint.textContent = ''
      try {
        const result = await options.onSubmit(values)
        sending = false
        cancel.disabled = false
        if (isPendingJoin(result)) {
          enterWaiting(result)
          return
        }
        if (result && result.alreadyMember === true) {
          /* Already a member: no operation, just close the dialog. */
          finish(null)
          return
        }
        finish(result)
      } catch (err) {
        sending = false
        cancel.disabled = false
        refreshSubmit()
        const message = err && err.message ? String(err.message) : '进入房间失败'
        hint.textContent = /密码错误/.test(message) ? '密码错误' : message
      }
    })

    titleInput.focus()
  })
}

/**
 * "发起私聊": pick a familiar contact or type an exact nickname.
 *
 * The contact list is co-members from /api/contacts, but the input is not
 * limited to it: a valid nickname can start a conversation with any existing
 * account. The host owns the request and opening the resulting room; this
 * dialog only collects a name, shows inline progress/errors and closes after
 * the host reports success.
 *
 * @param {{
 *   selfName?: string,
 *   loadContacts?: () => Promise<object>,
 *   onStart: (name: string) => Promise<any>,
 * }} options
 * @returns {Promise<any|null>}
 */
export function openDirectDialog(options) {
  const opts = options || {}
  return new Promise((resolve) => {
    let settled = false
    let busy = false
    let loading = true
    let loadError = ''
    let contacts = []
    let modal = null

    const card = document.createElement('form')
    card.className = 'web-gate-card web-room-dialog web-direct-dialog'
    card.autocomplete = 'off'
    card.append(el('h1', '', '发起私聊'))
    card.append(el('p', 'web-gate-note', '私聊只有你和对方能看到，不会出现在群聊或管理后台里。'))

    const searchLabel = el('label')
    searchLabel.append(el('span', '', '搜索联系人或输入完整昵称'))
    const searchInput = document.createElement('input')
    searchInput.type = 'search'
    searchInput.name = 'direct-name'
    searchInput.maxLength = 32
    searchInput.autocomplete = 'off'
    searchInput.autocapitalize = 'off'
    searchInput.spellcheck = false
    searchInput.placeholder = '输入昵称'
    searchLabel.append(searchInput)
    card.append(searchLabel)

    const listBox = el('div', 'web-direct-list')
    listBox.setAttribute('role', 'listbox')
    listBox.setAttribute('aria-label', '联系人')

    const hint = el('p', 'web-gate-hint')
    const { row, cancel, confirm } = dialogActions('取消', '开始私聊', false)
    card.append(listBox, row, hint)

    function finish(value) {
      if (settled) return
      settled = true
      if (modal) modal.close()
      resolve(value)
    }

    modal = openModal(card, () => {
      if (!busy) finish(null)
    })

    function setHint(text, isError) {
      hint.textContent = text || ''
      hint.classList.toggle('is-error', Boolean(isError))
    }

    function updateButtons() {
      confirm.disabled = busy || searchInput.value.trim() === ''
      cancel.disabled = busy
      searchInput.disabled = busy
      for (const button of listBox.querySelectorAll('.direct-contact')) button.disabled = busy
    }

    function contactButton(contact, byName) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'direct-contact' + (byName ? ' is-by-name' : '')
      button.dataset.name = contact.name
      button.disabled = busy

      const avatar = el('span', 'direct-contact-avatar')
      if (byName) {
        avatar.textContent = '＋'
        avatar.setAttribute('aria-hidden', 'true')
      } else {
        avatar.dataset.avatarName = contact.name
        avatar.setAttribute('aria-hidden', 'true')
      }

      const main = el('span', 'direct-contact-main')
      main.append(el('span', 'direct-contact-name', contact.name))
      if (byName) main.append(el('span', 'direct-contact-meta', '按昵称查找并开始私聊'))
      else if (contact.admin) main.append(el('span', 'direct-contact-meta', '管理员'))
      button.append(avatar, main)
      button.addEventListener('click', () => {
        void start(byName ? searchInput.value.trim() : contact.name)
      })
      return button
    }

    function renderList() {
      if (settled) return
      const query = searchInput.value.trim()
      const lower = query.toLowerCase()
      const matches = contacts.filter((contact) => contact.name.toLowerCase().includes(lower))
      listBox.replaceChildren()
      if (loading && contacts.length === 0) {
        listBox.append(el('p', 'direct-empty', '正在加载联系人…'))
        updateButtons()
        return
      }
      if (query !== '' && !contacts.some((contact) => contact.name.toLowerCase() === lower)) {
        listBox.append(contactButton({ name: query }, true))
      }
      for (const contact of matches) listBox.append(contactButton(contact, false))
      if (listBox.childElementCount === 0) {
        listBox.append(el('p', 'direct-empty', '还没有可聊天的联系人；输入对方完整昵称即可发起私聊。'))
      }
      if (loadError) {
        listBox.prepend(el('p', 'direct-empty', '联系人加载失败，仍可输入完整昵称发起私聊：' + loadError))
      }
      updateButtons()
    }

    async function start(rawName) {
      if (busy || settled) return
      const typed = String(rawName == null ? '' : rawName).trim()
      if (typed === '') {
        setHint('请输入对方昵称。', true)
        searchInput.focus()
        return
      }
      const exact = contacts.find((contact) => contact.name.toLowerCase() === typed.toLowerCase())
      const target = exact ? exact.name : typed
      busy = true
      updateButtons()
      setHint('正在发起私聊…')
      try {
        const result = await opts.onStart(target)
        finish(result || true)
      } catch (err) {
        if (settled) return
        busy = false
        updateButtons()
        setHint(err && err.message ? err.message : '发起私聊失败，请重试', true)
      }
    }

    searchInput.addEventListener('input', () => {
      setHint('')
      renderList()
    })
    card.addEventListener('submit', (event) => {
      event.preventDefault()
      if (busy || settled) return
      const query = searchInput.value.trim()
      if (query === '') {
        updateButtons()
        return
      }
      void start(query)
    })
    cancel.addEventListener('click', () => {
      if (!busy) finish(null)
    })

    renderList()
    const loader = typeof opts.loadContacts === 'function'
      ? Promise.resolve().then(() => opts.loadContacts())
      : Promise.resolve({ contacts: [] })
    loader
      .then((payload) => {
        if (settled) return
        const seen = new Set()
        const self = typeof opts.selfName === 'string' ? opts.selfName.toLowerCase() : ''
        contacts = (Array.isArray(payload && payload.contacts) ? payload.contacts : [])
          .filter((contact) => contact && typeof contact.name === 'string' && contact.name !== '')
          .map((contact) => ({
            name: contact.name,
            admin: contact.admin === true,
          }))
          .filter((contact) => {
            const key = contact.name.toLowerCase()
            if (key === self || seen.has(key)) return false
            seen.add(key)
            return true
          })
        loading = false
        renderList()
      })
      .catch((err) => {
        if (settled) return
        loading = false
        loadError = err && err.message ? err.message : '请检查网络'
        renderList()
      })

    searchInput.focus()
  })
}

/**
 * "编辑群公告": owner/global-admin text editor, including clearing.
 *
 * @param {{
 *   announcement?: string,
 *   onSave: (text: string) => Promise<any>,
 * }} options
 * @returns {Promise<any|null>}
 */
export function openAnnouncementDialog(options) {
  const opts = options || {}
  return new Promise((resolve) => {
    let settled = false
    let busy = false
    let uploading = false
    let uploadController = null
    let cancelRequested = false
    let saveAttempted = false
    let saveFailed = false
    let modal = null
    const sessionEmbeds = new Map()
    const initialEmbeds = announcementEmbedPaths(typeof opts.announcement === 'string' ? opts.announcement : '')

    const card = document.createElement('form')
    card.className = 'web-gate-card web-room-dialog web-announcement-dialog'
    card.autocomplete = 'off'
    card.append(el('h1', '', '编辑群公告'))
    card.append(
      el(
        'p',
        'web-gate-note',
        '支持 Markdown：可直接输入、上传 .md 文件，或嵌入图片和文件；保存后所有成员都会看到自动渲染的公告。最多 ' +
          MAX_ANNOUNCEMENT_CHARS +
          ' 个字符，留空保存即可清空。',
      ),
    )

    /* Uploading a .md file only reads its text into the editor; the normal
       保存公告 path still validates and broadcasts it. This keeps a bad file
       from replacing a working announcement until the moderator confirms. */
    const uploadRow = el('div', 'web-announcement-upload')
    const uploadButton = el('button', 'btn web-announcement-upload-btn', '上传 .md 文件')
    uploadButton.type = 'button'
    uploadButton.id = 'web-announcement-upload'
    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    fileInput.id = 'web-announcement-file'
    fileInput.accept = '.md,text/markdown'
    fileInput.hidden = true
    const uploadStatus = el('span', 'web-announcement-upload-status')
    uploadStatus.setAttribute('aria-live', 'polite')
    let embedButton = null
    let embedInput = null
    if (typeof opts.onEmbedFile === 'function' && typeof opts.onReleaseFile === 'function') {
      embedButton = el('button', 'btn web-announcement-upload-btn', '嵌入文件')
      embedButton.type = 'button'
      embedButton.id = 'web-announcement-embed'
      embedButton.title = '上传图片或文件并插入公告正文'
      embedInput = document.createElement('input')
      embedInput.type = 'file'
      embedInput.id = 'web-announcement-embed-file'
      embedInput.multiple = true
      embedInput.hidden = true
    }
    uploadRow.append(
      ...[uploadButton, embedButton, fileInput, embedInput, uploadStatus].filter(Boolean),
    )
    card.append(uploadRow)

    function setUploadStatus(text, isError) {
      uploadStatus.textContent = text || ''
      uploadStatus.classList.toggle('is-error', Boolean(isError))
    }

    async function loadMarkdownFile(file) {
      if (!file) return
      const name = typeof file.name === 'string' && file.name !== '' ? file.name : '公告.md'
      if (!/\.md$/i.test(name)) {
        setUploadStatus('只支持 .md 文件', true)
        return
      }
      if (file.size > 1024 * 1024) {
        setUploadStatus('这个文件太大，公告最多 ' + MAX_ANNOUNCEMENT_CHARS + ' 个字符', true)
        return
      }
      let raw = ''
      try {
        raw = await file.text()
      } catch {
        setUploadStatus('读取文件失败，请重试', true)
        return
      }
      const text = String(raw)
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trim()
      if (text === '') {
        setUploadStatus('这个 .md 文件没有内容', true)
        return
      }
      if (text.length > MAX_ANNOUNCEMENT_CHARS) {
        setUploadStatus('公告最多 ' + MAX_ANNOUNCEMENT_CHARS + ' 个字符，这个文件有 ' + text.length + ' 个字符', true)
        return
      }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
        setUploadStatus('文件包含不支持的字符', true)
        return
      }
      textarea.value = text
      textarea.focus({ preventScroll: true })
      textarea.setSelectionRange(0, 0)
      textarea.scrollTop = 0
      hint.classList.remove('is-error')
      hint.textContent = ''
      setUploadStatus('已载入「' + name + '」 · ' + text.length + ' 字符，点「保存公告」后自动渲染')
    }

    uploadButton.addEventListener('click', () => {
      if (!busy && !uploading) fileInput.click()
    })
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0]
      fileInput.value = ''
      if (file && !busy && !uploading) void loadMarkdownFile(file)
    })

    function releasePath(path, token) {
      if (typeof opts.onReleaseFile !== 'function' || typeof path !== 'string' || path === '') return
      void Promise.resolve(opts.onReleaseFile(path, token)).catch(() => {})
    }

    function insertEmbedMarkdown(markdown) {
      const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length
      const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start
      const before = textarea.value.slice(0, start)
      const after = textarea.value.slice(end)
      const lead = before === '' || before.endsWith('\n') ? '' : '\n'
      const tail = after === '' || after.startsWith('\n') ? '' : '\n'
      const next = before + lead + markdown + tail + after
      if (next.length > MAX_ANNOUNCEMENT_CHARS) return null
      textarea.value = next
      textarea.focus({ preventScroll: true })
      const cursor = (before + lead + markdown).length
      textarea.setSelectionRange(cursor, cursor)
      textarea.scrollTop = textarea.scrollHeight
      return next
    }

    function releaseSessionEmbeds(savedText) {
      if (sessionEmbeds.size === 0) return
      const savedPaths = savedText === null ? new Set() : announcementEmbedPaths(savedText)
      for (const [path, entry] of sessionEmbeds) {
        /* Keep this upload's reference only when its marker is in the saved
           text and the file was not already embedded before this edit. If it
           was removed and re-uploaded, the old reference survives in the
           announcement, so this extra one must be released. */
        if (!savedPaths.has(path) || initialEmbeds.has(path)) releasePath(path, entry.token)
      }
      sessionEmbeds.clear()
    }

    /* Upload each chosen file through the room's attachment pipeline and insert
       a Markdown embed at the caret. A multi-file pick runs one at a time and
       reports progress in the status line below the buttons. */
    async function embedFiles(files) {
      const list = Array.from(files || [])
      if (list.length === 0 || uploading || busy || settled || !embedButton || typeof opts.onEmbedFile !== 'function') return
      uploading = true
      cancelRequested = false
      embedButton.disabled = true
      uploadButton.disabled = true
      confirm.disabled = true
      try {
        for (let i = 0; i < list.length; i += 1) {
          if (cancelRequested || settled) break
          const file = list[i]
          const label = file && file.name ? String(file.name) : '文件'
          uploadController = new AbortController()
          setUploadStatus('正在上传 ' + (i + 1) + '/' + list.length + '：' + label + '…')
          let attach = null
          try {
            attach = await opts.onEmbedFile(
              file,
              (loaded, total) => {
                if (settled || cancelRequested) return
                const percent = Number(total) > 0 ? Math.round(Math.min(100, (Number(loaded) / Number(total)) * 100)) : 0
                setUploadStatus(
                  '正在上传 ' + (i + 1) + '/' + list.length + '：' + label + (percent > 0 ? ' ' + percent + '%' : '…'),
                )
              },
              uploadController.signal,
            )
          } finally {
            uploadController = null
          }
          if (cancelRequested || settled) {
            if (attach && attach.path) releasePath(attach.path, attach.token)
            break
          }
          if (!attach || typeof attach.path !== 'string' || attach.path === '') {
            throw new Error('嵌入文件失败，请重试')
          }
          const meta = {
            path: attach.path,
            name: typeof attach.name === 'string' && attach.name !== '' ? attach.name : label,
            size: Number(attach.size) || Number(file && file.size) || 0,
            kind: Number(attach.kind) || 1,
            durationMs: Number(attach.durationMs) || 0,
          }
          if (announcementEmbedPaths(textarea.value).has(meta.path)) {
            /* The same bytes are already embedded; drop the extra reference. */
            releasePath(meta.path, attach.token)
            setUploadStatus('「' + meta.name + '」已经在公告中')
            continue
          }
          const next = insertEmbedMarkdown(announcementFileMarkdown(meta))
          if (next === null) {
            releasePath(meta.path, attach.token)
            setUploadStatus(
              '公告最多 ' + MAX_ANNOUNCEMENT_CHARS + ' 个字符，无法再嵌入「' + meta.name + '」',
              true,
            )
            break
          }
          sessionEmbeds.set(meta.path, { token: attach.token })
          hint.classList.remove('is-error')
          hint.textContent = ''
          setUploadStatus(
            '已嵌入「' + meta.name + '」 · ' + formatFileSize(meta.size) + '，点「保存公告」后生效',
          )
        }
      } catch (err) {
        if (!cancelRequested) {
          setUploadStatus(err && err.message ? err.message : '嵌入文件失败，请重试', true)
        }
      } finally {
        uploading = false
        uploadController = null
        if (embedButton) embedButton.disabled = false
        uploadButton.disabled = false
        if (!busy && !settled) confirm.disabled = false
        if (cancelRequested && !settled) {
          cancelRequested = false
          finish(null)
        }
      }
    }

    if (embedButton && embedInput) {
      embedButton.addEventListener('click', () => {
        if (!busy && !uploading) embedInput.click()
      })
      embedInput.addEventListener('change', () => {
        const files = Array.from(embedInput.files || [])
        embedInput.value = ''
        if (!busy && !uploading) void embedFiles(files)
      })
    }

    const label = el('label')
    label.append(el('span', '', '群公告内容（Markdown）'))
    const textarea = document.createElement('textarea')
    textarea.name = 'room-announcement'
    textarea.rows = 8
    textarea.maxLength = MAX_ANNOUNCEMENT_CHARS
    textarea.placeholder = '输入群公告内容，上传 .md 文件，或嵌入图片和文件…'
    textarea.value = typeof opts.announcement === 'string' ? opts.announcement : ''
    label.append(textarea)
    card.append(label)

    const hint = el('p', 'web-gate-hint')
    const { row, cancel, confirm } = dialogActions('取消', '保存公告', false)
    card.append(row, hint)

    function finish(value) {
      if (settled) return
      if (uploading) {
        /* Abort the active upload; embedFiles' finally calls finish again once
           the upload has cleaned up its half-written object. */
        cancelRequested = true
        setUploadStatus('正在取消上传…')
        try {
          uploadController?.abort()
        } catch {
          /* already aborted */
        }
        return
      }
      settled = true
      if (sessionEmbeds.size > 0) {
        if (value === null) {
          /* A failed save may still have reached the server. Keep those objects
             on this uncertain path rather than deleting a live announcement's
             file; ordinary cancel/close releases every unused upload. */
          if (!saveAttempted || !saveFailed) releaseSessionEmbeds(null)
          else sessionEmbeds.clear()
        } else {
          const savedText =
            value && typeof value === 'object' && typeof value.announcement === 'string'
              ? value.announcement
              : textarea.value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
          releaseSessionEmbeds(savedText)
        }
      }
      if (modal) modal.close()
      resolve(value)
    }

    modal = openModal(card, () => {
      if (!busy) finish(null)
    })

    card.addEventListener('submit', async (event) => {
      event.preventDefault()
      if (busy || uploading || settled) return
      busy = true
      saveAttempted = true
      saveFailed = false
      confirm.disabled = true
      cancel.disabled = true
      uploadButton.disabled = true
      if (embedButton) embedButton.disabled = true
      textarea.disabled = true
      hint.classList.remove('is-error')
      hint.textContent = '正在保存…'
      try {
        const result = await opts.onSave(textarea.value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim())
        saveFailed = false
        finish(result || true)
      } catch (err) {
        if (settled) return
        busy = false
        saveFailed = true
        confirm.disabled = false
        cancel.disabled = false
        uploadButton.disabled = false
        if (embedButton) embedButton.disabled = false
        textarea.disabled = false
        hint.classList.add('is-error')
        hint.textContent = err && err.message ? err.message : '保存群公告失败，请重试'
      }
    })
    cancel.addEventListener('click', () => {
      if (!busy) finish(null)
    })

    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
  })
}

/**
 * "群公告": a read-only view of the complete announcement.
 *
 * The chat banner only shows one line, so this dialog is where members read
 * the whole multi-line notice, its last editor and update time. Moderators can
 * go straight into the existing editor from here; somebody who hid the banner
 * can bring it back without reloading.
 *
 * @param {{
 *   text: string,
 *   updatedBy?: string,
 *   updatedAt?: string,
 *   canEdit?: boolean,
 *   hidden?: boolean,
 *   fileUrl?: (meta: object, inline: boolean) => string,
 * }} options
 * @returns {Promise<'close'|'edit'|'show'>}
 */
export function openAnnouncementViewer(options) {
  const opts = options || {}
  return new Promise((resolve) => {
    let settled = false
    let modal = null

    const card = el('div', 'web-gate-card web-announcement-viewer')
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')
    card.setAttribute('aria-label', '群公告')
    card.append(el('h1', '', '📢 群公告'))

    const author = typeof opts.updatedBy === 'string' ? opts.updatedBy.trim() : ''
    const when = roomMeta(opts.updatedAt)
    const meta = el('p', 'web-announcement-viewer-meta')
    if (author) meta.textContent = '由 ' + author + ' 更新' + (when ? ' · ' + when : '')
    else if (when) meta.textContent = '更新于 ' + when
    meta.hidden = meta.textContent === ''

    const body = el('div', 'web-announcement-viewer-body md')
    body.tabIndex = 0
    body.setAttribute('role', 'article')
    body.setAttribute('aria-label', '群公告内容')
    /* Announcements are Markdown whether typed or loaded from a .md file.
       Render into an inert template first so embedded file markers can become
       rich cards before any image requests are made. */
    const template = document.createElement('template')
    template.innerHTML = renderMarkdown(typeof opts.text === 'string' ? opts.text : '').html
    enhanceAnnouncementEmbeds(template.content, opts.fileUrl)
    body.append(template.content)

    const actions = el('div', 'web-gate-actions')
    const addAction = (label, className, value, id) => {
      const button = el('button', className, label)
      button.type = 'button'
      if (id) button.id = id
      button.addEventListener('click', () => finish(value))
      actions.append(button)
      return button
    }

    card.append(meta, body, actions)

    function finish(value) {
      if (settled) return
      settled = true
      if (modal) modal.close()
      resolve(value)
    }

    modal = openModal(card, () => finish('close'))

    if (opts.hidden) {
      addAction('显示公告栏', 'btn btn-ghost web-announcement-show', 'show', 'web-announcement-viewer-show')
    }
    if (opts.canEdit) {
      addAction('编辑公告', 'btn btn-primary web-announcement-edit', 'edit', 'web-announcement-viewer-edit')
    }
    const closeButton = addAction(
      '关闭',
      opts.canEdit ? 'btn btn-ghost' : 'btn btn-primary',
      'close',
      'web-announcement-viewer-close',
    )

    body.focus({ preventScroll: true })
    body.scrollTop = 0
    closeButton.setAttribute('aria-label', '关闭群公告')
  })
}

/**
 * "Remove from my list" confirmation.
 *
 * Removing is deliberately not deleting: the room and its log stay where they
 * are and keep working for everybody else, which the text has to say or the
 * button would look like it destroys shared history.
 *
 * @param {string} title
 * @returns {Promise<boolean>}
 */
export function confirmRemoveRoom(title) {
  return confirmDanger({
    title: '移除房间',
    message:
      '「' + title + '」会从你的房间列表里消失。聊天记录和房间本身都会保留，其他成员不受影响；想回来时用原来的房间密码重新加入即可。',
    confirmLabel: '移除',
    danger: true,
  })
}

/**
 * The one confirmation dialog a destructive action needs.
 *
 * @param {{ title: string, message: string, confirmLabel: string, danger?: boolean }} options
 * @returns {Promise<boolean>}
 */
export function confirmDanger(options) {
  return new Promise((resolve) => {
    let settled = false
    const card = document.createElement('form')
    card.className = 'web-gate-card web-room-confirm'

    card.append(el('h1', '', options.title))
    card.append(el('p', 'web-gate-note', options.message))

    const { row, cancel, confirm } = dialogActions('取消', options.confirmLabel, options.danger !== false)
    card.append(row)

    const finish = (value) => {
      if (settled) return
      settled = true
      modal.close()
      resolve(value)
    }
    const modal = openModal(card, () => finish(false))

    cancel.addEventListener('click', () => finish(false))
    confirm.addEventListener('click', () => finish(true))
    /* Enter in the dialog confirms; it is a form so the browser wires it. */
    card.addEventListener('submit', (event) => {
      event.preventDefault()
      finish(true)
    })

    cancel.focus()
  })
}

/**
 * The room-management dialog: owner powers over one room.
 *
 * Shown only when the server said this account may manage the open room (the
 * creator, or a global admin). Everything here is presentation and intent; the
 * mutations are callbacks into the shim, and every one of them is re-checked by
 * the server, so a hand-edited DOM cannot grant anything.
 *
 * Looked-up member data is passed in rather than fetched here: this module
 * prefers callbacks for anything the host may want to own, and falls back to the
 * join surface the shim publishes on `window.tcpchat.rooms` for the approval
 * settings and queue. With no join surface at all those two sections are hidden,
 * so an older bridge keeps exactly the dialog it had.
 *
 * @param {{
 *   title: string,
 *   onLoadMembers: () => Promise<object>,
 *   onRename: (title: string) => Promise<object>,
 *   onChangePassword?: (password: string) => Promise<object>,
 *   onAddMember: (name: string) => Promise<object>,
 *   onRemoveMember: (name: string) => Promise<void>,
 *   onClear: () => Promise<number>,
 *   onDissolve: () => Promise<void>,
 *   onJoinMode?: () => Promise<object>,
 *   onSetJoinMode?: (mode: 'free'|'approval') => Promise<object>,
 *   onJoinRequests?: () => Promise<object>,
 *   onDecideJoin?: (name: string, approve: boolean) => Promise<object>,
 *   onJoinModeChanged?: (mode: 'free'|'approval') => void,
 *   reserved?: boolean,
 * }} options
 */
export function openRoomManageDialog(options) {
  const card = el('div', 'web-gate-card web-manage-card')
  /* BIG群 is the deployment's group: the server refuses to rename or dissolve
     it, so the controls are not offered at all (rename/dissolve buttons are
     hidden below). */
  const reserved = options.reserved === true
  card.append(el('h1', '', '群管理'))
  card.append(
    el(
      'p',
      'web-gate-note',
      reserved
        ? '这是系统群「BIG群」：不能改名、修改密码、解散或退出；下面仍可新增/移除成员和清空聊天记录。'
        : '你是这个房间的群主（或总管理员），可以改群名、修改群密码、新增和移除成员、清空聊天记录或解散群聊。',
    ),
  )
  if (Number.isSafeInteger(Number(options.groupNo)) && Number(options.groupNo) > 0) {
    const groupNoNote = el('p', 'web-manage-groupno', '群号：' + Number(options.groupNo))
    groupNoNote.id = 'manage-group-no'
    card.append(groupNoNote)
  }

  /* Rename. */
  const renameSection = el('div', 'web-manage-section')
  renameSection.id = 'manage-rename'
  renameSection.hidden = reserved
  renameSection.append(el('div', 'web-manage-label', '群名称'))
  const renameRow = el('div', 'web-manage-row')
  const titleInput = document.createElement('input')
  titleInput.type = 'text'
  titleInput.id = 'manage-title'
  titleInput.maxLength = 40
  titleInput.autocomplete = 'off'
  titleInput.value = typeof options.title === 'string' ? options.title : ''
  titleInput.placeholder = '群名称'
  const saveButton = el('button', 'btn', '保存')
  saveButton.type = 'button'
  renameRow.append(titleInput, saveButton)
  renameSection.append(renameRow)
  card.append(renameSection)

  /* Join password. The current password is never shown: the server stores only
     a verifier and deliberately cannot recover it. */
  const passwordSection = el('div', 'web-manage-section')
  passwordSection.id = 'manage-password'
  passwordSection.hidden = reserved
  passwordSection.append(el('div', 'web-manage-label', '群密码'))
  const passwordRow = el('div', 'web-manage-row')
  const passwordInput = document.createElement('input')
  passwordInput.type = 'password'
  passwordInput.id = 'manage-password-input'
  passwordInput.autocomplete = 'new-password'
  passwordInput.placeholder = '新密码（1-200 个字符）'
  passwordInput.maxLength = 200
  const passwordButton = el('button', 'btn', '保存密码')
  passwordButton.type = 'button'
  passwordButton.id = 'manage-password-save'
  passwordRow.append(passwordInput, passwordButton)
  passwordSection.append(passwordRow)
  passwordSection.append(
    el(
      'p',
      'web-manage-note',
      '修改后，之后加入的人要用新密码；已经在群里的成员不受影响，不用重新进入。',
    ),
  )
  card.append(passwordSection)

  /* Add a member by nickname. The row below is the membership list itself, so
     the action and its result are read together. */
  const addSection = el('div', 'web-manage-section')
  addSection.append(el('div', 'web-manage-label', '新增成员'))
  const addRow = el('div', 'web-manage-row')
  const addInput = document.createElement('input')
  addInput.type = 'text'
  addInput.id = 'manage-add-name'
  addInput.maxLength = 32
  addInput.autocomplete = 'off'
  addInput.placeholder = '对方已注册的昵称'
  addInput.setAttribute('aria-label', '新增成员昵称')
  const addButton = el('button', 'btn', '添加')
  addButton.type = 'button'
  addRow.append(addInput, addButton)
  addSection.append(
    addRow,
    el(
      'p',
      'web-manage-note',
      '输入对方的昵称即可把 TA 加进这个房间。TA 刷新页面或切回页面后，房间列表里就会出现这个群，之后不用密码也能进入。',
    ),
  )
  card.append(addSection)

  /* 加入方式: free join (know the password and you are in) versus approval join
     (a moderator decides). Shown only when the bridge publishes the join API —
     an older page hides the whole feature instead of showing dead controls. */
  const joinModeSection = el('div', 'web-manage-section web-manage-joinmode-section')
  joinModeSection.id = 'manage-joinmode'
  joinModeSection.append(el('div', 'web-manage-label', '加入方式'))
  const joinModeRow = el('div', 'web-manage-joinmode')
  const joinModeFree = el('button', 'btn web-manage-joinmode-option', '自由加入')
  joinModeFree.type = 'button'
  const joinModeApproval = el('button', 'btn web-manage-joinmode-option', '审批加入')
  joinModeApproval.type = 'button'
  joinModeRow.append(joinModeFree, joinModeApproval)
  const joinModeNote = el(
    'p',
    'web-manage-note',
    '自由加入：知道房间密码就能进入；审批加入：需要群主或管理员同意后才能进入。',
  )
  const joinModeStatus = el('p', 'web-manage-note web-manage-joinstatus')
  joinModeSection.append(joinModeRow, joinModeNote, joinModeStatus)
  joinModeSection.hidden = true
  card.append(joinModeSection)

  /* Members. */
  const membersSection = el('div', 'web-manage-section')
  const membersLabel = el('div', 'web-manage-label', '成员')
  const memberCount = el('span', '', '')
  membersLabel.append(memberCount)
  const membersBox = el('div', 'web-manage-members')
  membersSection.append(membersLabel, membersBox)
  card.append(membersSection)

  /* 待审批申请: only an approval room has any, so the section appears only after
     the mode is known and 审批加入 is selected. */
  const requestsSection = el('div', 'web-manage-section web-manage-requests-section')
  const requestsLabel = el('div', 'web-manage-label', '待审批申请')
  const requestCount = el('span', '', '')
  requestsLabel.append(requestCount)
  const requestsBox = el('div', 'web-manage-requests')
  requestsSection.append(requestsLabel, requestsBox)
  requestsSection.hidden = true
  card.append(requestsSection)

  /* Room-level actions. */
  const actionsSection = el('div', 'web-manage-section')
  actionsSection.append(el('div', 'web-manage-label', '群操作'))
  const actionsRow = el('div', 'web-manage-actions')
  const clearButton = el('button', 'btn', '清空聊天记录')
  clearButton.type = 'button'
  const dissolveButton = el('button', 'btn btn-danger', '解散群聊')
  dissolveButton.type = 'button'
  dissolveButton.id = 'manage-dissolve'
  dissolveButton.hidden = reserved
  actionsRow.append(clearButton, dissolveButton)
  actionsSection.append(actionsRow)
  card.append(actionsSection)

  const hint = el('p', 'web-gate-hint')
  card.append(hint)
  const footer = el('div', 'web-manage-footer')
  const closeButton = el('button', 'btn btn-ghost', '关闭')
  closeButton.type = 'button'
  footer.append(closeButton)
  card.append(footer)

  function setHint(text, isError) {
    hint.textContent = text || ''
    hint.classList.toggle('is-error', Boolean(isError))
  }

  let busy = false
  /** Run one action with the dialog in a busy state and its error inline. */
  async function run(pendingText, action) {
    if (busy) return
    busy = true
    setHint(pendingText)
    for (const button of [saveButton, passwordButton, addButton, clearButton, dissolveButton]) button.disabled = true
    try {
      await action()
    } catch (err) {
      setHint(err && err.message ? err.message : '操作失败，请重试', true)
    } finally {
      busy = false
      for (const button of [saveButton, passwordButton, addButton, clearButton, dissolveButton]) button.disabled = false
    }
  }

  function paintMembers(data) {
    const members = data && Array.isArray(data.members) ? data.members : []
    const selfName = data && typeof data.selfName === 'string' ? data.selfName : ''
    const globalAdmin = Boolean(data && data.globalAdmin)
    memberCount.textContent = '成员（' + members.length + '）'
    membersBox.replaceChildren()
    if (members.length === 0) {
      membersBox.append(el('p', 'room-manage-empty', '还没有成员'))
      return
    }
    for (const member of members) {
      const row = el('div', 'room-member')
      /* The avatar column is painted by web/avatars.js from data-avatar-name; a
         member without a picture shows a coloured initial. */
      const memberAvatar = el('span', 'room-member-avatar')
      memberAvatar.dataset.avatarName = member.name || ''
      memberAvatar.setAttribute('aria-hidden', 'true')
      row.append(memberAvatar)
      row.append(el('span', 'room-member-name', member.name || '—'))
      if (member.owner) row.append(el('span', 'room-member-badge is-owner', '群主'))
      if (member.admin) row.append(el('span', 'room-member-badge is-admin', '管理员'))
      row.append(el('span', 'room-member-meta', member.joinedAt ? '加入于 ' + roomMeta(member.joinedAt) : ''))
      /* No remove button for yourself, and only a global admin may remove the
         room's owner; the server enforces both, this just avoids the dead click. */
      const removable = member.name !== selfName && (!member.owner || globalAdmin)
      if (removable) {
        const button = el('button', 'btn btn-danger', '移除')
        button.type = 'button'
        button.addEventListener('click', () =>
          void run('正在移除…', async () => {
            const ok = await confirmDanger({
              title: '移除成员',
              message:
                '把「' +
                (member.name || '') +
                '」移出这个房间？TA 的列表里会消失，正在聊天的话会被断开；对方仍可用房间密码重新加入。',
              confirmLabel: '移除',
              danger: true,
            })
            if (!ok) {
              setHint('')
              return
            }
            await options.onRemoveMember(member.name)
            paintMembers(await options.onLoadMembers())
            setHint('已移除「' + (member.name || '') + '」')
          }),
        )
        row.append(button)
      }
      membersBox.append(row)
    }
  }

  async function refreshMembers() {
    paintMembers(await options.onLoadMembers())
  }

  /* ---- 加入方式 and the approval queue ------------------------------ */

  /* The bridge's join methods, looked up by name: an older page has none of
     them, and then the two new sections stay hidden instead of showing dead
     controls. The options callbacks win when a host passes them explicitly. */
  const callJoinMode = typeof options.onJoinMode === 'function' ? options.onJoinMode : joinApiMethod('joinMode')
  const callSetJoinMode = typeof options.onSetJoinMode === 'function' ? options.onSetJoinMode : joinApiMethod('setJoinMode')
  const callJoinRequests = typeof options.onJoinRequests === 'function' ? options.onJoinRequests : joinApiMethod('joinRequests')
  const callDecideJoin = typeof options.onDecideJoin === 'function' ? options.onDecideJoin : joinApiMethod('decideJoin')
  let roomJoinMode = 'free'
  let joinModeBusy = false
  let requestsBusy = false
  let requestsTimer = null
  let requestsFocus = null
  let closed = false

  function paintJoinMode() {
    const approval = roomJoinMode === 'approval'
    joinModeFree.classList.toggle('is-active', !approval)
    joinModeApproval.classList.toggle('is-active', approval)
    joinModeFree.setAttribute('aria-pressed', String(!approval))
    joinModeApproval.setAttribute('aria-pressed', String(approval))
    joinModeFree.disabled = joinModeBusy
    joinModeApproval.disabled = joinModeBusy
    joinModeStatus.classList.toggle('is-error', false)
    requestsSection.hidden = !approval
  }

  /** Draw the pending applications, each with its 同意 / 拒绝 buttons. */
  function paintRequests(requests) {
    const pending = (Array.isArray(requests) ? requests : []).filter(
      (request) => request && request.state === 'pending' && typeof request.name === 'string' && request.name !== '',
    )
    requestCount.textContent = '待审批申请（' + pending.length + '）'
    requestsBox.replaceChildren()
    if (pending.length === 0) {
      requestsBox.append(el('p', 'room-manage-empty', '暂无待审批申请'))
      return
    }
    for (const request of pending) {
      const row = el('div', 'room-join-request')
      row.dataset.name = request.name
      /* Painted by web/avatars.js from data-avatar-name, like member rows. */
      const avatar = el('span', 'room-join-request-avatar')
      avatar.dataset.avatarName = request.name
      avatar.setAttribute('aria-hidden', 'true')
      row.append(avatar)
      row.append(el('span', 'room-join-request-name', request.name))
      row.append(
        el('span', 'room-join-request-meta', request.requestedAt ? '申请于 ' + roomMeta(request.requestedAt) : ''),
      )
      const approve = el('button', 'btn', '同意')
      approve.type = 'button'
      const reject = el('button', 'btn btn-ghost', '拒绝')
      reject.type = 'button'
      approve.addEventListener('click', () => {
        void decideRequest(request, true, approve, reject)
      })
      reject.addEventListener('click', () => {
        void decideRequest(request, false, approve, reject)
      })
      row.append(approve, reject)
      requestsBox.append(row)
    }
  }

  async function refreshRequests() {
    if (roomJoinMode !== 'approval') {
      requestsSection.hidden = true
      return
    }
    requestsSection.hidden = false
    if (typeof callJoinRequests !== 'function' || requestsBusy || closed) return
    requestsBusy = true
    try {
      const answer = await callJoinRequests()
      if (!closed) paintRequests(answer && answer.requests)
    } catch (err) {
      if (!closed) {
        requestsBox.replaceChildren(
          el('p', 'room-manage-empty', err && err.message ? err.message : '待审批申请加载失败'),
        )
      }
    } finally {
      requestsBusy = false
    }
  }

  /** 同意 / 拒绝 one application, then re-read the queue (and members). */
  async function decideRequest(request, approve, approveButton, rejectButton) {
    if (typeof callDecideJoin !== 'function' || closed) return
    approveButton.disabled = true
    rejectButton.disabled = true
    joinModeStatus.classList.remove('is-error')
    joinModeStatus.textContent = (approve ? '正在同意「' : '正在拒绝「') + request.name + '」…'
    try {
      await callDecideJoin(request.name, approve)
      if (closed) return
      joinModeStatus.textContent = approve
        ? '已同意「' + request.name + '」加入。'
        : '已拒绝「' + request.name + '」的申请。'
      await refreshRequests()
      if (approve) {
        try {
          await refreshMembers()
        } catch {
          /* the joined member shows on the next open; the queue already updated */
        }
      }
    } catch (err) {
      if (!closed) {
        joinModeStatus.textContent = err && err.message ? err.message : '操作失败，请重试。'
        joinModeStatus.classList.add('is-error')
        approveButton.disabled = false
        rejectButton.disabled = false
      }
    }
  }

  /** Save one mode switch; switching to free admits every pending applicant. */
  async function writeJoinMode(mode) {
    if (joinModeBusy || closed || mode === roomJoinMode || typeof callSetJoinMode !== 'function') return
    joinModeBusy = true
    paintJoinMode()
    joinModeStatus.classList.remove('is-error')
    joinModeStatus.textContent = '正在保存加入方式…'
    try {
      const saved = await callSetJoinMode(mode)
      if (closed) return
      roomJoinMode = saved && saved.joinMode === 'approval' ? 'approval' : 'free'
      paintJoinMode()
      const approvedCount = saved && Number(saved.approvedCount) > 0 ? Number(saved.approvedCount) : 0
      if (roomJoinMode === 'free' && approvedCount > 0) {
        joinModeStatus.textContent = '已改为自由加入，' + approvedCount + ' 个待审批申请已自动通过。'
      } else {
        joinModeStatus.textContent = roomJoinMode === 'approval' ? '已改为审批加入。' : '已改为自由加入。'
      }
      await refreshRequests()
      /* Switching to free admits every pending applicant, so the member list can
         change even though no 同意 was clicked. */
      try {
        await refreshMembers()
      } catch {
        /* the next open of 群管理 shows the new members */
      }
      if (roomJoinMode === 'approval') startRequestsPolling()
      else stopRequestsPolling()
      if (typeof options.onJoinModeChanged === 'function') options.onJoinModeChanged(roomJoinMode)
    } catch (err) {
      if (!closed) {
        joinModeStatus.textContent = err && err.message ? err.message : '保存加入方式失败，请重试。'
        joinModeStatus.classList.add('is-error')
      }
    } finally {
      joinModeBusy = false
      if (!closed) paintJoinMode()
    }
  }

  function startRequestsPolling() {
    if (requestsTimer || typeof callJoinRequests !== 'function') return
    requestsTimer = setInterval(() => {
      void refreshRequests()
    }, 3000)
    requestsFocus = () => {
      void refreshRequests()
    }
    window.addEventListener('focus', requestsFocus)
  }

  function stopRequestsPolling() {
    if (requestsTimer) {
      clearInterval(requestsTimer)
      requestsTimer = null
    }
    if (requestsFocus) {
      window.removeEventListener('focus', requestsFocus)
      requestsFocus = null
    }
  }

  /** Read the room's join mode (and queue, for an approval room) on open. */
  async function loadJoinSettings() {
    if (reserved) {
      /* BIG群's join mode is fixed by the deployment; never offer a switch the
         server would refuse. */
      joinModeSection.hidden = true
      requestsSection.hidden = true
      return
    }
    if (typeof callJoinMode !== 'function') {
      joinModeSection.hidden = true
      requestsSection.hidden = true
      return
    }
    joinModeSection.hidden = false
    try {
      const answer = await callJoinMode()
      if (closed) return
      roomJoinMode = answer && answer.joinMode === 'approval' ? 'approval' : 'free'
      paintJoinMode()
      if (roomJoinMode === 'approval' && typeof callJoinRequests === 'function') {
        requestsSection.hidden = false
        await refreshRequests()
        if (!closed) startRequestsPolling()
      } else {
        requestsSection.hidden = true
      }
    } catch {
      /* An unreadable setting hides the sections instead of showing dead ones. */
      joinModeSection.hidden = true
      requestsSection.hidden = true
    }
  }

  joinModeFree.addEventListener('click', () => {
    void writeJoinMode('free')
  })
  joinModeApproval.addEventListener('click', () => {
    void writeJoinMode('approval')
  })

  /**
   * Add one member by nickname and paint the refreshed list.
   *
   * The dialog clears the input only after the server accepted (or said the
   * account was already a member), so a typo stays in place to be corrected.
   */
  async function addMember() {
    const name = addInput.value.trim()
    if (!name) {
      setHint('请输入对方的昵称。', true)
      addInput.focus()
      return
    }
    await run('正在添加…', async () => {
      const result = await options.onAddMember(name)
      const addedName = result && typeof result.name === 'string' && result.name !== '' ? result.name : name
      addInput.value = ''
      paintMembers(await options.onLoadMembers())
      if (result && result.added === true) setHint('已添加「' + addedName + '」')
      else setHint('「' + addedName + '」已经在房间里了。')
    })
  }

  addButton.addEventListener('click', () => void addMember())
  addInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    void addMember()
  })

  const saveRoomPassword = () =>
    void run('正在保存…', async () => {
      const password = passwordInput.value
      if (!password) {
        setHint('群密码不能为空。', true)
        return
      }
      if (typeof options.onChangePassword !== 'function') {
        setHint('当前版本不支持修改群密码。', true)
        return
      }
      await options.onChangePassword(password)
      passwordInput.value = ''
      setHint('群密码已更新。')
    })
  passwordButton.addEventListener('click', saveRoomPassword)
  passwordInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    saveRoomPassword()
  })

  saveButton.addEventListener('click', () =>
    void run('正在保存…', async () => {
      const title = titleInput.value.trim()
      if (!title) {
        setHint('群名称不能为空。', true)
        return
      }      if (title === (options.title || '')) {
        setHint('名称没有变化。')
        return
      }
      const saved = await options.onRename(title)
      options.title = saved && saved.title ? saved.title : title
      titleInput.value = options.title
      setHint('已保存。')
    }),
  )

  clearButton.addEventListener('click', () =>
    void run('正在清空…', async () => {
      const ok = await confirmDanger({
        title: '清空聊天记录',
        message: '清空这个房间的全部聊天记录？此操作不可撤销。',
        confirmLabel: '清空',
        danger: true,
      })
      if (!ok) {
        setHint('')
        return
      }
      const removed = await options.onClear()
      setHint('已清空 ' + (Number(removed) || 0) + ' 条消息。')
    }),
  )

  dissolveButton.addEventListener('click', () =>
    void run('正在解散…', async () => {
      const ok = await confirmDanger({
        title: '解散群聊',
        message:
          '解散后聊天记录会被清空，所有成员的房间列表里都会移除这个房间，且无法恢复。确定解散吗？',
        confirmLabel: '解散',
        danger: true,
      })
      if (!ok) {
        setHint('')
        return
      }
      close()
      await options.onDissolve()
    }),
  )

  const modal = openModal(card, () => close())
  function close() {
    closed = true
    stopRequestsPolling()
    modal.close()
  }
  closeButton.addEventListener('click', () => close())

  titleInput.focus()
  refreshMembers().catch((err) => setHint(err && err.message ? err.message : '成员加载失败', true))
  void loadJoinSettings()
}

/**
 * The in-page notification-permission prompt.
 *
 * The browser's own permission dialog is worth having, but asking for it cold —
 * before the user has seen a single message — is how a site gets permanently
 * blocked. So the request is wrapped in a page dialog that explains what the
 * permission is for and runs it only from an explicit click. A blocked browser
 * cannot be re-prompted at all, so for 'denied' the copy points at the place
 * that can re-allow it (the address bar on desktop, 设置 → 通知 on iOS) and the
 * button re-reads the state instead.
 *
 * Two non-desktop modes only explain, and never call the Notification API:
 *
 *   ios-install     iOS/iPadOS in a Safari tab. Web Push and the notification
 *                   permission only exist for a site added to the Home Screen,
 *                   so the request could not succeed from here; the copy says
 *                   how to install instead.
 *   ios-unsupported A Home Screen app on iOS/iPadOS < 16.4, where the
 *                   Notification API does not exist at all.
 *
 * The enable handler deliberately never disables 以后再说 and always answers:
 * shim-side the permission request has a timeout, and a browser that silently
 * swallows the request must still leave a clickable prompt with an explanation
 * rather than a card whose buttons look dead.
 *
 * @param {{
 *   permission: 'default'|'denied'|'unsupported',
 *   mode: 'ok'|'ios-install'|'ios-unsupported',
 *   ios?: boolean,
 *   onEnable?: () => Promise<string>,
 * }} options
 * @returns {Promise<'enabled'|'dismissed'>}
 */
export function openNotificationPrompt(options) {
  return new Promise((resolve) => {
    let settled = false
    let requesting = false
    const mode = options.mode || 'ok'
    const ios = options.ios === true
    const denied = mode === 'ok' && options.permission === 'denied'

    const card = el('div', 'web-gate-card web-notify-card')
    /* The platform mode, for the regression suite: the copy and the buttons are
       intentionally different on iOS, and a test has to be able to tell which
       prompt it is looking at. */
    card.dataset.mode = mode
    card.append(el('h1', '', '开启消息通知'))

    let note
    if (mode === 'ios-install') {
      note =
        'iPhone / iPad 上，网页通知只能在把本网站「添加到主屏幕」之后开启：点 Safari 的分享按钮，选择「添加到主屏幕」，再从主屏幕图标打开本应用。系统需要 iOS / iPadOS 16.4 或更高版本。'
    } else if (mode === 'ios-unsupported') {
      note =
        '这台设备上的浏览器还没有网页通知能力。请把系统升级到 iOS / iPadOS 16.4 或更高版本，并从主屏幕打开本应用后再试。'
    } else if (denied) {
      note = ios
        ? '通知已被拒绝。请打开 iOS 的「设置」→「通知」→「TCP Chat」允许通知，然后点下面的「重试」。'
        : '这个浏览器已经阻止了本站的通知。请点击地址栏左侧的站点图标（🔒 或 ⚙），把「通知」改成「允许」，然后点下面的「重试」。'
    } else {
      note = '浏览器通知还没有开启。开启后，当聊天窗口不在前面时，新消息会通过系统通知提醒你；消息内容只显示在你这台设备上。'
    }
    card.append(el('p', 'web-gate-note', note))
    const hint = el('p', 'web-gate-hint')
    const actions = el('div', 'web-gate-actions')
    card.append(actions, hint)

    const modal = openModal(card, () => finish('dismissed'))

    function finish(value) {
      if (settled) return
      settled = true
      modal.close()
      resolve(value)
    }

    if (mode !== 'ok') {
      /* Guidance only: there is nothing this page can request yet. */
      const gotIt = el('button', 'btn btn-primary', '知道了')
      gotIt.type = 'button'
      actions.append(gotIt)
      gotIt.addEventListener('click', () => finish('dismissed'))
      gotIt.focus()
      return
    }

    const later = el('button', 'btn btn-ghost', '以后再说')
    later.type = 'button'
    const enable = el('button', 'btn btn-primary', denied ? '重试' : '开启通知')
    enable.type = 'button'
    actions.append(later, enable)

    later.addEventListener('click', () => finish('dismissed'))
    enable.addEventListener('click', async () => {
      if (settled || requesting) return
      requesting = true
      enable.disabled = true
      hint.textContent = '正在请求通知权限…'
      try {
        /* The shim's request has its own timeout so it always answers; this one
           only guards against a host that never answers at all, and exists so
           the buttons can never be left disabled forever. */
        const permission = await Promise.race([
          options.onEnable(),
          new Promise((done) => setTimeout(() => done('timeout'), 15000)),
        ])
        if (permission === 'granted') {
          finish('enabled')
          return
        }
        if (permission === 'timeout') {
          hint.textContent = '浏览器没有响应。请再点一次「开启通知」，或稍后在设置里重试。'
        } else if (permission === 'denied') {
          hint.textContent = ios
            ? '通知仍然被拒绝。请到 iOS「设置 → 通知 → TCP Chat」允许通知后，再点「重试」。'
            : '浏览器仍然阻止通知。按上面的步骤在站点设置里允许后，再点「重试」。'
        } else {
          hint.textContent = '还没有获得通知权限，可以再点一次「开启通知」。'
        }
      } catch {
        hint.textContent = '请求通知权限失败，请稍后再试。'
      } finally {
        requesting = false
        enable.disabled = false
      }
    })

    enable.focus()
  })
}
