/*
 * Pointer-aware control motion.
 *
 * The CSS disc starts from the middle of its control by default. On a touch
 * screen that is visibly wrong: a long press near the right edge grows a disc
 * out of the centre instead of out of the finger. This module records the
 * actual pointer position in --ctrl-origin-x/y (percentages of the control's
 * border box) and adds .is-pressing while a control is held, so CSS can play
 * the same expanding/shrinking animation from the touched point.
 *
 * It also covers controls that cannot render a generated disc (native inputs,
 * selects, sliders, images and video): those use the same origin variables for
 * a small scale animation, so every interactive control has the same pointer
 * feedback family.
 *
 * Finally, it suppresses the browser's own context menu on chat messages. The
 * app opens its own message menu from the bubble's contextmenu handler; the
 * native menu on Android/iOS long-press would otherwise appear underneath or
 * instead of it. (The touch CSS disables the iOS callout/selection menu too.)
 */

const DISC_SELECTOR = [
  'button',
  '.btn',
  '[role="button"]',
  '.room-item',
  '.friend-item',
  '.room-add',
  '.room-sidebar-close',
  '.room-item-del',
  '.room-signout',
  '.room-account-action',
  '.room-join-request',
  '.emoji-back',
  '.emoji-tab',
  '.emoji-item',
  '.menu-item',
  '.mention-item',
  '.searchbar .nav',
  '.voice .play',
  '.file-card',
  '.web-room-joinmode-option',
  '.web-manage-joinmode-option',
  '.load-older',
  '.toast-cancel',
  '.attach-menu-btn',
  '.md .code-block .banner .copy',
  '.switch',
  '.titlebar-menu',
  /*
   * `.md .box > .box-title` is deliberately absent: the container header spans
   * the whole box, so the 150%-wide ripple would cover the whole message. Its
   * caret and pointer cursor carry the affordance instead.
   */
].join(',')

const SCALE_SELECTOR = [
  'input:not([type="radio"]):not([type="checkbox"])',
  'select',
  'textarea:not(.composer-input)',
  '.slider',
  '.attach-image',
  '.attach-video',
  '.composer-row',
  '.web-video-stage.is-minimized',
].join(',')

const MESSAGE_SELECTOR = '.msg, .msg-day, .load-older'

let installed = false
const pressed = new Set()
const sweeps = new WeakMap()
const sweeping = new Set()

/* A quick pass starts the 360ms disc and releases :hover before it has a
   visible area. Keep the disc running for the actual dwell time (plus one small
   frame guard), then reverse from whatever size was reached: a flick expands
   only a little, a longer pause expands more, and a normal hover expands fully. */
const MIN_SWEEP_MS = 40

function forbidden(control) {
  if (!control) return true
  if (control.matches(':disabled')) return true
  return control.getAttribute('aria-disabled') === 'true'
}

function findControl(target) {
  if (!(target instanceof Element)) return null
  const disc = target.closest(DISC_SELECTOR)
  if (disc) return forbidden(disc) ? null : disc
  const scale = target.closest(SCALE_SELECTOR)
  return forbidden(scale) ? null : scale
}

function setOrigin(control, event) {
  const rect = control.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const x = ((event.clientX - rect.left) / rect.width) * 100
  const y = ((event.clientY - rect.top) / rect.height) * 100
  control.style.setProperty('--ctrl-origin-x', Math.max(0, Math.min(100, x)).toFixed(2) + '%')
  control.style.setProperty('--ctrl-origin-y', Math.max(0, Math.min(100, y)).toFixed(2) + '%')
  /*
   * Size the disc so its final radius reaches the corner farthest from the
   * pointer. The old fixed 150% width left the opposite end of a wide control
   * uncovered when the pointer entered from an edge (or a corner), so a hover
   * fill could stop part-way across and a colour-changing label could vanish
   * against the uncovered surface. The percentage is relative to the control's
   * own width, which keeps it correct under CSS zoom; an 8px allowance covers
   * the border, rounded corners and the antialiased rim.
   */
  if (control.matches(DISC_SELECTOR)) {
    const reachX = Math.max(event.clientX - rect.left, rect.right - event.clientX, 0)
    const reachY = Math.max(event.clientY - rect.top, rect.bottom - event.clientY, 0)
    const diameter = (2 * Math.hypot(reachX, reachY) / rect.width) * 100
    control.style.setProperty('--ctrl-disc-size', (diameter + (8 / rect.width) * 100).toFixed(2) + '%')
  }
}

function startSweep(control) {
  const state = sweeps.get(control)
  if (state) {
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    return
  }
  control.classList.add('is-sweeping')
  sweeping.add(control)
  sweeps.set(control, { started: performance.now(), timer: null })
}

function endSweep(control) {
  const state = sweeps.get(control)
  if (!state) return
  const elapsed = performance.now() - state.started
  const wait = Math.max(0, MIN_SWEEP_MS - elapsed)
  if (state.timer) clearTimeout(state.timer)
  state.timer = setTimeout(() => {
    control.classList.remove('is-sweeping')
    sweeps.delete(control)
    sweeping.delete(control)
  }, wait)
}

function releaseAll() {
  for (const control of pressed) control.classList.remove('is-pressing')
  pressed.clear()
}

function releaseTouchSweeps(event) {
  if (!event || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return
  for (const control of [...sweeping]) {
    const state = sweeps.get(control)
    if (state && state.timer) clearTimeout(state.timer)
    control.classList.remove('is-sweeping')
    sweeps.delete(control)
    sweeping.delete(control)
  }
}

/**
 * Install the global pointer listeners once. Safe to call after every boot: the
 * module keeps a single listener set for the page.
 */
export function installControlMotion() {
  if (installed) return
  installed = true

  /* pointerover rather than pointerenter: pointerenter does not bubble, and a
     control can be entered through one of its children. Related-target keeps a
     move between two children of the same control from resetting the origin. */
  document.addEventListener(
    'pointerover',
    (event) => {
      const control = findControl(event.target)
      if (!control) return
      if (event.relatedTarget instanceof Node && control.contains(event.relatedTarget)) return
      setOrigin(control, event)
      if (control.matches(DISC_SELECTOR)) startSweep(control)
    },
    { capture: true, passive: true },
  )

  document.addEventListener(
    'pointerout',
    (event) => {
      const control = findControl(event.target)
      if (!control) return
      if (event.relatedTarget instanceof Node && control.contains(event.relatedTarget)) return
      if (control.matches(DISC_SELECTOR)) endSweep(control)
    },
    { capture: true, passive: true },
  )

  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      const control = findControl(event.target)
      if (!control) return
      setOrigin(control, event)
      control.classList.add('is-pressing')
      pressed.add(control)
    },
    { capture: true, passive: true },
  )

  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, (event) => {
      releaseAll()
      releaseTouchSweeps(event)
    }, true)
  }
  window.addEventListener('blur', () => {
    releaseAll()
    for (const control of [...sweeping]) {
      const state = sweeps.get(control)
      if (state && state.timer) clearTimeout(state.timer)
      control.classList.remove('is-sweeping')
      sweeps.delete(control)
      sweeping.delete(control)
    }
  })

  /* The bubble has its own contextmenu handler (which preventDefaults and opens
     the app menu), but the message can be long-pressed on its head, avatar or
     day divider too. This capture listener closes the native menu for every
     message surface while letting the app's own handler continue. */
  document.addEventListener(
    'contextmenu',
    (event) => {
      const target = event.target
      if (target instanceof Element && target.closest(MESSAGE_SELECTOR)) {
        event.preventDefault()
      }
    },
    true,
  )
}
