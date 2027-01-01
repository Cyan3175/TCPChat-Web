/**
 * Unified attachment download module for the web client.
 *
 * Every attachment entry point — the file card's left click, 下载附件, 另存为…,
 * 加速下载（多段） and 迅雷下载 — goes through the single `download()` dispatcher
 * below. Its strategies are:
 *
 *   browser      the hidden-frame / Content-Disposition download (always works,
 *                and lets an installed browser download manager take over);
 *   accelerated  parallel byte-range fetch written through the File System
 *                Access API, for large files on Chromium;
 *   xunlei       hand the authenticated file URL to the installed Thunder
 *                protocol handler, using the link encoding extracted from the
 *                Edge extension 迅雷下载助手 (see xunlei-download.js);
 *   auto         accelerated for eligible large files, otherwise browser; if
 *                the accelerated attempt fails (not when the user cancels) it
 *                falls back to the browser path.
 *
 * Quota checks, the duplicate-click guard, the result shape and the floating
 * progress panel live here once. The shim injects the current room/attachment
 * state through the host callbacks; this module never reads global chat state.
 */

import { launchThunderDownload } from './xunlei-download.js'

/** Below this a normal browser download is already effectively instant. */
const ACCELERATED_MIN_BYTES = 2 * 1024 * 1024
/** Parallel Range streams. A single stream can crawl on a long route. */
const ACCELERATED_STREAMS = 8
const ACCELERATED_STREAMS_LARGE = 12
const ACCELERATED_STREAMS_HUGE = 16
/** Bytes per Range request: fewer requests without making one stream long. */
const ACCELERATED_CHUNK_BYTES = 2 * 1024 * 1024
/** Retries per chunk. A fresh Range read often avoids a stalled/cold stream. */
const ACCELERATED_RETRIES = 4
const ACCELERATED_RETRY_DELAY_MS = 350
const DOWNLOAD_GUARD_MS = 2500
const DOWNLOAD_MODES = new Set(['auto', 'browser', 'accelerated', 'xunlei'])

function normalizeMode(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return DOWNLOAD_MODES.has(mode) ? mode : 'auto'
}

/** How many parallel streams one download should use. */
function acceleratedStreamCount(total) {
  if (total >= 64 * 1024 * 1024) return ACCELERATED_STREAMS_HUGE
  if (total >= 16 * 1024 * 1024) return ACCELERATED_STREAMS_LARGE
  return ACCELERATED_STREAMS
}

function acceleratedFormatSize(bytes) {
  const value = Number(bytes) || 0
  if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
  if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
  if (value >= 1024) return (value / 1024).toFixed(1) + ' KB'
  return value + ' B'
}

function acceleratedFormatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0
  if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB/s'
  if (value >= 1024) return (value / 1024).toFixed(0) + ' KB/s'
  return value.toFixed(0) + ' B/s'
}

function acceleratedFormatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  if (seconds >= 3600) return '剩 ' + Math.ceil(seconds / 3600) + ' 小时'
  if (seconds >= 60) return '剩 ' + Math.ceil(seconds / 60) + ' 分钟'
  return '剩 ' + Math.max(1, Math.ceil(seconds)) + ' 秒'
}

/**
 * Create one download service bound to the current page's attachment state.
 *
 * @param {{
 *   isBotMode?: () => boolean,
 *   getBotOnlyText?: () => string,
 *   hasSession?: () => boolean,
 *   getAttachment: (remoteName: string) => { name?: string, key?: string, size?: number },
 *   getDownloadUrl: (key: string, name: string) => string,
 *   getFilesState?: () => { available?: boolean, downloadEnabled?: boolean, reason?: string },
 *   refreshFilesState?: (force?: boolean) => Promise<any>,
 *   canAccelerate?: () => boolean,
 *   documentRef?: Document,
 *   windowRef?: Window,
 * }} host
 * @returns {{
 *   download: (remoteName: string, options?: object) => Promise<object>,
 *   openAttachment: (remoteName: string) => Promise<object>,
 *   saveAttachment: (remoteName: string) => Promise<object>,
 *   downloadAccelerated: (remoteName: string, options?: object) => Promise<object>,
 *   downloadWithXunlei: (remoteName: string) => Promise<object>,
 *   canAccelerate: () => boolean,
 * }}
 */
