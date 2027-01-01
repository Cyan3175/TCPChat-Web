/**
 * The phone layout's shell: the off-canvas room list and its focus handling.
 *
 * On a wide window the room list is a collapsible column: the title bar's ☰
 * button folds it away (remembered across reloads) and brings it back, and the
 * chat pane expands into the freed space. Below 720px there is no room for two
 * panes, so the same sidebar becomes a drawer: its entries, account foot and
 * sign-out stay in one place, and the same ☰ button opens or closes it.
 *
 * The drawer is not a separate copy of the room list. The shim and rooms.js
 * still render into #room-sidebar exactly as before; this module only decides
 * whether that element is on screen, and keeps the rest of the page out of the
 * tab order while it is. That means selecting a room, adding one, opening 小T
 * or switching rooms from another tab all close the drawer without teaching
 * those modules about mobile at all.
 */

const MOBILE_QUERY = '(max-width: 720px)'
const COLLAPSED_KEY = 'tcpchat.web.sidebarCollapsed'
const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

let installed = false
let open = false
let collapsed = false
let media = null
let trigger = null
let sidebar = null
let backdrop = null
let closeButton = null
let composerInput = null
let basePlaceholder = ''

function isMobile() {
  return Boolean(media && media.matches)
}

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function persistCollapsed() {
  try {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0')
  } catch {
    /* Storage unavailable: the toggle still works for this page load. */
  }
}

/**
 * Apply the sidebar's visual and accessibility state for the current layout.
 *
 * Desktop and the phone drawer are two different views of the same element:
 * desktop uses the remembered `collapsed` flag, while the phone drawer uses
 * `open` and ignores that preference. The titlebar button's aria-expanded and
 * label describe whichever view is active.
 */
function applySidebarState() {
  if (!sidebar) return
  const mobile = isMobile()
  const desktopCollapsed = !mobile && collapsed
  document.body.classList.toggle('rooms-open', mobile && open)
  document.body.classList.toggle('rooms-collapsed', desktopCollapsed)

  if (mobile) {
    sidebar.inert = !open
    sidebar.setAttribute('aria-hidden', open ? 'false' : 'true')
  } else {
    sidebar.inert = collapsed
    if (collapsed) sidebar.setAttribute('aria-hidden', 'true')
    else sidebar.removeAttribute('aria-hidden')
  }

  if (trigger) {
    const expanded = mobile ? open : !collapsed
    trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    const label = mobile
      ? open
        ? '关闭房间列表'
        : '打开房间列表'
      : collapsed
        ? '展开房间列表'
        : '收起房间列表'
    trigger.title = label
    trigger.setAttribute('aria-label', label)
  }
}

/** Fold or unfold the desktop sidebar. */
function setCollapsed(next) {
  const value = Boolean(next)
  if (value === collapsed) {
    applySidebarState()
    return
  }
  if (
    value &&
    sidebar &&
    sidebar.contains(document.activeElement) &&
    document.activeElement instanceof HTMLElement
  ) {
    if (trigger) trigger.focus({ preventScroll: true })
    else document.activeElement.blur()
  }
  collapsed = value
  persistCollapsed()
  applySidebarState()
}

function focusableInSidebar() {
  if (!sidebar) return []
  return Array.from(sidebar.querySelectorAll(FOCUSABLE)).filter(
    (node) => node.getClientRects().length > 0,
  )
}

