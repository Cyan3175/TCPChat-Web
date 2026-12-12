/**
 * Composer: message input, reply state and the send/attach/voice actions.
 *
 * On the desktop keyboard Enter sends; Shift+Enter and Ctrl+Enter insert a
 * newline. On a phone the shell sets `window.tcpchat.input.enterSends = false`
 * at the mobile breakpoint, so the keyboard's 换行 key inserts a newline there
 * and the 发送 button is the only way to send. The textarea grows with the
 * content up to the same 170px ceiling the C# build uses, then scrolls.
 */

import { $, h, show, clear, humanSize } from './dom.js'
import { renderMarkdown } from './markdown.js'
import { showToast, confirmDialog } from './overlays.js'
import {
  startRecording,
  stopRecording,
  cancelRecording,
  isRecording,
  openMicrophoneSettings,
  waitForMicrophonePermission,
} from './recorder.js'

let reply = null
let busy = false
let onSendText = async () => {}
let onSendFiles = async () => {}
let onSendVoice = async () => {}
let onStatus = () => {}
/* Whether files may be sent right now: true, or the host's Chinese reason when
   the R2 budget has paused uploads. */
let onCanSendFiles = () => true
/* The host's largest attachment in bytes; 0 until the host reports one. */
let onFileLimit = () => 0
/* Whether this account may @mention (every room member). */
let onCanMention = () => false
/* The open room's member names, for the @mention picker. */
let onMentionMembers = async () => []
/**
 * Optional host hook that stops an in-flight file send (the 取消 button on the
 * upload progress toast). Null when the host offers no cancellation, in which
 * case the toast keeps its old text-only form.
 */
let onCancelSend = null

/**
 * Fallback ceiling when the host has not reported one yet. The web host puts the
 * Worker's value in state.files.maxUploadBytes (100 MiB); the desktop host keeps
 * its own limit and does not pass File objects through this path.
 */
const MAX_FILE_BYTES = 100 * 1024 * 1024

/**
 * Human size for the pre-upload refusal, rounded UP to one decimal.
 *
 * Rounding up matters for the boundary: 100 MiB + 1 byte must not render as
 * "100.0 MB" next to a "100 MB" limit, or the refusal looks wrong.
 */
function fileSizeText(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '未知大小'
  if (n < 1024) return `${Math.trunc(n)} B`
  const roundUp = (value, places) => (Math.ceil(value * 10 ** places) / 10 ** places).toFixed(places)
  if (n < 1024 * 1024) return `${roundUp(n / 1024, 1)} KB`
  if (n < 1024 * 1024 * 1024) return `${roundUp(n / (1024 * 1024), 1)} MB`
  return `${roundUp(n / (1024 * 1024 * 1024), 2)} GB`
}

function maxFileBytes() {
  const advertised = Number(onFileLimit())
  return Number.isSafeInteger(advertised) && advertised > 0 ? advertised : MAX_FILE_BYTES
}

/** One line naming the files a send will skip, and why. */
function tooLargeText(items, maxBytes) {
  const shown = items
    .slice(0, 3)
    .map(({ file, size }) => `「${file.name || '文件'}」${fileSizeText(size)}`)
    .join('、')
  const rest = items.length > 3 ? ` 等 ${items.length} 个文件` : ''
  return `${shown}${rest}，超过单个文件上限 ${humanSize(maxBytes)}，未发送`
}

const input = () => document.getElementById('composer-input')
const sendBtn = () => document.getElementById('btn-send')
const voiceBtn = () => document.getElementById('btn-voice')

/**
 * Live Markdown preview above the composer input.
 *
 * Only shown when the draft actually contains Markdown syntax: plain text is
 * sent verbatim, so showing a preview for it would mislead. The same
 * renderMarkdown used for received messages renders the draft, so what the
 * user sees is what they will send.
 */
function updatePreview() {
  const el = input()
  const preview = document.getElementById('composer-preview')
  const body = document.getElementById('composer-preview-md')
  if (!el || !preview || !body) return
  const text = el.value
  if (!text.trim()) {
    show(preview, false)
    body.innerHTML = ''
    return
  }
  const rendered = renderMarkdown(text)
  if (rendered.plain) {
    show(preview, false)
    body.innerHTML = ''
    return
  }
  body.innerHTML = rendered.html
  show(preview, true)
}