export function createDownloadModule(host) {
  const context = host || {}
  const documentRef = context.documentRef || document
  const windowRef = context.windowRef || window
  const botOnlyText = () =>
    typeof context.getBotOnlyText === 'function' ? context.getBotOnlyText() : '小T 只支持文字消息'

  /** @returns {{ name: string, key: string, size: number }} */
  function attachmentInfo(remoteName) {
    const raw = typeof context.getAttachment === 'function' ? context.getAttachment(remoteName) : null
    const info = raw && typeof raw === 'object' ? raw : {}
    const name = typeof info.name === 'string' && info.name !== '' ? info.name : '附件'
    const key = typeof info.key === 'string' && info.key !== '' ? info.key : String(remoteName || '')
    return { name, key, size: Number(info.size) > 0 ? Number(info.size) : 0 }
  }

  function downloadUrl(key, name) {
    return context.getDownloadUrl(key, name)
  }

  /**
   * Shared availability check for every strategy: not in 小T, a live room
   * session, and the R2 download budget not paused. The file name/key/size is
   * read after the state check so it describes the same instant.
   */
  async function preflight(remoteName) {
    if (typeof context.isBotMode === 'function' && context.isBotMode()) {
      return { ok: false, error: botOnlyText() }
    }
    if (typeof context.hasSession === 'function' && !context.hasSession()) {
      return { ok: false, error: '还没有加入房间' }
    }
    let files = typeof context.getFilesState === 'function' ? context.getFilesState() : null
    if (files && files.available !== true && typeof context.refreshFilesState === 'function') {
      await context.refreshFilesState(true)
      files = typeof context.getFilesState === 'function' ? context.getFilesState() : files
    }
    if (files && files.available === true && files.downloadEnabled === false) {
      return { ok: false, error: '文件下载已暂停：' + (files.reason || 'R2 免费额度接近上限') }
    }
    const info = attachmentInfo(remoteName)
    return { ok: true, name: info.name, key: info.key, size: info.size }
  }

  /* ---- browser download: hidden frame navigation -------------------- */

  let downloadFrame = null

  /**
   * One frame is reused so a session full of downloads cannot pile up
   * documents; it stays off-layout instead of display:none because a download
   * still has to be allowed to navigate.
   */
  function downloadFrameElement() {
    if (downloadFrame && downloadFrame.isConnected) return downloadFrame
    const frame = documentRef.createElement('iframe')
    frame.setAttribute('aria-hidden', 'true')
    frame.tabIndex = -1
    frame.title = '附件下载'
    frame.style.position = 'fixed'
    frame.style.left = '-9999px'
    frame.style.top = '0'
    frame.style.width = '0'
    frame.style.height = '0'
    frame.style.border = '0'
    documentRef.body.append(frame)
    downloadFrame = frame
    return frame
  }

  /**
   * Hand one URL to the browser's downloader.
   *
   * A successful download never loads a document into the frame (the response
   * is Content-Disposition: attachment), so an empty load event means "the
   * browser took it". A refusal (quota paused, file gone) is JSON that does
   * load and is reported as an error. The timeout covers a browser that never
   * fires load for a download at all.
   */
  function nativeDownload(url) {
    return new Promise((resolve) => {
      const frame = downloadFrameElement()
      let settled = false
      const settle = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        frame.removeEventListener('load', onLoad)
        resolve(result)
      }
      const onLoad = () => {
        let text = ''
        try {
          text = (frame.contentDocument?.body?.textContent || '').trim()
        } catch {
          /* Not readable: same origin should be, but a browser error page is not. */
          text = ''
        }
        if (text === '') return settle({ ok: true })
        try {
          const body = JSON.parse(text)
          settle({ ok: false, error: String((body && body.error) || '下载失败') })
        } catch {
          settle({ ok: true })
        }
      }
      const timer = setTimeout(() => settle({ ok: true }), 2000)
      frame.addEventListener('load', onLoad)
      frame.src = url
    })
  }

  /* ---- duplicate-click guard --------------------------------------- */

  /** key -> timestamp of the last browser/xunlei handoff. */
  const recentDownloads = new Map()

  function downloadGuardHit(key) {
    const at = recentDownloads.get(key)
    return typeof at === 'number' && Date.now() - at < DOWNLOAD_GUARD_MS
  }

  function rememberDownload(key) {
    recentDownloads.set(key, Date.now())
    if (recentDownloads.size <= 100) return
    for (const [candidate, at] of recentDownloads) {
      if (Date.now() - at >= DOWNLOAD_GUARD_MS) recentDownloads.delete(candidate)
    }
  }

  async function browserDownload(remoteName) {
    const checked = await preflight(remoteName)
    if (!checked.ok) return { ...checked, method: 'browser' }
    const { name, key } = checked
    if (downloadGuardHit(key)) {
      return {
        ok: false,
        method: 'browser',
        busy: true,
        error: '「' + name + '」正在下载中，请稍候…',
      }
    }
    rememberDownload(key)
    const result = await nativeDownload(downloadUrl(key, name))
    if (!result.ok) {
      recentDownloads.delete(key)
      /* The Worker's refusal carries the quota reason, and a refused read means
         the budget is nearly gone: re-read it so the composer and next attempt
         see the paused state without a manual refresh. */
      const error = String(result.error || '下载失败')
      if (error.includes('额度')) {
        if (typeof context.refreshFilesState === 'function') void context.refreshFilesState(true)
        return {
          ok: false,
          method: 'browser',
          error: error.includes('文件下载已暂停') ? error : '文件下载已暂停：' + error,
        }
      }
      return { ok: false, method: 'browser', error }
    }
    return { ok: true, method: 'browser', path: name, started: true }
  }

  /* ---- xunlei protocol handoff ------------------------------------- */

  async function xunleiDownload(remoteName) {
    const checked = await preflight(remoteName)
    if (!checked.ok) return { ...checked, method: 'xunlei' }
    const { name, key } = checked
    if (downloadGuardHit(key)) {
      return {
        ok: false,
        method: 'xunlei',
        busy: true,
        error: '「' + name + '」正在下载中，请稍候…',
      }
    }
    rememberDownload(key)
    try {
      launchThunderDownload(downloadUrl(key, name), { documentRef })
    } catch (err) {
      recentDownloads.delete(key)
      return {
        ok: false,
        method: 'xunlei',
        error: err && err.message ? err.message : '无法发起迅雷下载',
      }
    }
    return {
      ok: true,
      method: 'xunlei',
      external: true,
      started: true,
      path: name,
    }
  }

  /* ---- accelerated multi-range download ----------------------------- */

  /**
   * The small floating panel that shows progress and offers 取消.
   * @param {string} name attachment display name
   */
  function createAcceleratedPanel(name) {
    const panel = documentRef.createElement('div')
    panel.dataset.role = 'accelerated-download'
    panel.style.cssText =
      'position:fixed;right:18px;bottom:20px;width:320px;max-width:calc(100vw - 36px);' +
      'background:#fff;color:#1f2328;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.22);' +
      'padding:12px 14px;font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;z-index:2147483000'
    const title = documentRef.createElement('div')
    title.textContent = name
    title.title = name
    title.style.cssText = 'font-weight:600;margin-bottom:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
    const track = documentRef.createElement('div')
    track.style.cssText = 'height:6px;border-radius:999px;background:#e5e7eb;overflow:hidden;margin-bottom:6px'
    const bar = documentRef.createElement('div')
    bar.style.cssText = 'height:100%;width:0%;border-radius:999px;background:#1677ff;transition:width .2s linear'
    track.append(bar)
    const meta = documentRef.createElement('div')
    meta.style.cssText = 'display:flex;justify-content:space-between;gap:8px;font-size:12px;color:#646a73'
    const left = documentRef.createElement('span')
    left.textContent = '正在连接…'
    const right = documentRef.createElement('span')
    meta.append(left, right)
    const actions = documentRef.createElement('div')
    actions.style.cssText = 'display:flex;justify-content:flex-end;margin-top:8px'
    const cancel = documentRef.createElement('button')
    cancel.type = 'button'
    cancel.textContent = '取消'
    cancel.style.cssText =
      'border:0;background:#f2f3f5;color:#1f2328;border-radius:8px;padding:4px 12px;font-size:12px;cursor:pointer'
    actions.append(cancel)
    panel.append(title, track, meta, actions)
    documentRef.body.append(panel)
    let closed = false
    const control = {
      canceled: false,
      onCancel: null,
      update(loaded, total, speed) {
        if (closed) return
        const percent = total > 0 ? Math.max(0, Math.min(100, (loaded / total) * 100)) : 0
        bar.style.width = percent.toFixed(1) + '%'
        left.textContent = acceleratedFormatSize(loaded) + ' / ' + acceleratedFormatSize(total)
        const eta = speed > 0 ? acceleratedFormatEta((total - loaded) / speed) : ''
        right.textContent = acceleratedFormatSpeed(speed) + (eta ? ' · ' + eta : '')
      },
      finish() {
        if (closed) return
        closed = true
        panel.remove()
      },
      close() {
        if (closed) return
        closed = true
        panel.remove()
      },
    }
    cancel.addEventListener('click', () => {
      if (control.canceled) return
      control.canceled = true
      cancel.disabled = true
      cancel.textContent = '正在取消…'
      if (control.onCancel) control.onCancel()
    })
    return control
  }

  /**
   * Fetch one byte range into the sink, retrying a stalled or short read.
   *
   * `loaded` is the cross-chunk progress counter: bytes are added as they
   * arrive so the panel moves, and subtracted again when an attempt fails so a
   * retry never inflates the total.
   */
  async function acceleratedFetchChunk(url, chunk, sink, state) {
    for (let attempt = 0; attempt <= ACCELERATED_RETRIES; attempt += 1) {
      if (state.aborted) throw new Error('已取消')
      const controller = new AbortController()
      state.controllers.add(controller)
      state.active += 1
      state.maxParallel = Math.max(state.maxParallel, state.active)
      let received = 0
      try {
        const response = await fetch(url, {
          headers: { Range: 'bytes=' + chunk.start + '-' + (chunk.start + chunk.length - 1) },
          cache: 'no-store',
          signal: controller.signal,
        })
        if (response.status !== 206 && response.status !== 200) throw new Error('HTTP ' + response.status)
        if (!response.body) throw new Error('empty body')
        const reader = response.body.getReader()
        let offset = chunk.start
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await sink.write(offset, value)
          offset += value.byteLength
          received += value.byteLength
          state.loaded += value.byteLength
        }
        if (received !== chunk.length) throw new Error('分段字节数不完整')
        state.chunks += 1
        return
      } catch (err) {
        state.loaded -= received
        if (state.aborted || (err && err.name === 'AbortError')) throw new Error('已取消')
        if (attempt >= ACCELERATED_RETRIES) throw err
        await new Promise((resolve) => setTimeout(resolve, ACCELERATED_RETRY_DELAY_MS * (attempt + 1)))
      } finally {
        state.controllers.delete(controller)
        state.active -= 1
      }
    }
  }

  /** Guard against two accelerated downloads fighting over network and panels. */
  let acceleratedDownloadActive = false

  /**
   * Pick a file name that does not clobber an existing file in the chosen
   * folder: image.png, image (1).png, image (2).png…
   */
  async function uniqueFileHandle(directory, fileName) {
    const dot = fileName.lastIndexOf('.')
    const base = dot > 0 ? fileName.slice(0, dot) : fileName
    const ext = dot > 0 ? fileName.slice(dot) : ''
    for (let index = 0; index < 100; index += 1) {
      const candidate = index === 0 ? fileName : base + ' (' + index + ')' + ext
      try {
        await directory.getFileHandle(candidate)
      } catch (err) {
        if (err && err.name === 'NotFoundError') {
          return await directory.getFileHandle(candidate, { create: true })
        }
        throw err
      }
    }
    return await directory.getFileHandle('download-' + Date.now() + ext, { create: true })
  }

  async function acceleratedDownload(remoteName, options = {}) {
    if (acceleratedDownloadActive) {
      return { ok: false, method: 'accelerated', error: '已有加速下载正在进行，请等它结束或取消后再试' }
    }
    acceleratedDownloadActive = true
    try {
      const checked = await preflight(remoteName)
      if (!checked.ok) return { ...checked, method: 'accelerated' }
      return await runAcceleratedDownload(remoteName, options, checked)
    } finally {
      acceleratedDownloadActive = false
    }
  }

  async function runAcceleratedDownload(remoteName, options = {}, checked) {
    const name = checked.name
    const key = checked.key
    const url = downloadUrl(key, name)
    const memorySink = options && options.sink === 'memory'

    /* The picker must be opened before any further await. A folder is asked for
       when supported because its `.name` is the only save location the web
       platform exposes; the save-file picker is the fallback. */
    let picker = null
    let directory = null
    let savedFile = null
    let savedFolder = ''
    let savedName = name
    if (!memorySink) {
      if (typeof windowRef.showDirectoryPicker === 'function') {
        try {
          directory = await windowRef.showDirectoryPicker({ id: 'tcpchat-attachments', mode: 'readwrite' })
        } catch (err) {
          if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
            return { ok: false, method: 'accelerated', canceled: true }
          }
          return {
            ok: false,
            method: 'accelerated',
            error: err && err.message ? err.message : String(err),
          }
        }
        savedFolder = directory.name || ''
        savedFile = await uniqueFileHandle(directory, name)
        savedName = savedFile.name
      } else if (typeof windowRef.showSaveFilePicker === 'function') {
        try {
          picker = await windowRef.showSaveFilePicker({ suggestedName: name, id: 'tcpchat-attachments' })
        } catch (err) {
          if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
            return { ok: false, method: 'accelerated', canceled: true }
          }
          return {
            ok: false,
            method: 'accelerated',
            error: err && err.message ? err.message : String(err),
          }
        }
        savedName = picker.name || name
      } else {
        return {
          ok: false,
          method: 'accelerated',
          error: '这个浏览器不支持多段加速下载，请用普通下载',
        }
      }
    }

    const startedAt = performance.now()
    const panel = memorySink ? null : createAcceleratedPanel(name)
    let sink = null
    let memory = null
    try {
      const head = await fetch(url, { method: 'HEAD', cache: 'no-store' })
      if (!head.ok) throw new Error('附件不可用（HTTP ' + head.status + '）')
      const total = Number(head.headers.get('content-length'))
      if (!Number.isSafeInteger(total) || total <= 0) throw new Error('服务器没有给出附件大小')
      if (memorySink) {
        memory = new Uint8Array(total)
        sink = {
          write: async (position, data) => {
            memory.set(data, position)
          },
          close: async () => {},
          abort: async () => {},
        }
      } else {
        const writable = await (savedFile || picker).createWritable()
        sink = {
          write: async (position, data) => writable.write({ type: 'write', position, data }),
          close: async () => writable.close(),
          abort: async () => {
            try {
              await writable.abort()
            } catch {
              /* already closed */
            }
            try {
              if (directory) await directory.removeEntry(savedName)
              else if (typeof picker.remove === 'function') await picker.remove()
            } catch {
              /* best effort: the partial file may stay on disk */
            }
          },
        }
      }

      const state = {
        aborted: false,
        controllers: new Set(),
        loaded: 0,
        chunks: 0,
        active: 0,
        maxParallel: 0,
      }
      const abortAll = () => {
        state.aborted = true
        for (const controller of state.controllers) {
          try {
            controller.abort()
          } catch {
            /* already done */
          }
        }
        state.controllers.clear()
      }
      if (panel) panel.onCancel = abortAll

      const streamCount = acceleratedStreamCount(total)
      const queue = []
      let nextStart = 0
      const fillQueue = () => {
        while (queue.length < streamCount * 2 && nextStart < total) {
          const length = Math.min(ACCELERATED_CHUNK_BYTES, total - nextStart)
          queue.push({ start: nextStart, length })
          nextStart += length
        }
      }

      const tick = setInterval(() => {
        if (!panel) return
        const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000)
        panel.update(state.loaded, total, state.loaded / elapsed)
      }, 300)

      const workerLoop = async () => {
        for (;;) {
          if (state.aborted) return
          fillQueue()
          const chunk = queue.shift()
          if (!chunk) {
            if (nextStart >= total) return
            await new Promise((resolve) => setTimeout(resolve, 150))
            continue
          }
          await acceleratedFetchChunk(url, chunk, sink, state)
        }
      }

      try {
        await Promise.all(Array.from({ length: streamCount }, () => workerLoop()))
        if (state.aborted) throw new Error('已取消')
        if (state.loaded !== total) {
          throw new Error('下载不完整：' + acceleratedFormatSize(state.loaded) + ' / ' + acceleratedFormatSize(total))
        }
        await sink.close()
      } catch (err) {
        abortAll()
        try {
          await sink.abort()
        } catch {
          /* best effort */
        }
        if (panel) panel.close()
        if (state.aborted) return { ok: false, method: 'accelerated', canceled: true }
        throw err
      } finally {
        clearInterval(tick)
      }

      if (panel) panel.finish()
      const result = {
        ok: true,
        method: 'accelerated',
        path: savedName,
        savedName,
        savedFolder,
        /* The folder name is only known with the directory picker; the
           save-file picker hides the path, so the toast falls back to the
           chosen location. */
        savedTo: memorySink ? '' : savedFolder ? savedFolder + '/' + savedName : '',
        bytes: total,
        chunks: state.chunks,
        maxParallel: state.maxParallel,
        elapsedMs: Math.round(performance.now() - startedAt),
      }
      if (memorySink && memory) {
        if (windowRef.crypto && windowRef.crypto.subtle) {
          const digest = await windowRef.crypto.subtle.digest('SHA-256', memory)
          result.sha256 = Array.from(new Uint8Array(digest))
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('')
        }
        memory = null
      }
      return result
    } catch (err) {
      if (memorySink === false) {
        try {
          if (directory && savedFile) await directory.removeEntry(savedName)
          else if (picker && typeof picker.remove === 'function') await picker.remove()
        } catch {
          /* best effort: the partial file may stay on disk */
        }
      }
      if (panel) panel.close()
      return {
        ok: false,
        method: 'accelerated',
        error: err && err.message ? err.message : String(err),
      }
    }
  }

  /* ---- dispatcher --------------------------------------------------- */

  function canAccelerate() {
    return Boolean(typeof context.canAccelerate === 'function' && context.canAccelerate())
  }

  /**
   * Download one attachment with the requested strategy.
   *
   * `auto` chooses accelerated for an eligible large file, otherwise browser;
   * an accelerated failure falls back to the browser unless the user cancelled
   * the save picker. `browser` keeps the edge-of-the-web path that browser
   * download managers can intercept; `xunlei` hands the authenticated URL to
   * the installed Thunder protocol handler; `accelerated` is explicit.
   *
   * @param {string} remoteName message remote name or attachment key
   * @param {{ mode?: 'auto'|'browser'|'accelerated'|'xunlei', sink?: 'memory' }} [options]
   * @returns {Promise<object>}
   */
  async function download(remoteName, options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const mode = normalizeMode(opts.mode)
    if (mode === 'xunlei') return xunleiDownload(remoteName)
    if (mode === 'browser') return browserDownload(remoteName)
    if (mode === 'accelerated') return acceleratedDownload(remoteName, opts)

    const info = attachmentInfo(remoteName)
    if (!(canAccelerate() && info.size >= ACCELERATED_MIN_BYTES)) {
      return browserDownload(remoteName)
    }
    const first = await acceleratedDownload(remoteName, opts)
    if (first.ok || first.canceled) return first
    const fallback = await browserDownload(remoteName)
    if (fallback.ok) {
      return {
        ...fallback,
        fallbackFrom: 'accelerated',
        fallbackReason: typeof first.error === 'string' ? first.error : '',
      }
    }
    return fallback
  }

  return {
    download,
    openAttachment: (remoteName) => browserDownload(remoteName),
    saveAttachment: (remoteName) => browserDownload(remoteName),
    downloadAccelerated: (remoteName, options) => acceleratedDownload(remoteName, options),
    downloadWithXunlei: (remoteName) => xunleiDownload(remoteName),
    canAccelerate,
  }
}

export { ACCELERATED_MIN_BYTES }
