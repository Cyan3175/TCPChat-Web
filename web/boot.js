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
 *
 * Install order matters:
 *   1. the shim, so every later module can reach window.tcpchat;
 *   2. the WeChat shell, which owns the page graph, the avatar cache and the
 *      contacts page (it subscribes to the shim's events before the renderer
 *      boots);
 *   3. the emoji panel and the call UI, which wire their own controls in the
 *      shell's markup;
 *   4. the desktop renderer, whose message list and composer now render inside
 *      the WeChat conversation pane.
 */

import { installShim } from './shim.js'
import { installShell } from './shell.js'
import { installCall } from './call.js'
import { installEmojiPicker } from './emoji.js'

installShim()
/* The shell is installed before the renderer so the room list, the conversation
   header and the history hint exist (and are subscribed) before the first page
   of history lands. */
installShell()
/* The emoji panel inserts into the composer input and is web-only. */
installEmojiPicker()
/* The online list and the room voice call ride the same socket the shim
   installed; wiring them before the renderer boots means the first
   presence/call frames are never missed. */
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