/* ------------------------------------------------------------------ */
/* @mention picker (every room member)                                */
/* ------------------------------------------------------------------ */

/**
 * The one mention that addresses the whole room. Unlike a member name it is
 * fixed and always available, which matters because the member list comes from
 * a network API that can fail.
 */
const MENTION_ALL = '所有人'

/**
 * The @mention dropdown state and helpers.
 *
 * The picker opens when any room member types `@` at a token boundary and
 * lists 所有人 first, then the room's members whose name matches what follows.
 * Arrow keys move, Enter/Tab selects (inserting `@name `) and Escape closes.
 *
 * `loaded` means the member list has been answered, empty answer included: the
 * names-only fetch can legitimately return nothing, and that must not be
 * mistaken for "not fetched yet" and retried on every keystroke. `loading` is
 * the single in-flight request, shared by the keystrokes that open the picker,
 * and `generation` discards an answer that belongs to a room the user already
 * left.
 */
const mention = { open: false, loaded: false, loading: null, generation: 0, members: [], query: '', items: [], active: 0 }

const mentionBox = () => document.getElementById('composer-mention')

function closeMention() {
  mention.open = false
  mention.query = ''
  mention.items = []
  mention.active = 0
  const box = mentionBox()
  if (box) {
    clear(box)
    show(box, false)
  }
}

function renderMentionItems() {
  const box = mentionBox()
  if (!box) return
  clear(box)
  for (let i = 0; i < mention.items.length; i += 1) {
    /* 所有人 is always the first row, so it can be told apart from a real
       member with the same name (the picker filters both the same way). */
    const isAll = i === 0 && mention.items[i] === MENTION_ALL
    const item = h('button', {
      type: 'button',
      class:
        'mention-item' +
        (isAll ? ' mention-item-all' : '') +
        (i === mention.active ? ' is-active' : ''),
      text: mention.items[i],
    })
    item.addEventListener('mousedown', (event) => {
      event.preventDefault()
      selectMention(mention.items[i])
    })
    box.append(item)
  }
}

async function openMention(query) {
  const box = mentionBox()
  if (!box) return
  if (!onCanMention()) {
    closeMention()
    return
  }
  if (mention.query !== query) mention.active = 0
  mention.query = query
  mention.open = true
  /* 所有人 is fixed, so the picker opens on it immediately — the member list is a
     network round trip and must never delay (or, if it fails,
     hide) the row the feature exists for. */
  renderMentionFromState()
  void ensureMentionMembers()
}

/**
 * Filters the known members by the current query and paints the picker.
 *
 * 所有人 is filtered by the query like a member name and stays first when it
 * matches, so the picker keeps a usable row even while the member list has not
 * arrived yet.
 */
function renderMentionFromState() {
  const box = mentionBox()
  if (!box || !mention.open) return
  const wanted = String(mention.query || '').trim().toLowerCase()
  const matches = (name) => (wanted === '' ? true : name.toLowerCase().includes(wanted))
  const items = matches(MENTION_ALL) ? [MENTION_ALL] : []
  for (const name of mention.members) {
    if (items.length >= 12) break
    if (matches(name)) items.push(name)
  }
  mention.items = items
  if (mention.items.length === 0) {
    closeMention()
    return
  }
  if (mention.active >= mention.items.length) mention.active = 0
  renderMentionItems()
  show(box, true)
}

/**
 * Fetch the room's members once; repaint the open picker when the answer lands.
 *
 * One shared request: a keystroke that lands mid-flight joins it rather than
 * starting (or skipping) a second list. An empty or failed answer is recorded as
 * loaded — retrying it on every keystroke would help nobody, and 所有人 is
 * already available.
 */
function ensureMentionMembers() {
  if (mention.loaded || mention.loading) return mention.loading
  const generation = mention.generation
  mention.loading = (async () => {
    let members = []
    try {
      members = (await onMentionMembers()) || []
    } catch {
      members = []
    }
    /* A room switch while the request was in flight means this answer is about
       another room: drop it instead of painting the wrong member list. */
    if (generation !== mention.generation) return
    mention.members = members
    mention.loaded = true
  })().finally(() => {
    if (generation !== mention.generation) return
    mention.loading = null
    if (mention.open) renderMentionFromState()
  })
  return mention.loading
}

