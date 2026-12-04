/**
 * Attachment rendering: images, video (first-frame thumbnail + play badge),
 * audio, voice notes and generic file cards.
 *
 * Media is fetched on demand through the main process, which downloads and
 * decrypts into the local cache and hands back a `tcpcache:` URL. Fetching is
 * lazily triggered by an IntersectionObserver, so opening a long conversation
 * does not download every historical attachment at once.
 */

import { $, h, humanSize, formatDuration } from './dom.js'
import { showToast } from './overlays.js'

const KIND_FILE = 1
const KIND_IMAGE = 2
const KIND_VIDEO = 3
const KIND_AUDIO = 4
const KIND_VOICE = 5

/** remote file name -> resolved tcpcache URL (or a rejection marker). */
const urlCache = new Map()
const pending = new Map()

/** Resolve (downloading if needed) the local URL for a message's attachment. */
export function resolveAttachment(remoteName) {
  /*
   * A null entry records a failed download. Treat it as "not cached": otherwise
   * a retry after the failure (the audio/voice retry controls, a room that was
   * briefly paused) would replay the same rejection forever instead of asking
   * the host again.
   */
  const cached = urlCache.get(remoteName)
  if (cached) return Promise.resolve(cached)
  if (pending.has(remoteName)) return pending.get(remoteName)

  const promise = window.tcpchat.chat
    .ensureAttachment(remoteName)
    .then((result) => {
      if (!result?.ok) throw new Error(result?.error || '附件不可用')
      urlCache.set(remoteName, result.url)
      return result.url
    })
    .catch((err) => {
      urlCache.set(remoteName, null)
      throw err
    })
    .finally(() => {
      pending.delete(remoteName)
    })

  pending.set(remoteName, promise)
  return promise
}

/** Called after a re-download so a previously failed attachment can retry. */
export function invalidateAttachment(remoteName) {
  urlCache.delete(remoteName)
}

/** Placeholder shown until the observer triggers the real load. */
function lazyBox(className, label) {
  return h('div', { class: className }, [h('span', { class: 'caption', text: label })])
}

/** Swap a placeholder for real content once it scrolls into view. */
function lazy(placeholder, build) {
  if (!('IntersectionObserver' in window)) {
    build().catch(() => {})
    return placeholder
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        observer.disconnect()
        build().catch((err) => {
          placeholder.replaceWith(
            h('div', { class: 'attach-progress' }, [
              h('span', { class: 'caption', text: err.message || '附件不可用' }),
            ]),
          )
        })
      }
    },
    { root: document.querySelector('.msg-list'), rootMargin: '240px 0px' },
  )
  observer.observe(placeholder)
  return placeholder
}

