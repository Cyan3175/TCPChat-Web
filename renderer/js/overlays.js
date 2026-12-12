/**
 * Floating overlays: context menu, toasts and the shared click-away handling.
 *
 * Menus are rendered as a single element appended to <body> so they never get
 * clipped by the message list's scroll container.
 */

import { h, clear } from './dom.js'

let activeMenu = null
let activeCleanup = null

/**
 * Open a context menu at the pointer.
 * @param {Array<{label?: string, action?: Function, separator?: boolean, disabled?: boolean, danger?: boolean}>} items
 * @param {MouseEvent} event
 */
export function openMenu(items, event) {
  closeMenu()

  const menu = h('div', { class: 'menu', role: 'menu' })
  for (const item of items) {
    if (!item) continue
    if (item.separator) {
      menu.append(h('div', { class: 'menu-sep' }))
      continue
    }
    const button = h('button', {
      class: `menu-item${item.danger ? ' danger' : ''}`,
      type: 'button',
      role: 'menuitem',
      text: item.label ?? '',
      disabled: item.disabled === true,
      style: item.disabled ? { opacity: '0.5', pointerEvents: 'none' } : null,
      onclick: () => {
        closeMenu()
        item.action?.()
      },
    })
    menu.append(button)
  }

  document.body.append(menu)

  /*
   * Anchor the menu at the pointer first, then measure, then finalise.
   *
   * The panel is put into the browser's top layer below (the popover API). The
   * top layer is what makes the menu reliably clickable: a plain z-index menu is
   * painted above the message input most of the time, but the composer is a
   * stacking context of its own (and, in the glass styles, carries
   * backdrop-filter), and themed layers such as the toast stack can sit above
   * z-index 300. Whenever that happens the visible menu loses the click to the
   * message box underneath it. A top-layer popover is above every stacking
   * context in the page, so that cannot happen.
   */
  const originX = Number.isFinite(event?.clientX) ? event.clientX : 8
  const originY = Number.isFinite(event?.clientY) ? event.clientY : 8
  menu.style.left = `${originX}px`
  menu.style.top = `${originY}px`

  // Keep the menu inside the window, and off the message input.
  const rect = menu.getBoundingClientRect()
  let x = Math.min(originX, window.innerWidth - rect.width - 8)
  let y = Math.min(originY, window.innerHeight - rect.height - 8)
  const composer = document.getElementById('composer')
  const composerTop = composer ? composer.getBoundingClientRect().top : window.innerHeight
  /* When the list above the input is tall enough, end the menu at its top edge:
     an overlap with the input is exactly the strip where a click could land in
     the message box. A short phone list has no room, so it keeps its position
     and relies on the top layer alone. */
  if (composerTop - rect.height - 8 >= 8) y = Math.min(y, composerTop - rect.height - 8)
  menu.style.left = `${Math.max(8, x)}px`
  menu.style.top = `${Math.max(8, y)}px`

  /* `manual` keeps every dismissal decision in this module (Escape, click-away,
     window blur). A browser without the popover API keeps the z-index fallback
     above and simply renders the menu in normal flow order. */
  if (typeof menu.showPopover === 'function') {
    menu.setAttribute('popover', 'manual')
    try {
      menu.showPopover()
    } catch {
      menu.removeAttribute('popover')
    }
  }

  activeMenu = menu

  /* A pointerdown that starts inside the menu is not a click-away, even if a
     browser retargets it (popovers can be retargeted to the element that opened
     them). Keeping it from bubbling also means no page handler can act on the
     same press. */
  const swallowPointer = (e) => e.stopPropagation()
  menu.addEventListener('pointerdown', swallowPointer)

  const onPointerDown = (e) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (path.includes(menu) || menu.contains(e.target)) return
    closeMenu()
  }
  const onKey = (e) => {
    if (e.key === 'Escape') closeMenu()
  }
  const onBlur = () => closeMenu()

  // Defer so the click that opened the menu does not immediately close it.
  setTimeout(() => {
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
  }, 0)

  activeCleanup = () => {
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('blur', onBlur)
  }

  return menu
}

export function closeMenu() {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
  if (activeMenu) {
    const menu = activeMenu
    activeMenu = null
    /* Removing an open popover also removes it from the top layer, but hiding
       it first is the documented path and keeps older Chromium happy. */
    try {
      if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) {
        menu.hidePopover()
      }
    } catch {
      /* not a popover / already closed */
    }
    menu.remove()
  }
}

export const isMenuOpen = () => activeMenu !== null

/** Transient message in the bottom-right corner. Returns the element so a
 *  caller with a long-running operation can update or dismiss it. */
export function showToast(message, bad = false, timeout = 4200) {
  const container = document.getElementById('toasts')
  if (!container) return null
  const toast = h('div', { class: `toast${bad ? ' bad' : ''}`, text: message })
  container.append(toast)
  setTimeout(() => {
    toast.style.transition = 'opacity 180ms ease'
    toast.style.opacity = '0'
    setTimeout(() => toast.remove(), 200)
  }, timeout)
  return toast
}

/** Simple confirm dialog styled with the app's own primitives. */
export function confirmDialog({ title, message, confirmLabel = '确定', danger = false }) {
  return new Promise((resolve) => {
    const mask = h('div', { class: 'modal-mask' })
    const done = (value) => {
      mask.remove()
      window.removeEventListener('keydown', onKey, true)
      resolve(value)
    }
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        done(false)
      }
    }

    const dialog = h('div', { class: 'modal', style: { width: 'min(420px, calc(100vw - 48px))' } }, [
      h('div', { class: 'modal-header', text: title }),
      h('div', { class: 'modal-body' }, [h('div', { text: message })]),
      h('div', { class: 'modal-footer' }, [
        h('button', { class: 'btn', type: 'button', text: '取消', onclick: () => done(false) }),
        h('button', {
          class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`,
          type: 'button',
          text: confirmLabel,
          onclick: () => done(true),
        }),
      ]),
    ])
    mask.append(dialog)
    mask.addEventListener('pointerdown', (event) => {
      if (event.target === mask) done(false)
    })
    window.addEventListener('keydown', onKey, true)
    document.body.append(mask)
    dialog.querySelector('.btn-primary, .btn-danger')?.focus()
  })
}

export { clear }
