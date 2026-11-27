'use strict'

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
  onSelect: () => {},
  onRemove: () => {},
  onManage: () => {},
  onSignOut: () => {},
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
    if (typeof next.onSelect === 'function') handlers.onSelect = next.onSelect
    if (typeof next.onRemove === 'function') handlers.onRemove = next.onRemove
    if (typeof next.onManage === 'function') handlers.onManage = next.onManage
    if (typeof next.onSignOut === 'function') handlers.onSignOut = next.onSignOut
  }
  if (mounted) return
  mounted = true
  const add = document.getElementById('room-add')
  if (add) add.addEventListener('click', () => handlers.onAdd())
  const noRoomAdd = document.getElementById('web-no-room-add')
  if (noRoomAdd) noRoomAdd.addEventListener('click', () => handlers.onAdd())
  const manage = document.getElementById('btn-room-manage')
  if (manage) manage.addEventListener('click', () => handlers.onManage())
  const signOut = document.getElementById('room-signout')
  if (signOut) signOut.addEventListener('click', () => handlers.onSignOut())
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

/**
 * "18:12", "昨天", "星期三", "11月20日" — the WeChat chat-list timestamp.
 *
 * WeChat shows only the clock for today, then a relative label for the last
 * week, then the date; a room's last message time is a way to find the row, not
 * a timestamp anybody reads to the minute.
 */
export function wxTimeText(iso) {
  if (typeof iso !== 'string' || iso === '') return ''
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const when = new Date(time)
  const now = new Date()
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(when)) / 86400000)
  const clock = String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0')
  if (days <= 0) return clock
  if (days === 1) return '昨天'
  if (days < 7) return '星期' + '日一二三四五六'[when.getDay()]
  if (when.getFullYear() === now.getFullYear()) return when.getMonth() + 1 + '月' + when.getDate() + '日'
  return when.getFullYear() + '/' + (when.getMonth() + 1) + '/' + when.getDate()
}

/**
 * Draw the whole list from the server's answer, as WeChat chat rows.
 *
 * `extras.previews` maps a roomId to its newest message
 * ({ text, time }), which the shim keeps as messages arrive; the fallback says
 * something true about the room instead of inventing a last message.
 */
export function renderRoomList(rooms, activeRoom, extras) {
  const list = listEl()
  if (!list) return
  list.replaceChildren()

  const entries = Array.isArray(rooms) ? rooms : []
  const previews = extras && extras.previews instanceof Map ? extras.previews : new Map()
  if (entries.length === 0) {
    list.append(el('p', 'room-empty', '还没有房间'))
    return
  }

  for (const room of entries) {
    if (!room || typeof room.room !== 'string' || room.room === '') continue
    const title = displayTitleOf(room)

    const item = el('div', 'room-item')
    item.dataset.room = room.room
    item.tabIndex = 0
    item.setAttribute('role', 'button')
    item.title = title
    if (room.room === activeRoom) {
      item.classList.add('is-active')
      item.setAttribute('aria-current', 'true')
    }

    /* Group picture: a collage of the members the contacts cache knows about;
       avatars.js fills it from the data attributes. */
    const avatar = el('span', 'wx-avatar')
    avatar.dataset.avatarRoom = room.room
    avatar.dataset.avatarTitle = title
    avatar.setAttribute('aria-hidden', 'true')

    const main = el('div', 'room-item-main')
    const top = el('div', 'room-item-top')
    top.append(el('span', 'room-item-title', title))
    const preview = previews.get(room.room)
    const time = wxTimeText((preview && preview.time) || room.lastSeen)
    if (time) top.append(el('span', 'room-item-time', time))

    const bottom = el('div', 'room-item-bottom')
    let previewText = ''
    if (preview && typeof preview.text === 'string' && preview.text !== '') previewText = preview.text
    else if (room.isOwner) previewText = '群主 · 我创建的群聊'
    else if (typeof room.owner === 'string' && room.owner !== '') previewText = room.owner + ' 创建的群聊'
    else previewText = '群聊'
    bottom.append(el('span', 'room-item-preview', previewText))
    if (room.isOwner) bottom.append(el('span', 'room-item-owner', '群主'))
    main.append(top, bottom)

    item.append(avatar, main)

    const remove = el('button', 'room-item-del', '×')
    remove.type = 'button'
    remove.title = '从我的列表删除'
    remove.setAttribute('aria-label', '删除房间 ' + title)
    remove.addEventListener('click', (event) => {
      /* The row underneath selects the room; removing one is a different act. */
      event.stopPropagation()
      handlers.onRemove(room)
    })
    item.append(remove)

    const select = () => handlers.onSelect(room)
    item.addEventListener('click', select)
    item.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      select()
    })

    list.append(item)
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
      /* Only scroll when this row became active now; a redraw triggered by an
         incoming message must not yank a list the user scrolled away. */
      if (!item.dataset.wxWasActive) item.scrollIntoView({ block: 'nearest' })
      item.dataset.wxWasActive = '1'
    } else {
      item.removeAttribute('aria-current')
      delete item.dataset.wxWasActive
    }
  }
}