function fileIcon(name) {
  const ext = (name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase()
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜'
  if (['pdf'].includes(ext)) return '📕'
  if (['doc', 'docx'].includes(ext)) return '📘'
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '📗'
  if (['ppt', 'pptx'].includes(ext)) return '📙'
  if (['txt', 'md', 'log'].includes(ext)) return '📄'
  if (['exe', 'msi'].includes(ext)) return '⚙'
  if (['cpp', 'c', 'h', 'hpp', 'py', 'js', 'ts', 'java', 'cs', 'go', 'rs'].includes(ext)) return '📜'
  return '📦'
}

/**
 * Is the page running on the web bridge?
 *
 * A browser cannot open an attachment with the user's own application, so on the
 * web the "open" entry is a download and says so; the desktop bridge still opens
 * the file with the OS default program.
 */
export function isWebHost() {
  return window.tcpchat?.files?.pasteSupported === true
}

function attachMenuItems(remoteName, attach, extra = []) {
  const items = []
  /* Large files on the web: one browser download stream can crawl on a long or
     rate-shaped route, so offer the parallel byte-range downloader next to the
     normal entries. Small files do not need it, and browsers without the File
     System Access API hide it (the normal download is still there). */
  if (canAccelerateDownload(attach)) {
    items.push({ label: '加速下载（多段）', action: () => downloadAcceleratedWithToast(remoteName) })
  }
  items.push(
    { label: isWebHost() ? '下载附件' : '打开附件', action: () => openAttachmentWithToast(remoteName) },
    { label: '另存为…', action: () => saveAttachmentWithToast(remoteName) },
    ...extra,
    { separator: true },
    { label: `大小 ${humanSize(attach.size)}`, disabled: true },
  )
  return items
}

/* ------------------------------------------------------------------ */
/* The per-attachment ⋮ menu                                           */
/* ------------------------------------------------------------------ */

/**
 * Look of the attachment ⋮ button.
 *
 * Deliberately inline: the control is added by the renderer and must not depend
 * on — or add to — the stylesheet, which another change may be editing at the
 * same time. 40×40 is the smallest comfortable touch target; the circle is
 * semi-transparent so it reads on pictures as well as on bubbles.
 */
const MENU_BUTTON_STYLE = {
  width: '40px',
  height: '40px',
  minWidth: '40px',
  minHeight: '40px',
  display: 'grid',
  placeItems: 'center',
  padding: '0',
  border: '0',
  borderRadius: '50%',
  background: 'rgb(0 0 0 / 45%)',
  color: '#fff',
  fontSize: '20px',
  lineHeight: '1',
  cursor: 'pointer',
  flex: 'none',
  touchAction: 'manipulation',
  WebkitTapHighlightColor: 'transparent',
}

/**
 * Build the ⋮ button that opens one attachment's action menu.
 *
 * The button owns every event it receives (pointer, click, context menu) and
 * stops it from reaching the card underneath: a card's left click downloads it,
 * an image's opens the lightbox and a video's starts playback, so an unstopped
 * tap on the menu would do all of that before the menu even appeared.
 *
 * On touch, pointerup opens immediately (no click delay), with a movement/time
 * gate so a scroll gesture that happens to start on the button does not open the
 * menu; the compatibility click after a tap is swallowed by the debounce. A
 * keyboard Enter only fires click and still works, and a right-click opens the
 * same menu.
 *
 * @param {string} remoteName
 * @param {object} attach
 * @param {(items: object[], event: object) => void} openMenu
 * @param {object} [style] extra inline styles (placement, e.g. absolute)
 */
function attachMenuButton(remoteName, attach, openMenu, style = {}) {
  const button = h('button', {
    class: 'attach-menu-btn',
    type: 'button',
    title: '更多操作',
    'aria-label': '附件更多操作',
    text: '⋮',
    style: { ...MENU_BUTTON_STYLE, ...style },
  })
  let down = null
  let lastOpened = 0
  const open = (event) => {
    event.preventDefault()
    event.stopPropagation()
    /* One tap can deliver pointerup and then click; opening twice would make the
       menu close and reopen, which looks like a broken button. */
    const now = performance.now()
    if (now - lastOpened < 400) return
    lastOpened = now
    const rect = button.getBoundingClientRect()
    openMenu(attachMenuItems(remoteName, attach), {
      clientX: rect.left + rect.width / 2,
      clientY: rect.bottom + 2,
    })
  }
  button.addEventListener('pointerdown', (event) => {
    event.stopPropagation()
    down = { x: event.clientX, y: event.clientY, at: performance.now() }
  })
  button.addEventListener('pointerup', (event) => {
    event.stopPropagation()
    const press = down
    down = null
    if (!press) return
    const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y)
    if (moved > 12 || performance.now() - press.at > 800) return
    open(event)
  })
  button.addEventListener('click', open)
  button.addEventListener('contextmenu', open)
  return button
}

/** Whether the parallel downloader is offered for this attachment here. */
export function canAccelerateDownload(attach) {
  if (!isWebHost()) return false
  if (!attach || Number(attach.size) < 2 * 1024 * 1024) return false
  const chat = window.tcpchat && window.tcpchat.chat
  return Boolean(chat && typeof chat.downloadAccelerated === 'function' && typeof chat.canAccelerate === 'function' && chat.canAccelerate())
}

/**
 * Parallel multi-range download for a large attachment, with toast feedback.
 *
 * The host opens the save picker, fetches the object as several byte ranges and
 * writes each range into the chosen file; the bytes are the same attachment the
 * normal download would have saved. `canceled` means the user dismissed the
 * picker or pressed 取消 — no error toast for that.
 *
 * On completion the toast names the file and where it went. The web platform
 * only exposes the folder name when the page asked for a folder (the directory
 * picker does); with the save-file picker the full path is deliberately hidden,
 * so the toast then says the file was saved to the location chosen in the
 * dialog.
 */