function moveMention(delta) {
  if (!mention.open) return
  const total = mention.items.length
  if (total === 0) return
  mention.active = (mention.active + delta + total) % total
  renderMentionItems()
}

function selectMention(name) {
  const el = input()
  if (!el) {
    closeMention()
    return
  }
  const value = el.value
  const caret = el.selectionStart
  const before = value.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at === -1) {
    closeMention()
    return
  }
  /* Replace the `@name` token left of the caret (the @ plus its name chars)
     with the chosen mention plus a trailing space. With only the @ typed there
     is no name run to consume, but the @ itself still has to go. Anything after
     the token — a space the user typed, or text — is kept. */
  const run = before.slice(at)
  const match = /^@[\p{L}\p{N}_]+/u.exec(run)
  const tokenEnd = at + (match ? match[0].length : 1)
  const next = value.slice(0, at) + '@' + name + ' ' + value.slice(tokenEnd)
  const caretAfter = at + name.length + 2
  el.value = next
  el.setSelectionRange(caretAfter, caretAfter)
  closeMention()
  autoGrow()
  updatePreview()
  el.focus()
}

/**
 * Look at the text left of the caret and decide whether the @mention picker
 * should be open, and with what query.
 */
function updateMention() {
  const el = input()
  if (!el) {
    closeMention()
    return
  }
  const value = el.value
  const caret = el.selectionStart
  const before = value.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at === -1) {
    closeMention()
    return
  }
  // The @ must be at a token boundary: preceded by whitespace, line start or
  // punctuation. This keeps "foo@bar.com" from opening a picker.
  const prev = at === 0 ? '' : before[at - 1]
  if (prev && /[\p{L}\p{N}_]/u.test(prev)) {
    closeMention()
    return
  }
  // The query is the run of name characters after the @ up to the caret.
  const after = before.slice(at + 1)
  const query = /^[\p{L}\p{N}_]*/u.exec(after)[0]
  void openMention(query)
}

/**
 * Forget the cached member list.
 *
 * The member list is per room, so switching rooms (or logging as somebody with
 * different powers) must not leave the picker offering the previous room's
 * members. 所有人 itself is fixed and needs no refetch.
 */
export function resetMentionMembers() {
  mention.loaded = false
  mention.loading = null
  mention.members = []
  mention.generation += 1
}

export function configureComposer(handlers) {
  onSendText = handlers.onSendText ?? onSendText
  onSendFiles = handlers.onSendFiles ?? onSendFiles
  onSendVoice = handlers.onSendVoice ?? onSendVoice
  onStatus = handlers.onStatus ?? onStatus
  onCanSendFiles = handlers.canSendFiles ?? onCanSendFiles
  onFileLimit = handlers.fileLimit ?? onFileLimit
  onCanMention = handlers.canMention ?? onCanMention
  onMentionMembers = handlers.mentionMembers ?? onMentionMembers
  onCancelSend = handlers.cancelSend ?? onCancelSend
}

/**
 * Grow the textarea to fit, capped at the CSS max-height.
 *
 * The height is written as an inline pixel value, so it sticks until something
 * recomputes it: the draft changing, the reply banner appearing, a font-size
 * change. Anything that alters how tall the content is has to call this again.
 *
 * Page-wide zoom does not, which is why this stays private — a zoom factor
 * scales the inline height along with everything else. It was only a problem
 * while zoom changed the font size alone.
 */
function autoGrow() {
  const el = input()
  if (!el) return
  el.style.height = 'auto'
  const next = Math.min(el.scrollHeight, 170)
  el.style.height = `${Math.max(34, next)}px`
}

export function focusComposer() {
  input()?.focus()
}

export function getDraft() {
  return input()?.value ?? ''
}

/** Put text into the composer without sending it (used by "quote" flows). */
export function setDraft(text) {
  const el = input()
  if (!el) return
  el.value = text
  autoGrow()
  updatePreview()
  closeMention()
  el.focus()
  el.setSelectionRange(el.value.length, el.value.length)
}

