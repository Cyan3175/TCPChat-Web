/**
 * Forward dialog: preview one stored message, pick one or more rooms, and ask
 * the host bridge to copy the message there.
 *
 * The host owns the source message, target-room authorization and attachment
 * copying; this module only builds the picker and reports progress/result to
 * the user. A forward is therefore a new message in each target room, authored
 * by the forwarding account, with the original sender and room carried in its
 * source card.
 */

import { h } from './dom.js'
import { showToast } from './overlays.js'
import { toPlainText } from './markdown.js'

function excerpt(text, max = 260) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim()
  if (compact.length <= max) return compact
  return compact.slice(0, max).trimEnd() + '…'
}

function previewText(message) {
  const plain = excerpt(toPlainText(message.text ?? ''))
  const attachName = message.attach && typeof message.attach.name === 'string' ? message.attach.name : ''
  if (plain) return plain
  if (attachName) return `[附件] ${attachName}`
  if (message.quote) return excerpt(message.quote)
  return '(空消息)'
}

/**
 * Open the forward picker for one message.
 *
 * @param {object} message renderer message (only display fields are read here)
 * @param {{getTargets: Function, forward: Function}} handlers
 * @returns {Promise<boolean>} true after at least one room accepted the forward
 */
export async function openForwardDialog(message, handlers = {}) {
  const { getTargets, forward } = handlers
  if (!message || typeof message.remoteName !== 'string' || message.remoteName === '') {
    showToast('这条消息不能转发', true)
    return false
  }
  if (typeof getTargets !== 'function' || typeof forward !== 'function') {
    showToast('当前版本不支持转发', true)
    return false
  }

  let info = null
  try {
    info = await getTargets()
  } catch (error) {
    showToast('读取房间列表失败：' + (error?.message || error), true)
    return false
  }
  if (!info || info.ok === false) {
    showToast(info?.error || '读取房间列表失败', true)
    return false
  }

  const rooms = (Array.isArray(info.rooms) ? info.rooms : []).filter(
    (room) => room && typeof room.room === 'string' && room.room !== '',
  )
  const sourceRoom = typeof info.sourceRoom === 'string' ? info.sourceRoom.trim() : ''
  const previewWho =
    message.from && sourceRoom && message.from === sourceRoom
      ? sourceRoom
      : [message.from || '(匿名)', sourceRoom].filter(Boolean).join(' · ')
  const attachName = message.attach && typeof message.attach.name === 'string' ? message.attach.name : ''

  return new Promise((resolve) => {
    const previousFocus = document.activeElement
    const selected = new Set()
    let busy = false
    let closed = false
    let confirmButton = null
    let cancelButton = null
    let closeButton = null
    let toggleAllButton = null
    let hint = null
    const checkboxes = []
    const rows = []

    const preview = h('div', { class: 'forward-preview', id: 'forward-preview' }, [
      h('div', { class: 'forward-preview-who', text: previewWho }),
      h('div', { class: 'forward-preview-text', text: previewText(message) }),
    ])

    const roomList = h('div', {
      class: 'forward-rooms',
      id: 'forward-rooms',
      role: 'group',
      'aria-label': '选择要转发到的房间',
    })

    const updateButtons = () => {
      if (!confirmButton) return
      confirmButton.disabled = busy || selected.size === 0
      confirmButton.textContent = busy
        ? confirmButton.textContent
        : selected.size > 0
          ? `转发（${selected.size}）`
          : '转发'
      if (toggleAllButton) {
        toggleAllButton.disabled = busy || rooms.length === 0
        toggleAllButton.textContent =
          rooms.length > 0 && selected.size === rooms.length ? '取消全选' : '全选'
      }
      if (cancelButton) cancelButton.disabled = busy
      if (closeButton) closeButton.disabled = busy
      for (const checkbox of checkboxes) checkbox.disabled = busy
      if (toggleAllButton) toggleAllButton.disabled = busy || rooms.length === 0
    }

    const setBusy = (value) => {
      busy = value
      updateButtons()
    }

    if (rooms.length === 0) {
      roomList.append(h('div', { class: 'forward-empty', id: 'forward-empty', text: '还没有可以转发的房间。' }))
    } else {
      rooms.forEach((room, index) => {
        const checkbox = h('input', {
          class: 'forward-room-check',
          type: 'checkbox',
          id: 'forward-room-' + index,
          value: room.room,
        })
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.add(room.room)
          else selected.delete(room.room)
          row.classList.toggle('is-selected', checkbox.checked)
          updateButtons()
        })
        const title = typeof room.title === 'string' && room.title.trim() ? room.title.trim() : '未命名房间'
        const row = h('label', { class: 'forward-room', dataset: { room: room.room } }, [
          checkbox,
          h('span', { class: 'forward-room-title', text: title, title }),
          room.current === true
            ? h('span', { class: 'forward-room-current', text: '当前' })
            : null,
        ])
        checkboxes.push(checkbox)
        rows.push({ row, checkbox, room })
        roomList.append(row)
      })
    }

    toggleAllButton = h('button', {
      class: 'forward-toggle-all',
      id: 'forward-toggle-all',
      type: 'button',
      text: '全选',
    })
    toggleAllButton.addEventListener('click', () => {
      if (busy || rooms.length === 0) return
      const selectAll = selected.size !== rooms.length
      selected.clear()
      for (const item of rows) {
        item.checkbox.checked = selectAll
        item.row.classList.toggle('is-selected', selectAll)
        if (selectAll) selected.add(item.room.room)
      }
      updateButtons()
    })

    hint = h('div', {
      class: 'caption forward-hint',
      id: 'forward-hint',
      text:
        '将作为一条新消息转发，原发送者和来源房间会保留。' +
        (attachName ? '原消息的附件会复制到目标房间并重新上传。' : ''),
    })

    cancelButton = h('button', {
      class: 'btn',
      id: 'forward-cancel',
      type: 'button',
      text: '取消',
    })
    confirmButton = h('button', {
      class: 'btn btn-primary',
      id: 'forward-confirm',
      type: 'button',
      text: '转发',
      disabled: true,
    })
    closeButton = h('button', {
      class: 'btn btn-ghost btn-icon',
      id: 'forward-close',
      type: 'button',
      title: '取消',
      'aria-label': '取消并关闭转发窗口',
      text: '✕',
    })

    const dialog = h(
      'div',
      {
        class: 'modal forward-dialog',
        id: 'forward-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'forward-title',
        style: { width: 'min(480px, calc(100vw - 32px))' },
      },
      [
        h('div', { class: 'modal-header' }, [
          h('span', { id: 'forward-title', text: '转发消息' }),
          h('span', { style: { flex: '1' } }),
          closeButton,
        ]),
        h('div', { class: 'modal-body' }, [
          preview,
          h('div', { class: 'forward-section-head' }, [
            h('div', { class: 'field-label', text: '转发到' }),
            toggleAllButton,
          ]),
          roomList,
          hint,
        ]),
        h('div', { class: 'modal-footer' }, [cancelButton, confirmButton]),
      ],
    )
    const mask = h('div', { class: 'modal-mask' }, [dialog])

    const close = (value) => {
      if (closed) return
      closed = true
      mask.remove()
      window.removeEventListener('keydown', onKey, true)
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true })
      }
      resolve(Boolean(value))
    }

    const onKey = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (!busy) close(false)
    }

    const confirm = async () => {
      if (busy || closed || selected.size === 0) return
      const targetIds = rooms.filter((room) => selected.has(room.room)).map((room) => room.room)
      if (targetIds.length === 0) return
      setBusy(true)
      confirmButton.textContent = '正在转发…'
      let result = null
      try {
        result = await forward(message.remoteName, targetIds, (progress) => {
          if (closed || !progress) return
          const index = Math.max(1, Number(progress.index) || 1)
          const total = Math.max(1, Number(progress.total) || targetIds.length)
          confirmButton.textContent =
            progress.phase === 'uploading'
              ? `正在复制附件（${index}/${total}）…`
              : `正在转发（${index}/${total}）…`
        })
      } catch (error) {
        result = { ok: false, error: error?.message || String(error) }
      }
      if (closed) return
      if (result?.ok) {
        const sent = Number(result.sent) || 0
        const failed = Array.isArray(result.failed) ? result.failed : []
        const messageText = failed.length
          ? `已转发到 ${sent} 个房间，${failed.length} 个失败：${failed[0]?.title || ''}${failed[0]?.error ? '（' + failed[0].error + '）' : ''}`
          : `已转发到 ${sent} 个房间`
        close(true)
        showToast(messageText, failed.length > 0, failed.length > 0 ? 6500 : 4200)
      } else {
        setBusy(false)
        showToast(result?.error || '转发失败', true)
      }
    }

    cancelButton.addEventListener('click', () => {
      if (!busy) close(false)
    })
    closeButton.addEventListener('click', () => {
      if (!busy) close(false)
    })
    confirmButton.addEventListener('click', () => void confirm())
    mask.addEventListener('pointerdown', (event) => {
      if (event.target === mask && !busy) close(false)
    })

    updateButtons()
    document.body.append(mask)
    window.addEventListener('keydown', onKey, true)
    requestAnimationFrame(() => {
      if (closed) return
      ;(checkboxes[0] || cancelButton)?.focus({ preventScroll: true })
    })
  })
}