export async function downloadAcceleratedWithToast(remoteName) {
  const chat = window.tcpchat && window.tcpchat.chat
  if (!chat || typeof chat.downloadAccelerated !== 'function') {
    showToast('当前环境不支持多段加速下载', true)
    return
  }
  const result = await chat.downloadAccelerated(remoteName)
  if (result?.ok) {
    const fileName = result.savedName || result.path || '附件'
    if (result.savedTo) {
      showToast(`「${fileName}」已保存到「${result.savedTo}」`, false, 6000)
    } else {
      showToast(`「${fileName}」已保存到你选择的位置`, false, 6000)
    }
    return
  }
  if (result?.canceled) return
  showToast(result?.error || '加速下载失败', true)
}

/**
 * Open (desktop) or download (web) one attachment and report the outcome.
 *
 * The web host cannot launch a local application, so its openAttachment is a real
 * browser download — the same /api/files navigation as 另存为…, named after the
 * chat's display name. The toast is what tells the user the click worked at all,
 * and a rapid second click answers as busy instead of starting a second copy.
 */
export async function openAttachmentWithToast(remoteName) {
  const result = await window.tcpchat.chat.openAttachment(remoteName)
  if (result?.ok) {
    if (result.started) showToast(`已开始下载「${result.path || '附件'}」`)
    return
  }
  if (result?.busy) {
    showToast(result.error || '正在下载中，请稍候…', false, 2500)
    return
  }
  showToast(result?.error || '打开失败', true)
}

/**
 * Save one attachment and report the outcome, for both attachment cards and the
 * message context menu (which used to call the bridge directly and stayed silent
 * when the host refused).
 *
 * The web host hands the file to the browser's own downloader and answers
 * `started: true`: the browser is already saving it, so the toast says so rather
 * than naming a path this page does not own. The desktop host does not set that
 * flag — it writes the file itself and answers the real path — so its message
 * stays 已保存到 <path>. Both answer `canceled` for a dismissed save dialog.
 */
export async function saveAttachmentWithToast(remoteName) {
  const result = await window.tcpchat.chat.saveAttachment(remoteName)
  if (result?.ok) {
    showToast(result.started ? `已开始下载「${result.path}」` : `已保存到 ${result.path}`)
  } else if (result?.busy) {
    showToast(result.error || '正在下载中，请稍候…', false, 2500)
  } else if (!result?.canceled) {
    showToast(result?.error || '保存失败', true)
  }
}

/**
 * Build the attachment view for a message.
 * @param {object} attach    attachment descriptor from the wire
 * @param {string} remoteName owning message's remote file name
 * @param {(items: object[], event: MouseEvent) => void} openMenu
 */
