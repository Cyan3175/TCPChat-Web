/**
 * 小T — PyBot, running locally in a Web Worker.
 *
 * The worker (web/bot/worker.js, vendored from the official Hugging Face PyBot
 * Space) loads Pyodide from the jsDelivr CDN, unpacks the PyBot bundle from our
 * own /bot/ directory and then answers one turn at a time:
 *
 *   in:  { type: 'turn', id, text }   { type: 'reset' }
 *   out: { type: 'progress', stage, ... }
 *        { type: 'ready', ... }      { type: 'reply', id, text, ... }
 *        { type: 'error', id?, message }
 *
 * This module wraps that protocol with what the chat UI needs: the load
 * lifecycle, a queue so a second message cannot interleave with the first
 * (PyBot's memory is a conversation, not a pure function), and plain callbacks.
 * Nothing here is sent to a server: the friend is local to this browser.
 */

const WORKER_URL = '/bot/worker.js'

export function createBotCore(handlers) {
  const onProgress = handlers.onProgress || (() => {})
  const onReady = handlers.onReady || (() => {})
  const onThinking = handlers.onThinking || (() => {})
  const onReply = handlers.onReply || (() => {})
  const onError = handlers.onError || (() => {})

  let worker = null
  let ready = false
  let pending = null
  let turnId = 0
  const queue = []

  function fail(message) {
    pending = null
    onError(message)
  }

  /** Send the next queued turn, but only when the bot is up and idle. */
  function pump() {
    if (!ready || pending || queue.length === 0) return
    const text = queue.shift()
    pending = { id: 'turn-' + (++turnId), text }
    onThinking(text)
    worker.postMessage({ type: 'turn', id: pending.id, text })
  }

  function start() {
    if (worker) return
    try {
      worker = new Worker(WORKER_URL, { type: 'module' })
    } catch (err) {
      fail('小T 启动失败：' + (err && err.message ? err.message : String(err)))
      return
    }

    worker.onmessage = (event) => {
      const data = (event && event.data) || {}
      if (data.type === 'progress') {
        onProgress(data)
        return
      }
      if (data.type === 'ready') {
        ready = true
        onReady(data)
        pump()
        return
      }
      if (data.type === 'reply') {
        /* A reply for a turn we are no longer waiting on is stale (a reset or a
           restarted worker); ignore it rather than appending out of order. */
        if (!pending || (data.id && data.id !== pending.id)) return
        pending = null
        onReply(data)
        pump()
        return
      }
      if (data.type === 'error') {
        fail(String(data.message || '小T 出错了'))
      }
    }
    worker.onerror = (event) => {
      fail('小T 运行出错：' + (event && event.message ? event.message : '未知错误'))
    }
  }

  return {
    start,
    isReady: () => ready,
    /** Queue one message; replies arrive one at a time through onReply. */
    turn(text) {
      const clean = String(text || '')
      if (clean === '') return
      queue.push(clean)
      pump()
    },
    /** Start a new conversation: PyBot drops its memory and name. */
    reset() {
      if (worker) worker.postMessage({ type: 'reset' })
    },
    dispose() {
      if (worker) worker.terminate()
      worker = null
      ready = false
      pending = null
      queue.length = 0
    },
  }
}
