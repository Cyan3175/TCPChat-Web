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
  '.bg-recent-item',
  '.web-room-joinmode-option',
  '.web-manage-joinmode-option',
  '.load-older',
  '.toast-cancel',
  '.attach-menu-btn',
  '.md .code-block .banner .copy',
  '.md .box > .box-title',
  '.switch',
  '.titlebar-menu',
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

/* A quick pass over a control starts the 360ms disc but releases :hover before
   the disc has any visible area. Keep the disc on for one expansion even after
   the pointer has moved on, then let the normal reverse transition run. */
const SWEEP_HOLD_MS = 380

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
}

function startSweep(control) {
  const previous = sweeps.get(control)
  if (previous) clearTimeout(previous)
  control.classList.add('is-sweeping')
  const timer = setTimeout(() => {
    control.classList.remove('is-sweeping')
    sweeps.delete(control)
  }, SWEEP_HOLD_MS)
  sweeps.set(control, timer)
}

function releaseAll() {
  for (const control of pressed) control.classList.remove('is-pressing')
  pressed.clear()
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
    window.addEventListener(type, releaseAll, true)
  }
  window.addEventListener('blur', releaseAll)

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