export function renderAttachment(attach, remoteName, openMenu) {
  const kind = Number(attach.kind) || KIND_FILE
  const name = attach.name || '附件'

  if (kind === KIND_IMAGE) {
    const box = lazyBox('attach-progress', '正在加载图片…')
    return lazy(box, async () => {
      const url = await resolveAttachment(remoteName)
      /*
       * The ⋮ button needs a positioned ancestor. The wrapper sizes itself to the
       * picture (fit-content, capped at the bubble's width), so the image keeps
       * its .attach-image class, its 340px cap and its own click-to-zoom, and the
       * bubble layout is unchanged.
       */
      const wrap = h('span', {
        style: {
          position: 'relative',
          display: 'block',
          width: 'fit-content',
          maxWidth: '100%',
          lineHeight: '0',
        },
      })
      const img = h('img', {
        class: 'attach-image',
        alt: name,
        title: name,
        src: url,
        onclick: () => $('.lightbox') ?? openLightbox(url, name),
        oncontextmenu: (event) => {
          event.preventDefault()
          // The bubble underneath listens for contextmenu too. Without stopping
          // propagation this menu opens and is instantly replaced by the message
          // menu, so "打开附件" is never reachable from the card.
          event.stopPropagation()
          openMenu(attachMenuItems(remoteName, attach), event)
        },
        onerror: () => {
          invalidateAttachment(remoteName)
          wrap.replaceWith(h('div', { class: 'caption', text: '图片加载失败' }))
        },
      })
      wrap.append(img, attachMenuButton(remoteName, attach, openMenu, { position: 'absolute', top: '6px', right: '6px' }))
      box.replaceWith(wrap)
    })
  }

  if (kind === KIND_VIDEO) {
    const box = lazyBox('attach-progress', '正在加载视频…')
    return lazy(box, async () => {
      const url = await resolveAttachment(remoteName)
      const wrap = h('div', { style: { position: 'relative', display: 'inline-block' } })
      // `#t=0.1` makes Chromium decode and show the first frame as a poster,
      // reproducing the C# build's first-frame thumbnail.
      const video = h('video', {
        class: 'attach-video',
        src: `${url}#t=0.1`,
        preload: 'metadata',
        playsinline: true,
        oncontextmenu: (event) => {
          event.preventDefault()
          // The bubble underneath listens for contextmenu too. Without stopping
          // propagation this menu opens and is instantly replaced by the message
          // menu, so "打开附件" is never reachable from the card.
          event.stopPropagation()
          openMenu(attachMenuItems(remoteName, attach), event)
        },
      })
      const badge = h('div', {
        style: {
          position: 'absolute',
          inset: '0',
          display: 'grid',
          placeItems: 'center',
          cursor: 'pointer',
          background: 'rgb(0 0 0 / 22%)',
          borderRadius: 'var(--dsw-radius-sm)',
          color: '#fff',
          fontSize: '26px',
          pointerEvents: 'auto',
        },
        text: '▶',
        onclick: () => {
          badge.remove()
          video.removeAttribute('src')
          video.src = url
          video.controls = true
          video.play().catch(() => {})
        },
      })
      const menu = attachMenuButton(remoteName, attach, openMenu, { position: 'absolute', top: '8px', right: '8px' })
      wrap.append(video, badge, menu)
      box.replaceWith(wrap)
    })
  }

  if (kind === KIND_VOICE) {
    return renderVoice(attach, remoteName, openMenu)
  }

  if (kind === KIND_AUDIO) {
    const box = lazyBox('attach-progress', '正在加载音频…')
    return lazy(box, async () => {
      let url = await resolveAttachment(remoteName)
      const icon = h('span', { text: '🎵' })
      const row = h('div', { class: 'attach-audio' })
      let audio = null
      let failed = false
      let stallTimer = null

      const clearStall = () => {
        if (stallTimer) clearTimeout(stallTimer)
        stallTimer = null
      }

      /* Shown instead of the player when the bytes cannot be fetched or decoded;
         it is itself the retry control. A caption class keeps its look the same
         as the other attachment fallbacks, and tapping it re-resolves the file
         (the failure is not cached, see resolveAttachment). */
      const fallback = h('button', {
        class: 'caption',
        type: 'button',
        text: '音频无法播放，点此重试',
        style: {
          border: '0',
          background: 'transparent',
          color: 'inherit',
          padding: '4px 0',
          minHeight: '40px',
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
          touchAction: 'manipulation',
        },
        onclick: () => void retry(),
      })

      const buildPlayer = () => {
        const el = h('audio', {
          src: url,
          controls: true,
          playsinline: true,
          preload: 'metadata',
          oncontextmenu: (event) => {
            event.preventDefault()
            // The bubble underneath listens for contextmenu too: without this the
            // attachment menu opens and is instantly replaced by the message menu.
            event.stopPropagation()
            openMenu(attachMenuItems(remoteName, attach), event)
          },
        })
        el.addEventListener('error', () => fail('音频无法播放，点此重试'))
        /*
         * A stall while a play request is outstanding (buffering, a rate-shaped
         * route, a dropped range) would otherwise look like a dead player. Only a
         * long stall replaces the player, so a momentary hiccup does not throw
         * away a file that is about to start.
         */
        el.addEventListener('stalled', () => {
          if (el.paused || failed) return
          clearStall()
          stallTimer = setTimeout(() => {
            stallTimer = null
            if (!failed && !el.paused && el.readyState < 3) fail('音频加载超时，点此重试')
          }, 12000)
        })
        el.addEventListener('playing', clearStall)
        el.addEventListener('canplay', clearStall)
        el.addEventListener('timeupdate', clearStall)
        return el
      }

      const fail = (message) => {
        if (failed) return
        failed = true
        clearStall()
        if (audio) audio.remove()
        audio = null
        if (!fallback.isConnected) {
          fallback.textContent = message
          row.insertBefore(fallback, menuButton)
        }
      }

      const retry = async () => {
        fallback.textContent = '正在重新加载…'
        invalidateAttachment(remoteName)
        try {
          url = await resolveAttachment(remoteName)
        } catch (err) {
          fallback.textContent = err.message || '音频不可用'
          return
        }
        failed = false
        fallback.remove()
        audio = buildPlayer()
        row.insertBefore(audio, menuButton)
      }

      audio = buildPlayer()
      const menuButton = attachMenuButton(remoteName, attach, openMenu, { alignSelf: 'center' })
      row.append(icon, audio, menuButton)
      box.replaceWith(row)
    })
  }

  // Generic file card.
  const card = h(
    'div',
    {
      class: 'file-card',
      title: name,
      /* The ⋮ menu needs a positioned ancestor; the reserved right padding keeps
         the button off the file name instead of covering its tail. */
      style: { position: 'relative', paddingRight: '44px' },
      /* Large files on a browser with the File System Access API use the
         parallel downloader (one stream can crawl on long routes); everything
         else keeps the browser-native download. The context menu always offers
         both explicitly. */
      onclick: () =>
        canAccelerateDownload(attach) ? downloadAcceleratedWithToast(remoteName) : openAttachmentWithToast(remoteName),
      oncontextmenu: (event) => {
        event.preventDefault()
          // The bubble underneath listens for contextmenu too: without this the
          // attachment menu opens and is instantly replaced by the message menu.
          event.stopPropagation()
        openMenu(attachMenuItems(remoteName, attach), event)
      },
    },
    [
      h('div', { class: 'ico', text: fileIcon(name) }),
      h('div', { class: 'meta' }, [
        h('div', { class: 'nm', text: name }),
        h('div', { class: 'sz', text: humanSize(attach.size) }),
      ]),
      attachMenuButton(remoteName, attach, openMenu, {
        position: 'absolute',
        top: '50%',
        right: '0',
        transform: 'translateY(-50%)',
      }),
    ],
  )
  return card
}