export function setReply(msg) {
  reply = msg ?? null
  const bar = document.getElementById('composer-reply')
  if (!reply) {
    show(bar, false)
    return
  }
  const preview = [reply.text?.trim(), reply.attach?.name ? `[附件] ${reply.attach.name}` : '']
    .filter(Boolean)
    .join(' ')
  document.getElementById('reply-text').textContent =
    `回复 ${reply.from || '(匿名)'}：${preview.slice(0, 240) || '(空消息)'}`
  show(bar, true)
  focusComposer()
}

export function getReply() {
  return reply
}

function setBusy(value) {
  busy = value
  const button = sendBtn()
  if (!button) return
  button.disabled = value
  button.textContent = value ? '发送中…' : '发送'
}

async function send() {
  if (busy) return
  const el = input()
  const text = el.value.trim()
  if (!text) return

  const quote = reply ? buildQuote(reply) : null
  setBusy(true)
  try {
    const result = await onSendText(text, quote)
    if (result?.ok) {
      el.value = ''
      autoGrow()
      updatePreview()
      closeMention()
      setReply(null)
      onStatus('已发送')
    } else {
      onStatus(result?.error || '发送失败')
      showToast(result?.error || '发送失败', true)
    }
  } finally {
    setBusy(false)
    el.focus()
  }
}

/** Quote text stored on the wire: sender plus a trimmed excerpt of the body. */
function buildQuote(msg) {
  const body = (msg.text || msg.attach?.name || '').trim().slice(0, 600)
  return `${msg.from || '(匿名)'}: ${body}`
}

/**
 * Send a list of files as separate attachment messages.
 *
 * Shared by the three ways files can arrive — the 📎/🖼 picker, a clipboard
 * paste and a drop — so they all get the same busy/status/error behaviour and
 * the same R2-quota check. The host decides what a "File" means: the web bridge
 * uploads it straight away; the desktop bridge's picker returns paths instead,
 * which is why paste/drop are gated on the web-only capability flag at the call
 * sites.
 *
 * @param {Array<File|string>} files
 * @param {string} origin e.g. '' (picked), '粘贴的', '拖入的'
 * @returns {Promise<void>}
 */
/** True while sendFileList is uploading; a second attempt is ignored. */
let filesSending = false

const FILE_BUTTON_LABELS = [
  ['btn-attach', '发送文件'],
  ['btn-voice', '语音消息'],
]

/**
 * Paint the three file buttons for a send in progress, or hand them back to the
 * budget state afterwards.
 *
 * A long upload must never look stuck: the buttons go disabled with a
 * 「文件正在发送…」 title, and the final state comes from canSendFiles() so a
 * quota pause that started mid-send stays paused.
 *
 * @param {boolean} busy
 */
function paintFileButtons(busy) {
  document.body.classList.toggle('files-sending', busy)
  const allowed = busy ? false : onCanSendFiles()
  for (const [id, label] of FILE_BUTTON_LABELS) {
    const button = document.getElementById(id)
    if (!button) continue
    if (busy) {
      button.disabled = true
      button.title = '文件正在发送…'
      continue
    }
    if (allowed === true) {
      button.disabled = false
      button.title = label
      continue
    }
    button.disabled = true
    button.title = '文件发送已暂停：' + String(allowed || 'R2 免费额度接近上限')
  }
}

/**
 * The host hook that stops an in-flight upload.
 *
 * Prefer the handler main.js registers. Until the host wires one, fall back to
 * the web shim's own chat.cancelSendFiles() when it exists: the bridge may grow
 * that call before the renderer is re-wired, and a visible 取消 that does
 * nothing would be worse than not offering it at all. Null means "no cancel
 * support" — the progress toast then keeps its old text-only form.
 */
function cancelSendHook() {
  if (typeof onCancelSend === 'function') return onCancelSend
  const chat = window.tcpchat && window.tcpchat.chat
  if (chat && typeof chat.cancelSendFiles === 'function') return () => chat.cancelSendFiles()
  return null
}

/**
 * Send a list of files as separate attachment messages.
 *
 * Shared by the three ways files can arrive — the 📎/🖼 picker, a clipboard
 * paste and a drop — so they all get the same quota check, one visible progress
 * toast, the same busy lock (a second paste while the first is uploading is
 * ignored instead of sending the file twice), and a final success/failure toast
 * the user can actually see. Uploads run one file at a time so the progress
 * toast names the file being sent and moves from 1/N to N/N.
 *
 * @param {Array<File|string>} files
 * @param {string} origin e.g. '' (picked), '粘贴的', '拖入的'
 * @returns {Promise<void>}
 */
