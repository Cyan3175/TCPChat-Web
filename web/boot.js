/**
 * Web entry point.
 *
 * The renderer sits at renderer/ in this project and is imported unchanged: it is
 * imported after the bridge is installed, so its first call —
 * window.tcpchat.chat.state() — lands on the WebSocket-backed shim rather than on
 * Electron's IPC.
 *
 * The import is dynamic on purpose. A static import would be hoisted above
 * installShim() and the renderer's module body would run with no window.tcpchat
 * at all.
 */

import { installShim } from './shim.js'
import { installCall } from './call.js'
import { installEmojiPicker } from './emoji.js'
import { installMobileShell } from './mobile.js'
import { installAvatars } from './avatars.js'

installShim()
/* Avatars: the profile picture and the co-member avatar cache. Installed right
   after the bridge so the first `account-ready`/room frames are not missed; it
   only decorates existing elements and injects the avatar row into the settings
   dialog. */
installAvatars()
/* The emoji panel edits the composer input directly and is web-only, so it only
   needs the shim's DOM (the renderer wires the rest of the composer). */
installEmojiPicker()
/* The phone drawer is only a view over the sidebar the shim fills; install it
   before the renderer boots so the off-canvas state is right on the first paint. */
installMobileShell()
/* The online list and the room voice call are web-only: they ride the same
   socket the shim just installed. Wire them before the renderer boots so the
   first presence/call frames are never missed. */
installCall()

import('../renderer/js/main.js').catch((err) => {
  console.error('[tcpchat] renderer failed to start', err)
  const list = document.getElementById('msg-list')
  if (list) {
    list.innerHTML = ''
    const box = document.createElement('div')
    box.className = 'empty-state'
    box.textContent = '界面启动失败：' + (err && err.message ? err.message : err)
    list.append(box)
  }
})