/** Set the drawer's visual and accessibility state together. */
function setOpen(next, options = {}) {
  if (!sidebar) return
  const shouldOpen = Boolean(next) && isMobile()
  if (shouldOpen === open) {
    applySidebarState()
    return
  }
  open = shouldOpen

  /* Move focus out before the drawer becomes aria-hidden/inert; a focused
     descendant would otherwise keep the browser from applying the attribute. */
  if (!open && isMobile()) {
    if (options.restoreFocus && trigger) {
      trigger.focus({ preventScroll: true })
    } else if (sidebar.contains(document.activeElement) && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
  }

  applySidebarState()

  if (open) {
    const target = closeButton || sidebar.querySelector('.room-item') || sidebar
    target.focus({ preventScroll: true })
  }
}

/** A resize past the breakpoint turns the drawer back into a fixed column. */
function onBreakpointChange() {
  setOpen(false, { restoreFocus: false })
  syncComposerPlaceholder()
  syncComposerEnterKey()
}

/**
 * The desktop placeholder explains Ctrl+V, right-click paste and @mentions in
 * one long line. A phone shows it in a one-line textarea that cannot fit it, so
 * the room prompt keeps only "输入消息，Enter 换行"; every other state's text
 * (no room, 小T loading) is already short enough and is left alone.
 *
 * The shim rewrites this attribute when a room opens or 小T takes over, so the
 * swap is kept as a small observer rather than a one-time assignment.
 */
function shortPlaceholder(value) {
  return value.startsWith('输入消息') ? '输入消息，Enter 换行' : value
}

function compactPlaceholder(value) {
  return isMobile() ? shortPlaceholder(value) : value
}

function syncComposerPlaceholder() {
  if (!composerInput) return
  const current = composerInput.getAttribute('placeholder') || ''
  /* Compare against the short form even on a wide window, so switching from a
     phone back to desktop restores the full prompt instead of mistaking the
     compact one for a new shim value. */
  if (current !== shortPlaceholder(basePlaceholder)) basePlaceholder = current
  const next = compactPlaceholder(basePlaceholder)
  if (current !== next) composerInput.setAttribute('placeholder', next)
}

/**
 * Tell the composer and the virtual keyboard how Enter behaves here.
 *
 * A phone keyboard's Enter/换行 key must insert a real newline, not send: the
 * 发送 button is the explicit way to send. `renderer/js/composer.js` reads
 * `window.tcpchat.input.enterSends` on every Enter keydown, so this only has to
 * flip the flag at the breakpoint. `enterkeyhint` asks the keyboard to label
 * that key 换行/return instead of the browser's default (often "send").
 */
function syncComposerEnterKey() {
  if (!composerInput) return
  const tcp = window.tcpchat
  if (!tcp) return
  if (!tcp.input) tcp.input = {}
  tcp.input.enterSends = !isMobile()
  if (isMobile()) composerInput.setAttribute('enterkeyhint', 'enter')
  else composerInput.removeAttribute('enterkeyhint')
}

/** Wire the mobile shell. Safe to call more than once. */
export function installMobileShell() {
  if (installed) return
  installed = true

  trigger = document.getElementById('btn-rooms')
  sidebar = document.getElementById('room-sidebar')
  backdrop = document.getElementById('room-sidebar-backdrop')
  closeButton = document.getElementById('room-sidebar-close')
  composerInput = document.getElementById('composer-input')
  basePlaceholder = composerInput?.getAttribute('placeholder') || ''

  if (!trigger || !sidebar) return
  media = window.matchMedia(MOBILE_QUERY)
  collapsed = readCollapsed()

  trigger.addEventListener('click', () => {
    if (!isMobile()) {
      setCollapsed(!collapsed)
      return
    }
    setOpen(!open, { restoreFocus: false })
  })
  closeButton?.addEventListener('click', () => setOpen(false, { restoreFocus: true }))
  backdrop?.addEventListener('click', () => setOpen(false, { restoreFocus: true }))

  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', onBreakpointChange)
  } else if (typeof media.addListener === 'function') {
    media.addListener(onBreakpointChange)
  }

  if (composerInput && typeof window.MutationObserver === 'function') {
    new MutationObserver(syncComposerPlaceholder).observe(composerInput, {
      attributes: true,
      attributeFilter: ['placeholder'],
    })
  }
  syncComposerPlaceholder()
  syncComposerEnterKey()

  /*
   * Choosing anything in the drawer is the end of that visit to it. The delete
   * cross is excluded: it acts on a row, and yanking the list away before the
   * confirmation would make removing several rooms need several reopen taps.
   */
  document.addEventListener('click', (event) => {
    if (!open) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('.room-item-del')) return
    if (!target.closest('.room-item, .friend-item, #room-add, #dm-start, #web-no-room-add')) return
    setOpen(false, { restoreFocus: false })
  })

  document.addEventListener('keydown', (event) => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false, { restoreFocus: true })
      return
    }
    if (event.key !== 'Tab') return
    const items = focusableInSidebar()
    if (items.length === 0) return
    const first = items[0]
    const last = items[items.length - 1]
    const active = document.activeElement
    if (event.shiftKey && (active === first || !sidebar.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  })

  /* The video stage asks for the whole page in full-screen mode. The drawer
     sits above the call in the stacking order, so it has to get out of the
     way rather than paint a room list over the picture. */
  window.addEventListener('tcpchat-video-stage', (event) => {
    if (event.detail && event.detail.mode !== 'inline') {
      setOpen(false, { restoreFocus: false })
    }
  })

  /* Selecting a room in another tab changes the open room without a click on
     this page; the drawer should not stay over the conversation it changed. */
  try {
    window.tcpchat?.on?.('room-changed', () => setOpen(false, { restoreFocus: false }))
  } catch {
    /* the shim is not ready; the click path still closes the drawer */
  }

  /* Start as a closed drawer on a phone, and restore the remembered desktop
     collapse preference on a wide window. This also sets `inert`, so a hidden
     list is not a tab stop before the user opens it. */
  setOpen(false, { restoreFocus: false })
}
