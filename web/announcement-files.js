/**
 * Embedded files inside group announcements.
 *
 * A file is uploaded through the same room-scoped R2 pipeline as a chat
 * attachment, then represented in the announcement's Markdown as an ordinary
 * image or link whose URL is `/__tcpchat_file__/<url-safe metadata>`. Raw
 * Markdown stays readable and editable, while the announcement viewer replaces
 * those nodes with an inline image preview or a downloadable file card using
 * the current room's attachment URL builder.
 */

'use strict'

export const ANNOUNCEMENT_FILE_PREFIX = '/__tcpchat_file__/'

const EMBED_URL_RE = /\/__tcpchat_file__\/([A-Za-z0-9_-]+)/
const EMBED_URL_GLOBAL_RE = /\/__tcpchat_file__\/([A-Za-z0-9_-]+)/g
const EMBED_MARKDOWN_RE =
  /!?\[((?:\\.|[^\]\\])*)\]\(\/__tcpchat_file__\/([A-Za-z0-9_-]+)\)/g

function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlDecode(token) {
  let base64 = String(token || '').replace(/-/g, '+').replace(/_/g, '/')
  while (base64.length % 4 !== 0) base64 += '='
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

function normalizeFileMeta(raw) {
  if (!raw || typeof raw !== 'object') return null
  const path = typeof raw.p === 'string' ? raw.p : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/.test(path)) return null
  const name = typeof raw.n === 'string' && raw.n !== '' ? raw.n.slice(0, 160) : '文件'
  const size = Number(raw.s)
  const kind = Number(raw.k)
  const duration = Number(raw.d)
  return {
    path,
    name,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    kind: Number.isInteger(kind) && kind > 0 ? kind : 1,
    durationMs: Number.isFinite(duration) && duration >= 0 ? duration : 0,
  }
}

/** Build the Markdown image/link destination for one uploaded file. */
export function encodeAnnouncementFile(meta) {
  const payload = {
    p: meta.path,
    n: meta.name,
    s: Number(meta.size) || 0,
    k: Number(meta.kind) || 1,
    d: Number(meta.durationMs) || 0,
  }
  return ANNOUNCEMENT_FILE_PREFIX + base64UrlEncode(JSON.stringify(payload))
}

/** Decode a marker URL back into file metadata, or null when it is not ours. */
export function decodeAnnouncementFile(url) {
  const match = EMBED_URL_RE.exec(String(url || ''))
  if (!match) return null
  try {
    return normalizeFileMeta(JSON.parse(base64UrlDecode(match[1])))
  } catch {
    return null
  }
}

/** Markdown to insert for a newly uploaded embed (images preview, files link). */
export function announcementFileMarkdown(meta) {
  const label = String(meta.name || '文件')
    .replace(/[\\[\]]/g, '\\$&')
    .replace(/\r?\n/g, ' ')
  const target = encodeAnnouncementFile(meta)
  return (Number(meta.kind) === 2 ? '!' : '') + '[' + label + '](' + target + ')'
}

/** Every embedded file path currently present in an announcement draft. */
export function announcementEmbedPaths(text) {
  const paths = new Set()
  for (const match of String(text || '').matchAll(EMBED_URL_GLOBAL_RE)) {
    const meta = decodeAnnouncementFile(ANNOUNCEMENT_FILE_PREFIX + match[1])
    if (meta) paths.add(meta.path)
  }
  return paths
}

/** Replace embed Markdown with its plain filename for summaries/notifications. */
export function replaceAnnouncementEmbedsWithNames(text) {
  return String(text || '').replace(EMBED_MARKDOWN_RE, (match, rawLabel, token) => {
    const meta = decodeAnnouncementFile(ANNOUNCEMENT_FILE_PREFIX + token)
    if (meta) return meta.name
    return String(rawLabel || '').replace(/\\([\\[\]])/g, '$1')
  })
}