/**
 * Update one row's WeChat preview in place (no full list redraw).
 *
 * Every incoming message would otherwise rebuild the list, losing the mouse
 * hover, any active search filter and the user's scroll position. The list
 * structure only changes when rooms are added/removed/renamed.
 */
export function updateRoomRowPreview(roomId, preview) {
  const list = listEl()
  if (!list || typeof roomId !== 'string' || roomId === '') return
  const item = list.querySelector('.room-item[data-room="' + (window.CSS?.escape ? window.CSS.escape(roomId) : roomId) + '"]')
  if (!item) return
  const text = preview && typeof preview.text === 'string' && preview.text !== '' ? preview.text : '群聊'
  const time = preview && preview.time ? wxTimeText(preview.time) : ''
  const previewEl = item.querySelector('.room-item-preview')
  if (previewEl) previewEl.textContent = text
  let timeEl = item.querySelector('.room-item-time')
  if (time !== '') {
    if (!timeEl) {
      timeEl = el('span', 'room-item-time', time)
      item.querySelector('.room-item-top')?.append(timeEl)
    } else {
      timeEl.textContent = time
    }
  } else if (timeEl) {
    timeEl.remove()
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
 * "New room or join one" dialog.
 *
 * One password field is the whole model: the same password is the same room, a
 * new password is a new room, and the name is only meaningful in the second
 * case. The dialog cannot know which case it is before the server answers, so
 * it allows an empty name and shows the server's error inline — a user who only
 * has a password can type it and join without naming somebody else's room.
 *
 * @param {{ onSubmit: (values: { title: string, password: string }) => Promise<any> }} options
 * @returns {Promise<any|null>} the onSubmit result, or null when cancelled
 */
/**
 * "New room or join one" dialog.
 *
 * One password field is the whole model: the same password is the same room, a
 * new password is a new room, and the name is only meaningful in the second
 * case. The dialog cannot know which case it is before the server answers, so
 * it preflights the password as it is typed (debounced, with a sequence counter
 * so a stale answer cannot win) and, when the password turns out to belong to an
 * existing room, it shows that room's canonical name, locks the name field to it
 * and labels the button 加入房间. That is what keeps "the name I typed" and
 * "the name in the room list" from silently disagreeing after a room was renamed
 * — joining never renames somebody else's room, it adopts the name it already
 * has. A fresh password keeps the name editable, requires one, and labels the
 * button 创建房间.
 *
 * @param {{
 *   onPreview?: (password: string, title?: string) => Promise<{
 *     exists: boolean, title: string, member: boolean,
 *     titleChecked?: string, titleTaken?: boolean,
 *   }|null>,
 *   onCheckName?: (title: string) => Promise<{ taken: boolean, title: string }|null>,
 *   onSubmit: (values: { title: string, password: string }) => Promise<any>,
 * }} options
 * @returns {Promise<any|null>} the onSubmit result, or null when cancelled
 */
export function openAddRoomDialog(options) {
  return new Promise((resolve) => {
    let settled = false
    let preview = null
    let previewSeq = 0
    let checkTimer = null
    /* The room-name check runs separately from the password check, debounced the
       same way: typing a name into a create dialog asks the server whether another
       room already has it and shows 正在检查房间名称… / the warning while typing,
       exactly like the password field's preflight. */
    let titleTimer = null
    let titleSeq = 0
    let titleCheck = { checked: '', taken: false }
    /* True while the name field holds a canonical existing name the dialog put
       there; only such a value may be cleared again automatically. */
    let nameAutoFilled = false
    /* What the user themselves typed as a name, kept while the field is locked
       to a canonical room name: the shim uses it to explain that an existing
       room's name won. */
    let typedName = ''

    const card = document.createElement('form')
    card.className = 'web-gate-card web-room-dialog'
    /* Keep the browser's credential manager away from the room fields: this is
       an internal form for a room name + room password, not the account login,
       and auto-filled account credentials here are always wrong. The password
       field uses new-password (the one hint Chrome/Edge honour) and the form and
       name field keep autofill off. */
    card.autocomplete = 'off'

    card.append(el('h1', '', '新建或加入房间'))
    card.append(
      el(
        'p',
        'web-gate-note',
        '同一个房间密码就是同一个房间。输入新密码会新建一个房间，房间名称只在新建时使用且不能与已有房间重名；已有房间沿用创建者起的名字，进入前会先显示出来。',
      ),
    )

    const nameLabel = el('label')
    const nameLabelText = el('span', '', '房间名称')
    const nameInput = document.createElement('input')
    nameInput.type = 'text'
    nameInput.name = 'room-title'
    nameInput.maxLength = 40
    nameInput.autocomplete = 'off'
    nameInput.autocapitalize = 'off'
    nameInput.spellcheck = false
    nameInput.placeholder = '例如：学习小组'
    nameLabel.append(nameLabelText, nameInput)
    card.append(nameLabel)

    const passwordLabel = el('label', '', '房间密码')
    const passwordInput = document.createElement('input')
    passwordInput.type = 'password'
    passwordInput.name = 'room-password'
    passwordInput.autocomplete = 'new-password'
    passwordInput.spellcheck = false
    passwordInput.placeholder = '房间密码'
    passwordLabel.append(passwordInput)
    card.append(passwordLabel)

    /* The line that explains what the typed password resolves to. */
    const previewLine = el('p', 'web-gate-preview')
    card.append(previewLine)

    const hint = el('p', 'web-gate-hint')
    card.append(hint)

    const { row, cancel, confirm } = dialogActions('取消', '进入房间', false)
    card.append(row)

    const finish = (value) => {
      if (settled) return
      settled = true
      if (checkTimer) clearTimeout(checkTimer)
      if (titleTimer) clearTimeout(titleTimer)
      modal.close()
      resolve(value)
    }
    const modal = openModal(card, () => finish(null))

    function setButtonLabel(text) {
      confirm.textContent = text
    }

    function setPreviewLine(text) {
      previewLine.textContent = text || ''
    }

    function lockName(title) {
      nameInput.value = title
      nameInput.disabled = true
      nameAutoFilled = true
      nameLabelText.textContent = '房间名称（已有房间，沿用原名）'
    }

    function unlockName() {
      if (nameInput.disabled) {
        nameInput.disabled = false
        /* The canonical name never was the user's; give back what they typed so
           switching the password to a fresh one does not silently drop it. */
        nameInput.value = nameAutoFilled ? typedName : nameInput.value
      }
      nameAutoFilled = false
      nameLabelText.textContent = '房间名称'
    }

    /** Reflect one completed preview answer in the fields and the button. */
    function applyPreview(result) {
      if (result && result.exists === true) {
        const title = typeof result.title === 'string' ? result.title.trim() : ''
        setButtonLabel('加入房间')
        if (title !== '') {
          lockName(title)
          setPreviewLine(
            '该密码已有房间「' + title + '」' + (result.member === true ? '，你已在房间列表中' : '，进入后沿用这个名称'),
          )
        } else {
          unlockName()
          setPreviewLine('该密码已有房间（未命名），进入后沿用现有名称')
        }
        return
      }
      if (result && result.exists === false) {
        unlockName()
        setButtonLabel('创建房间')
        /* A new room's name must be unique; when the password preflight also
           checked the typed name and found it taken, say so right there. */
        const name = nameInput.value.trim()
        const checkedHere = result.titleChecked === name && name !== ''
        titleCheck = { checked: checkedHere ? name : '', taken: checkedHere && result.titleTaken === true }
        if (titleCheck.taken) {
          /* A taken name means the room already exists: joining needs that
             room's password, so the button becomes 加入房间 and the line says
             what will happen once the right password is entered. */
          setPreviewLine('将加入房间「' + name + '」')
          setButtonLabel('加入房间')
        } else {
          updateNewRoomLine()
          /* The answer is about the name at request time; if it has been edited
             since, ask again for what is on screen now. */
          if (!checkedHere && name !== '') scheduleTitleCheck(false)
        }
        return
      }
      /* Unknown (preflight failed): let the server decide; no lock left behind,
         but the name field can still be checked on its own. */
      unlockName()
      setButtonLabel('进入房间')
      setPreviewLine('')
      if (nameInput.value.trim() !== '') scheduleTitleCheck(false)
    }

    function updateNewRoomLine() {
      const name = nameInput.value.trim()
      setPreviewLine(name ? '将新建房间「' + name + '」' : '将新建一个房间，请填写房间名称。')
    }

    /**
     * Check one typed room name for uniqueness, exactly like the password check.
     *
     * It does not need the password: the name is checked as soon as it is typed
     * (debounced) and again immediately on blur, so the dialog says 正在检查房间名称…
     * and then 可用 / 将加入房间 even before any password exists. Once the password
     * resolver confirms the room would be created, a free name is shown as
     * 将新建房间「…」. A sequence counter keeps a late answer for an older name
     * from overwriting the current one, and a locked (existing-room) name is
     * never checked because joining ignores the typed name.
     */
    function scheduleTitleCheck(immediate) {
      if (settled || nameInput.disabled) return
      if (titleTimer) {
        clearTimeout(titleTimer)
        titleTimer = null
      }
      const name = nameInput.value.trim()
      if (name === '') {
        titleCheck = { checked: '', taken: false }
        return
      }
      const useCheckName = typeof options.onCheckName === 'function'
      const password = passwordInput.value
      if (!useCheckName && (!password || typeof options.onPreview !== 'function')) return
      const seq = ++titleSeq
      const run = () => {
        titleTimer = null
        if (settled || seq !== titleSeq || nameInput.disabled) return
        setPreviewLine('正在检查房间名称…')
        const request = useCheckName
          ? Promise.resolve().then(() => options.onCheckName(name))
          : Promise.resolve().then(() => options.onPreview(password, name))
        request.then(
          (result) => {
            if (settled || seq !== titleSeq || nameInput.disabled || !result) return
            const taken = useCheckName ? result.taken === true : result.titleTaken === true
            const checkedName = useCheckName ? (result.title || name) : result.titleChecked
            if (checkedName !== name) return
            titleCheck = { checked: name, taken }
            if (taken) {
              setPreviewLine('将加入房间「' + name + '」')
              if (preview && preview.exists === false) setButtonLabel('加入房间')
            } else if (preview && preview.exists === false) {
              updateNewRoomLine()
            } else {
              setPreviewLine('房间名称「' + name + '」可用')
            }
          },
          () => {
            if (settled || seq !== titleSeq || nameInput.disabled) return
            titleCheck = { checked: '', taken: false }
            if (preview && preview.exists === false) updateNewRoomLine()
            else if (preview === null) setPreviewLine('')
          },
        )
      }
      if (immediate) run()
      else titleTimer = setTimeout(run, 350)
    }

    async function runPreview(password, title) {
      if (typeof options.onPreview !== 'function') return
      const seq = ++previewSeq
      let result = null
      try {
        result = await options.onPreview(password, title)
      } catch {
        result = null
      }
      /* Another keystroke (or closing) happened while this was in flight. */
      if (settled || seq !== previewSeq) return
      preview = result
      applyPreview(result)
    }

    function schedulePreview(immediate) {
      if (settled || typeof options.onPreview !== 'function') return
      const password = passwordInput.value
      if (checkTimer) {
        clearTimeout(checkTimer)
        checkTimer = null
      }
      /* A password edit invalidates any pending name answer too. */
      if (titleTimer) {
        clearTimeout(titleTimer)
        titleTimer = null
      }
      titleSeq += 1
      titleCheck = { checked: '', taken: false }
      /* Any change invalidates the previous conclusion at once: a locked name
         must not survive a password edit. */
      preview = null
      previewSeq += 1
      if (!password) {
        unlockName()
        setButtonLabel('进入房间')
        setPreviewLine('')
        return
      }
      setPreviewLine('正在检查房间密码…')
      const title = nameInput.value.trim()
      const run = () => {
        checkTimer = null
        void runPreview(password, title)
      }
      if (immediate) run()
      else checkTimer = setTimeout(run, 350)
    }

    passwordInput.addEventListener('input', () => {
      hint.textContent = ''
      schedulePreview(false)
    })
    passwordInput.addEventListener('blur', () => {
      if (passwordInput.value && preview === null) schedulePreview(true)
    })
    nameInput.addEventListener('input', () => {
      /* When the password names an existing room the field is locked; while it
         is editable this is the user's own name for a new room. */
      if (nameInput.disabled) return
      typedName = nameInput.value
      hint.textContent = ''
      const name = nameInput.value.trim()
      if (name === '') {
        titleCheck = { checked: '', taken: false }
        if (preview && preview.exists === false) updateNewRoomLine()
        else if (passwordInput.value === '') setPreviewLine('')
        return
      }
      /* Check the name even before a password is typed, like the password field
         checks itself. */
      scheduleTitleCheck(false)
    })
    nameInput.addEventListener('blur', () => {
      if (nameInput.disabled) return
      if (nameInput.value.trim() !== '') scheduleTitleCheck(true)
    })

    cancel.addEventListener('click', () => finish(null))

    card.addEventListener('submit', async (event) => {
      event.preventDefault()
      const password = passwordInput.value
      const name = nameInput.value.trim()
      if (!password) {
        hint.textContent = '先填房间密码。'
        passwordInput.focus()
        return
      }
      /* Only a confirmed-new room can be blocked client-side; with no answer the
         server stays the authority (it refuses a nameless new room itself). */
      if (preview && preview.exists === false && name === '') {
        hint.textContent = '新房间需要一个名称。'
        nameInput.focus()
        return
      }
      /* A check that already landed for this exact name is enough. A taken name
         is not a dead end: it means this room already exists, so the user has to
         enter that room's password. */
      if (preview && preview.exists === false && name !== '' && titleCheck.taken && titleCheck.checked === name) {
        setPreviewLine('将加入房间「' + name + '」')
        hint.textContent = '将加入房间「' + name + '」，请输入该房间的密码。'
        passwordInput.focus()
        return
      }
      /* Otherwise re-check the current name before submitting: the password
         preview may have run before the name was typed, and finding the clash
         here is faster and clearer than the server's rejection. */
      if (preview && preview.exists === false && name !== '' && typeof options.onPreview === 'function') {
        let check = null
        try {
          check = await options.onPreview(password, name)
        } catch {
          check = null
        }
        if (check && check.exists === false && check.titleTaken === true && check.titleChecked === name) {
          /* The name belongs to an existing room: joining needs that room's
             password, which is what the line and hint explain. */
          setPreviewLine('将加入房间「' + name + '」')
          setButtonLabel('加入房间')
          hint.textContent = '将加入房间「' + name + '」，请输入该房间的密码。'
          passwordInput.focus()
          return
        }
      }
      confirm.disabled = true
      cancel.disabled = true
      hint.textContent = preview && preview.exists ? '正在加入…' : '正在进入…'
      try {
        /* typedTitle lets the shim tell "joined an existing room whose name is
           different from what I typed" from "joined the room I named". */
        const result = await options.onSubmit({ title: name, password, typedTitle: typedName })
        finish(result)
      } catch (err) {
        const message = err && err.message ? err.message : '进入失败，请重试'
        hint.textContent = message
        confirm.disabled = false
        cancel.disabled = false
        /* An existing room name means the password has to be that room's own;
           the name field itself is fine. */
        if (message.includes('已存在') || message.includes('密码加入')) {
          if (name !== '') setPreviewLine('将加入房间「' + name + '」')
          passwordInput.select()
        } else if (message.includes('房间名称') || message.includes('已被使用')) {
          setPreviewLine('')
          nameInput.focus()
        } else {
          passwordInput.select()
        }
      }
    })

    passwordInput.focus()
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
 * Looked-up member data is passed in rather than fetched here: this module owns
 * no network. The callback answers the payload from GET /api/room/members plus
 * the caller's own name (selfName) so the row for yourself has no remove button.
 *
 * @param {{
 *   title: string,
 *   onLoadMembers: () => Promise<object>,
 *   onRename: (title: string) => Promise<object>,
 *   onAddMember: (name: string) => Promise<object>,
 *   onRemoveMember: (name: string) => Promise<void>,
 *   onClear: () => Promise<number>,
 *   onDissolve: () => Promise<void>,
 * }} options
 */
export function openRoomManageDialog(options) {
  const card = el('div', 'web-gate-card web-manage-card')
  card.append(el('h1', '', '群管理'))
  card.append(
    el(
      'p',
      'web-gate-note',
      '你是这个房间的群主（或总管理员），可以改群名、新增和移除成员、清空聊天记录或解散群聊。',
    ),
  )

  /* Rename. */
  const renameSection = el('div', 'web-manage-section')
  renameSection.append(el('div', 'web-manage-label', '群名称'))
  const renameRow = el('div', 'web-manage-row')
  const titleInput = document.createElement('input')
  titleInput.type = 'text'
  titleInput.maxLength = 40
  titleInput.autocomplete = 'off'
  titleInput.value = typeof options.title === 'string' ? options.title : ''
  titleInput.placeholder = '群名称'
  const saveButton = el('button', 'btn', '保存')
  saveButton.type = 'button'
  renameRow.append(titleInput, saveButton)
  renameSection.append(renameRow)
  card.append(renameSection)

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

  /* Members. */
  const membersSection = el('div', 'web-manage-section')
  const membersLabel = el('div', 'web-manage-label', '成员')
  const memberCount = el('span', '', '')
  membersLabel.append(memberCount)
  const membersBox = el('div', 'web-manage-members')
  membersSection.append(membersLabel, membersBox)
  card.append(membersSection)

  /* Room-level actions. */
  const actionsSection = el('div', 'web-manage-section')
  actionsSection.append(el('div', 'web-manage-label', '群操作'))
  const actionsRow = el('div', 'web-manage-actions')
  const clearButton = el('button', 'btn', '清空聊天记录')
  clearButton.type = 'button'
  const dissolveButton = el('button', 'btn btn-danger', '解散群聊')
  dissolveButton.type = 'button'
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
    for (const button of [saveButton, addButton, clearButton, dissolveButton]) button.disabled = true
    try {
      await action()
    } catch (err) {
      setHint(err && err.message ? err.message : '操作失败，请重试', true)
    } finally {
      busy = false
      for (const button of [saveButton, addButton, clearButton, dissolveButton]) button.disabled = false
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

  saveButton.addEventListener('click', () =>
    void run('正在保存…', async () => {
      const title = titleInput.value.trim()
      if (!title) {
        setHint('群名称不能为空。', true)
        return
      }
      if (title === (options.title || '')) {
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
    modal.close()
  }
  closeButton.addEventListener('click', () => close())

  titleInput.focus()
  refreshMembers().catch((err) => setHint(err && err.message ? err.message : '成员加载失败', true))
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