async function sendFileList(files, origin) {
  const list = Array.from(files || [])
  if (!list.length) return
  if (filesSending) {
    showToast('文件正在发送中，请稍候…', false, 2500)
    return
  }

  /* Near the R2 free-tier limit the Worker would refuse each upload; say so once
     here instead of firing requests that can only fail. */
  const allowed = onCanSendFiles()
  if (allowed !== true) {
    const reason = String(allowed || 'R2 免费额度接近上限')
    onStatus('文件发送已暂停：' + reason)
    showToast('文件发送已暂停：' + reason, true)
    return
  }

  /*
   * Check every file's own size before opening a single connection. The Worker
   * would refuse an oversized file with a 413, but finding that out only after
   * the progress toast says "正在发送" is the confusing part. Files that fit are
   * sent; the rest are reported in the same final summary.
   */
  const maxBytes = maxFileBytes()
  const oversized = []
  const queue = []
  for (const file of list) {
    const size = Number(file && file.size)
    if (Number.isFinite(size) && size > maxBytes) oversized.push({ file, size })
    else queue.push(file)
  }
  if (queue.length === 0) {
    const message = tooLargeText(oversized, maxBytes)
    onStatus(message)
    showToast(message, true, 8000)
    return
  }

  filesSending = true
  paintFileButtons(true)
  /* One toast, updated in place: it stays visible for the whole upload (the
     timeout is only a safety net) and is replaced by the final result below. */
  const progress = showToast(
    `正在发送 1/${queue.length}：${queue[0].name || '文件'}…`,
    false,
    30 * 60 * 1000,
  )
  /*
   * The toast's text is rewritten on every progress callback, so a cancel button
   * has to live beside a dedicated text node: setting textContent on the toast
   * itself would delete the button on the first byte of progress. No host hook
   * means no button — the toast then has exactly its old shape.
   */
  const cancelHook = progress ? cancelSendHook() : null
  let progressText = progress
  let cancelButton = null
  let cancelRequested = false
  if (progress && cancelHook) {
    progressText = h('span')
    progressText.textContent = progress.textContent
    cancelButton = h('button', {
      type: 'button',
      class: 'toast-cancel',
      text: '取消',
      title: '取消发送文件',
      'aria-label': '取消发送文件',
      style: {
        flex: 'none',
        minWidth: '56px',
        minHeight: '40px',
        marginLeft: '12px',
        padding: '0 14px',
        border: '0',
        borderRadius: '999px',
        background: 'rgb(255 255 255 / 18%)',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
        touchAction: 'manipulation',
        WebkitTapHighlightColor: 'transparent',
      },
    })
    cancelButton.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (cancelRequested) return
      cancelRequested = true
      cancelButton.disabled = true
      cancelButton.textContent = '取消中…'
      Promise.resolve()
        .then(() => cancelHook())
        .then((result) => {
          if (result && result.ok === false) showToast(result.error || '取消失败，请稍候', true)
        })
        .catch((err) => showToast((err && err.message) || '取消失败，请稍候', true))
    })
    clear(progress)
    progress.style.display = 'flex'
    progress.style.alignItems = 'center'
    /* The toast container is pointer-events:none so it never steals clicks from
       the page; the one toast that carries a real control has to re-enable them
       on itself or the 取消 button can never be pressed. */
    progress.style.pointerEvents = 'auto'
    progress.append(progressText, cancelButton)
  }
  const results = oversized.map(({ file, size }) => ({
    ok: false,
    error: `「${file.name || '文件'}」${fileSizeText(size)}，超过单个文件上限 ${humanSize(maxBytes)}，未发送`,
  }))
  try {
    for (let index = 0; index < queue.length; index += 1) {
      /* A cancel already asked the host to abort; do not start another upload. */
      if (cancelRequested) break
      const file = queue[index]
      /* The upload progress callback updates the same toast in place: a
         percentage and the current transfer speed. */
      const setProgress = (loaded, total, speed) => {
        if (!progressText || cancelRequested) return
        const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0
        const speedText = Number.isFinite(speed) && speed > 0 ? ' · ' + humanSize(speed) + '/s' : ''
        progressText.textContent =
          `正在发送 ${index + 1}/${queue.length}：${file.name || '文件'}… ${percent}%${speedText}`
      }
      if (progressText) setProgress(0, Number(file.size) || 0, 0)
      let result
      try {
        result = await onSendFiles([file], setProgress)
      } catch (err) {
        /* A cancelled upload may reject instead of answering a result; that is
           the cancellation working, not a failure to report. Any other throw
           keeps its old behaviour (the caller sees the rejection). */
        if (!cancelRequested) throw err
        result = { results: [{ ok: false, error: (err && err.message) || '已取消' }] }
      }
      const fileResults = result?.results ?? []
      if (fileResults.length > 0) results.push(...fileResults)
      else results.push({ ok: false, error: '没有收到服务器的结果' })
      /* The upload in flight may have finished before the abort landed; stop
         moving on to the rest of the queue either way. */
      if (cancelRequested) break
    }
  } finally {
    if (progress) progress.remove()
    filesSending = false
    paintFileButtons(false)
  }

  const failures = results.filter((item) => !item.ok)
  const sent = results.length - failures.length
  const deduped = results.filter((item) => item.ok && item.deduped === true).length
  const label = origin ? ' 个' + origin + '文件' : ' 个文件'
  if (cancelRequested) {
    const stopped = sent > 0 ? `已取消发送（已发出 ${sent}${label}）` : '已取消发送'
    onStatus(stopped)
    showToast(stopped, false, 4000)
    return
  }
  let summary
  if (failures.length === 0) {
    summary = `已发送 ${sent}${label}` + (deduped > 0 ? `（${deduped} 个相同文件已去重）` : '')
  } else if (sent === 0) {
    summary = failures[0]?.error || `${failures.length} 个文件发送失败`
  } else {
    summary = `已发送 ${sent}${label}，${failures.length} 个失败`
  }
  onStatus(summary)
  if (failures.length > 0) {
    /* The first refusal carries the reason that matters (quota pause, a
       too-large file, a network error); the count alone would hide it. */
    showToast(
      failures[0]?.error ? `${summary}：${failures[0].error}` : summary,
      true,
      6000,
    )
  } else {
    showToast(summary, false, 5000)
  }
}