/**
 * The one thing allowed to be playing.
 *
 * Three kinds of player end up here and no single mechanism covers all of them.
 * A voice note is an Audio object the app creates and never inserts into the
 * document, so it cannot be found by looking and its events never reach a
 * document listener. Audio and video attachments are real elements, so the
 * reverse is true for them. Both halves are handled below.
 */
let currentVoiceStop = null

/** Pause every chat attachment media element in the document except `keep`. */
function pauseDocumentMedia(keep) {
  for (const el of document.querySelectorAll('audio, video')) {
    /* Call media is excluded: a call can legitimately play several tracks at
       once (one audio per peer, plus video). Pausing "the others" because one
       remote track started would silence a peer and freeze the video stage —
       the call has its own mute controls. */
    if (el === keep || el.paused || el.dataset.callMedia === '1') continue
    el.pause()
  }
}

/*
 * A media element started: silence the voice note.
 *
 * Capture phase, so this runs before anything else reacts to the same play, and
 * unattached voice notes never appear here — their events do not reach the
 * document, which is what keeps this from stopping the note that just started.
 *
 * Call media is not an attachment and is left out of this policy entirely: its
 * play events (a joiner's audio, a replayed track) must neither silence a voice
 * note nor be silenced by one.
 */
document.addEventListener(
  'play',
  (event) => {
    const el = event.target
    if (!(el instanceof HTMLMediaElement)) return
    if (el.dataset.callMedia === '1') return
    if (currentVoiceStop) currentVoiceStop()
    pauseDocumentMedia(el)
  },
  true,
)

