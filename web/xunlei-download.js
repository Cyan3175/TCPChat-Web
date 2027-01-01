/**
 * Xunlei download helpers extracted from the download path of the installed
 * Edge extension "迅雷下载助手" (4.1.8).
 *
 * What the extension actually does:
 *   - it intercepts a browser download (`downloads.onDeterminingFilename` /
 *     `downloads.onCreated`), reads the URL, suggested file name and size, and
 *     sends a native-messaging task to the Xunlei host
 *     `com.thunder.chrome.host` (`{ funcName: "DownLoadByThunder", paramters }`);
 *   - the task fields are joined with the extension's `#@$@#` separator:
 *     referer, "1", url, file name, user agent, cookie, "", file size;
 *   - if Xunlei cancels or the handoff fails it falls back to the browser's own
 *     downloader; it also encodes ordinary links as `thunder://` + base64 of
 *     `AA<url>ZZ`.
 *
 * A normal web page cannot open a native-messaging port or register a
 * `downloads` listener. The transferable pieces are therefore isolated here:
 * the Thunder link encoder (used by the page) and the native task builder (for a
 * future companion extension/host). Browsers without a Thunder protocol handler
 * keep the ordinary and accelerated paths in `download.js`.
 */

/** Separator used by the Xunlei native protocol between DownLoadByThunder fields. */
const XUNLEI_TASK_SEPARATOR = '#@$@#'

/** Only real web URLs can be handed to an external downloader. */
function checkedDownloadUrl(value, baseUrl) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw new Error('下载地址为空')
  let parsed = null
  const absolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
  try {
    parsed = !absolute && typeof baseUrl === 'string' && baseUrl !== ''
      ? new URL(text, baseUrl)
      : new URL(text)
  } catch {
    throw new Error('下载地址无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只支持 http/https 下载地址')
  }
  /* Keep an already-absolute URL byte-for-byte (including its percent-encoded
     file name); resolve a relative file path against the current page. */
  return absolute ? text : parsed.href
}

/** UTF-8 bytes -> base64 without a call-stack-sized spread. */
function base64OfUtf8(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunk, bytes.length)))
  }
  return btoa(binary)
}

/**
 * The classic Thunder link the extension produces for an ordinary URL.
 *
 * Its `Ks` helper wraps the URL in the literal markers `AA` and `ZZ`, UTF-8
 * encodes the result and base64-encodes it after the `thunder://` prefix. The
 * installed Xunlei protocol handler accepts exactly this form.
 *
 * @param {string} url absolute http(s) URL or a same-origin relative path
 * @param {string} [baseUrl] base for a relative path; the page location when omitted
 * @returns {string}
 */
export function buildThunderLink(url, baseUrl) {
  const fallbackBase =
    typeof baseUrl === 'string' && baseUrl !== ''
      ? baseUrl
      : typeof location !== 'undefined' && location.href
        ? location.href
        : ''
  const target = checkedDownloadUrl(url, fallbackBase)
  return 'thunder://' + base64OfUtf8('AA' + target + 'ZZ')
}

/**
 * The native task message the extension sends through `connectNative`.
 *
 * This is exported for a companion extension or native bridge: a plain page
 * cannot call `chrome.runtime.connectNative`. The field order and separator
 * mirror what the extension sends so an adapter can reuse the same host.
 *
 * @param {{
 *   url: string,
 *   fileName?: string,
 *   refererUrl?: string,
 *   userAgent?: string,
 *   cookie?: string,
 *   fileSize?: number,
 * }} task
 * @returns {{ ok: true, host: string, message: { funcName: string, paramters: [string] } }}
 */
export function buildXunleiNativeTask(task) {
  const input = task && typeof task === 'object' ? task : {}
  const url = checkedDownloadUrl(input.url)
  const fileSize = Number(input.fileSize)
  const fields = [
    typeof input.refererUrl === 'string' ? input.refererUrl : '',
    '1',
    url,
    typeof input.fileName === 'string' ? input.fileName : '',
    typeof input.userAgent === 'string' ? input.userAgent : '',
    typeof input.cookie === 'string' ? input.cookie : '',
    '',
    Number.isFinite(fileSize) && fileSize > 0 ? String(Math.floor(fileSize)) : '',
  ]
  if (fields.some((field) => field.includes(XUNLEI_TASK_SEPARATOR))) {
    throw new Error('迅雷任务字段不能包含协议分隔符')
  }
  return {
    ok: true,
    host: 'com.thunder.chrome.host',
    message: {
      funcName: 'DownLoadByThunder',
      paramters: [fields.join(XUNLEI_TASK_SEPARATOR)],
    },
  }
}

/**
 * Hand one URL to the installed Thunder protocol handler.
 *
 * A hidden anchor is clicked rather than assigning `location.href`: if the
 * handler is missing the browser can show its own prompt without replacing the
 * chat page. Success here only means the browser was asked to dispatch the
 * protocol; Xunlei's own window remains the source of truth for the transfer.
 *
 * @param {string} url
 * @param {{ documentRef?: Document }} [options]
 * @returns {{ ok: true, href: string, external: true }}
 */
export function launchThunderDownload(url, options = {}) {
  const documentRef = options.documentRef || document
  const href = buildThunderLink(url, options.baseUrl || documentRef.baseURI || '')
  const anchor = documentRef.createElement('a')
  anchor.href = href
  anchor.rel = 'noopener noreferrer'
  anchor.dataset.downloadModule = 'xunlei'
  anchor.style.display = 'none'
  documentRef.body.append(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
  }
  return { ok: true, href, external: true }
}

export { XUNLEI_TASK_SEPARATOR }