async function pickAndSend(kind) {
  const files = await window.tcpchat.files.pick(kind)
  await sendFileList(files, '')
}

let recordingTicker = null
let recordingStart = 0

function paintRecording(on) {
  const button = voiceBtn()
  if (!button) return
  if (on) {
    button.classList.add('recording')
    clear(button)
    button.append(h('span', { class: 'rec-dot' }), document.createTextNode(' 停止'))
    button.title = '点击停止并发送'
  } else {
    button.classList.remove('recording')
    button.textContent = '🎤'
    button.title = '语音消息'
  }
}

function startTimer() {
  recordingStart = performance.now()
  const button = voiceBtn()
  recordingTicker = setInterval(() => {
    if (!button || !isRecording()) return
    const seconds = Math.floor((performance.now() - recordingStart) / 1000)
    button.lastChild.textContent = ` 停止 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }, 500)
}

function stopTimer() {
  if (recordingTicker) clearInterval(recordingTicker)
  recordingTicker = null
}

async function beginRecording() {
  const started = await startRecording()
  if (!started.ok) {
    onStatus(started.error)
    return { ok: false, ...started }
  }
  paintRecording(true)
  startTimer()
  onStatus('正在录音，再点一下语音按钮结束并发送')
  return { ok: true }
}

async function toggleVoice() {
  if (isRecording()) {
    paintRecording(false)
    stopTimer()
    const result = await stopRecording()
    if (!result.ok) {
      onStatus(result.error)
      if (result.error !== '录音太短，已丢弃') showToast(result.error, true)
      return
    }
    onStatus('正在发送语音…')
    const sent = await onSendVoice(result.bytes, result.seconds, result.durationMs)
    if (sent?.ok) onStatus(`语音已发送 (${result.seconds} 秒)`)
    else {
      onStatus(sent?.error || '语音发送失败')
      showToast(sent?.error || '语音发送失败', true)
    }
    return
  }

  let attempt = await beginRecording()
  if (attempt.ok) return

  if (!attempt.denied) {
    showToast(attempt.error, true)
    return
  }

  const open = await confirmDialog({
    title: '需要麦克风权限',
    message: `${attempt.error}\n\n要现在打开系统的麦克风隐私设置吗？`,
    confirmLabel: '打开设置',
  })
  if (!open) return

  await openMicrophoneSettings()
  onStatus('等待麦克风权限…')
  if (!(await waitForMicrophonePermission())) {
    onStatus('仍未获得麦克风权限')
    return
  }

  // Matching the C# build: once the user flips the switch and comes back,
  // recording starts by itself instead of asking for another click.
  onStatus('已获得麦克风权限，正在开始录音…')
  attempt = await beginRecording()
  if (!attempt.ok) showToast(attempt.error, true)
}

/** Attach all wiring to the DOM. Call once at startup. */
export function initComposer() {
  const el = input()

  el.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    if (mention.open) return // the mention picker owns Enter while it is open
    if (event.isComposing || event.keyCode === 229) return // IME composition
    /*
     * Phones: the keyboard's 换行 (return) key must insert a real newline;
     * sending is the 发送 button's job. The web shell flips this flag at its
     * phone breakpoint (web/mobile.js); the desktop host never sets it, so
     * Enter keeps sending there.
     */
    if (window.tcpchat?.input?.enterSends === false) return
    if (event.shiftKey || event.ctrlKey || event.metaKey) return // newline
    event.preventDefault()
    void send()
  })

  el.addEventListener('input', () => {
    autoGrow()
    updatePreview()
    updateMention()
  })

  /* The @mention picker keyboard: arrows move, Enter/Tab select, Escape closes.
     These do not touch the Enter-to-send keydown below, which only acts when
     the picker is not open. */
  el.addEventListener('keydown', (event) => {
    if (!mention.open) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveMention(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveMention(-1)
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      if (mention.items[mention.active]) selectMention(mention.items[mention.active])
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMention()
    }
  })

  /*
   * A clipboard can carry files (a screenshot, a copied file). Those are
   * attachments, not text: hand them to the same upload path the 📎 button
   * uses. Only the web bridge advertises that it accepts File objects; the
   * desktop bridge returns filesystem paths from its picker and keeps the
   * plain-text-only behaviour it always had.
   */
  el.addEventListener('paste', (event) => {
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length > 0 && window.tcpchat.files?.pasteSupported === true) {
      event.preventDefault()
      void sendFileList(files, '粘贴的')
      return
    }

    // Paste as plain text: the input is for messages, not formatting.
    const text = event.clipboardData?.getData('text/plain')
    if (text === undefined) return
    event.preventDefault()
    const start = el.selectionStart
    const end = el.selectionEnd
    el.setRangeText(text, start, end, 'end')
    autoGrow()
    /* setRangeText does not dispatch `input`, so the paste path has to update
       what the input handler normally updates. Without this the live Markdown
       preview (and the @mention state) stayed stale until the next keystroke —
       exactly what made a pasted Markdown draft look unrendered until edited. */
    updatePreview()
    updateMention()
  })

  // Files dropped anywhere in the window are sent as attachments.
  window.addEventListener('dragover', (event) => {
    event.preventDefault()
  })
  window.addEventListener('drop', async (event) => {
    event.preventDefault()
    const files = [...(event.dataTransfer?.files ?? [])]
    if (!files.length) return
    if (window.tcpchat.files?.pasteSupported === true) {
      await sendFileList(files, '拖入的')
      return
    }
    // The desktop renderer has no filesystem path for a dropped File, so ask the
    // user to pick them explicitly instead of silently failing.
    showToast('请用「📎 文件」按钮选择要发送的文件')
  })

  sendBtn().addEventListener('click', () => void send())
  document.getElementById('reply-cancel').addEventListener('click', () => setReply(null))

  document.getElementById('btn-attach').addEventListener('click', () => void pickAndSend('any'))
  voiceBtn().addEventListener('click', () => void toggleVoice())

  window.addEventListener('beforeunload', () => cancelRecording())
  autoGrow()
}

export { send as sendDraft, toggleVoice }