/** Voice note: round play button, static waveform bars, duration. */
function renderVoice(attach, remoteName, openMenu) {
  let audio = null
  let playing = false
  /*
   * Guards the whole handler, not just its last step.
   *
   * Resolving the attachment is a round trip, and until it finishes `audio` is
   * still null and `playing` is still false — so a second click during that
   * window takes the same branch as the first and builds a second Audio object.
   * The two then play over each other, and only one of them is reachable from the
   * button, so no amount of clicking afterwards stops the other.
   */
  let busy = false
  const bars = h(
    'div',
    { class: 'bars' },
    Array.from({ length: 16 }, (_, i) => {
      // Deterministic pseudo-waveform so a note looks the same on every render.
      const seed = ((attach.size || 1) + i * 2654435761) % 100
      return h('i', { style: { height: `${5 + (seed % 15)}px` } })
    }),
  )

  const button = h('button', { class: 'play', type: 'button', title: '播放', text: '▶' })
  const menu = attachMenuButton(remoteName, attach, openMenu, { alignSelf: 'center' })

  let stallTimer = null
  const clearStall = () => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = null
  }

  /**
   * Playback failed: drop the Audio object so the next tap builds a fresh one
   * from a re-resolved URL, forget the failed download, and say so.
   *
   * Without dropping it a retry would call play() on the same broken source
   * forever; without invalidating the URL the host's cached failure would be
   * replayed (see resolveAttachment).
   */
  const fail = (message) => {
    clearStall()
    stop()
    audio = null
    invalidateAttachment(remoteName)
    button.title = '播放失败，点按重试'
    showToast(message, true)
  }

  /** A play() that never actually starts should not look like a dead button. */
  const armStall = () => {
    clearStall()
    stallTimer = setTimeout(() => {
      stallTimer = null
      if (audio && playing && audio.currentTime === 0) {
        audio.pause()
        fail('语音加载较慢，请点击重试')
      }
    }, 12000)
  }

  const stop = () => {
    playing = false
    button.textContent = '▶'
    button.title = '播放'
    /*
     * Only give up the slot if it is still ours.
     *
     * stop() also runs from the pause and ended listeners, so when a second note
     * takes the slot the first one's pause fires and would otherwise clear the
     * registration the second one just made.
     */
    if (currentVoiceStop === stop) currentVoiceStop = null
  }

  button.addEventListener('click', async () => {
    if (busy) return
    busy = true
    try {
      if (!audio) {
        const url = await resolveAttachment(remoteName)
        audio = new Audio(url)
        audio.addEventListener('ended', () => {
          clearStall()
          stop()
        })
        audio.addEventListener('pause', stop)
        audio.addEventListener('playing', clearStall)
        audio.addEventListener('timeupdate', clearStall)
        audio.addEventListener('stalled', () => {
          if (playing) armStall()
        })
        audio.addEventListener('error', () => fail('语音播放失败，点按重试'))
      }
      if (playing) {
        audio.pause()
        stop()
      } else {
        // Silence whatever was playing before this one starts: another note, an
        // audio attachment, or a video.
        if (currentVoiceStop && currentVoiceStop !== stop) currentVoiceStop()
        pauseDocumentMedia(null)
        await audio.play()
        playing = true
        currentVoiceStop = stop
        button.textContent = '❚❚'
        button.title = '暂停'
        armStall()
      }
    } catch (err) {
      fail(err.message || '语音播放失败，点按重试')
    } finally {
      busy = false
    }
  })

  return h(
    'div',
    {
      class: 'voice',
      oncontextmenu: (event) => {
        event.preventDefault()
          // The bubble underneath listens for contextmenu too: without this the
          // attachment menu opens and is instantly replaced by the message menu.
          event.stopPropagation()
        openMenu(attachMenuItems(remoteName, attach), event)
      },
    },
    [button, bars, h('span', { class: 'dur', text: formatDuration(attach.durationMs) }), menu],
  )
}

export function openLightbox(url, caption) {
  const img = h('img', { src: url, alt: caption })
  /* A browser makes <img> draggable by default, and dropping it anywhere on
     the window would run the composer's drop handler and send it as a file.
     The lightbox is a viewer, not a source for drag-and-drop. */
  img.draggable = false

  /**
   * Close the lightbox on any path (click on the image, the ✕ button, or
   * Escape) and drop the focus it was covering.
   *
   * The lightbox is a full-screen overlay, so it hides whatever focus ring the
   * page already had. On close, blurring the active element keeps that stale
   * ring (a room row's :focus-visible outline, for instance) from reappearing
   * once the overlay is gone.
   */
  const close = () => {
    window.removeEventListener('keydown', onKey)
    if (box.isConnected) box.remove()
    document.activeElement?.blur()
  }

  const box = h('div', { class: 'lightbox', onclick: close, ondragstart: (event) => event.preventDefault() }, [
    img,
    h('button', {
      class: 'btn close',
      type: 'button',
      text: '✕',
      onclick: (event) => {
        event.stopPropagation()
        close()
      },
    }),
  ])
  document.body.append(box)
  const onKey = (event) => {
    if (event.key === 'Escape') close()
  }
  window.addEventListener('keydown', onKey)
  return box
}

export { KIND_FILE, KIND_IMAGE, KIND_VIDEO, KIND_AUDIO, KIND_VOICE }
