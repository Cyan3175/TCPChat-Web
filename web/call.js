/**
 * Online members and the room's voice/video call.
 *
 * This is the web-only half of the room experience that has no desktop
 * equivalent: the sidebar list of who is connected right now, and a call that
 * belongs to the room (any member can start or join it) rather than to a pair of
 * people. The call starts as audio; every participant can additionally turn
 * their camera on and off at any time, and the other participants see the live
 * picture in the call stage.
 *
 * Who is online and who is in the call (and who has their camera on) is decided
 * by the room's Durable Object and pushed over the same socket the chat uses
 * (frames: presence / call-state / call-signal). This module only draws that
 * state and moves the media: the audio and video themselves are peer to peer
 * WebRTC, mesh-shaped for the handful of people a room call is for — every
 * participant connects directly to every other one, so no media ever passes
 * through the Worker.
 *
 * The video transceiver is negotiated up front for every peer (sendrecv, with no
 * track attached); turning the camera on and off later is a replaceTrack on
 * that sender, so a camera toggle needs no renegotiation and cannot race a
 * concurrent offer from the other side.
 *
 * Because the media is peer to peer, both sides have to be reachable through
 * their networks. A public STUN server covers ordinary home/office NAT; a
 * symmetric NAT on both ends would need a TURN relay, which this deployment does
 * not have, so the UI reports a failed connection instead of pretending.
 */

import { showToast } from '../renderer/js/overlays.js'

/** Public STUN, Cloudflare first because this app already lives on Cloudflare. */
const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
  ],
}

/** How many times one failed peer connection is retried before giving up. */
const PEER_RETRY_LIMIT = 3
const PEER_RETRY_DELAY_MS = 1500
/** How long a connection may sit in "disconnected" before it is rebuilt. */
const PEER_STALL_MS = 6000

const el = (id) => document.getElementById(id)

/** Everything this module owns. Reset by initCall() and by a room change. */
const state = {
  selfName: '',
  presence: [],
  participants: [],
  joined: false,
  muted: false,
  cameraOn: false,
  /* 'user' (front) or 'environment' (back), from the active camera's settings. */
  cameraFacing: 'user',
  /* videoinput devices seen after permission; switching is offered for > 1. */
  videoDevices: [],
  localStream: null,
  localVideoStream: null,
  localVideoEl: null,
  peers: new Map(), // lower-case name -> peer entry
  stageTiles: new Map(), // lower-case name -> reusable video tile
  stageMode: 'inline', // inline | fullscreen | minimized
  retryCounts: new Map(), // lower-case name -> retries since the last good state
  dismissedCall: '',
}

/* ------------------------------------------------------------------ */
/* Drawing                                                            */
/* ------------------------------------------------------------------ */

function initialsOf(name) {
  const text = String(name || '?').trim()
  return text === '' ? '?' : Array.from(text)[0].toUpperCase()
}

function sameName(left, right) {
  return String(left || '').toLowerCase() === String(right || '').toLowerCase()
}

function inCall(name) {
  return state.participants.some((member) => sameName(member.name, name))
}

function memberInCall(name) {
  return state.participants.find((entry) => sameName(entry.name, name)) || null
}

function mutedInCall(name) {
  const member = memberInCall(name)
  return Boolean(member && member.muted)
}

function cameraInCall(name) {
  const member = memberInCall(name)
  return Boolean(member && member.camera)
}

/** The live local camera track, or null while the camera is off. */
function localVideoTrack() {
  if (!state.localVideoStream) return null
  const track = state.localVideoStream.getVideoTracks()[0]
  return track && track.readyState === 'live' ? track : null
}

/** Draw the sidebar's online list. */
function renderPresence() {
  const panel = el('presence-panel')
  const list = el('presence-list')
  const count = el('presence-count')
  if (!panel || !list) return
  const members = state.presence
  if (count) count.textContent = String(members.length)
  panel.hidden = members.length === 0
  list.replaceChildren()
  if (members.length === 0) return
  for (const member of members) {
    const row = document.createElement('div')
    row.className = 'presence-item' + (sameName(member.name, state.selfName) ? ' is-self' : '')
    row.dataset.name = member.name
    const talking = inCall(member.name)

    const avatar = document.createElement('span')
    avatar.className = 'presence-avatar'
    /* web/avatars.js paints every [data-avatar-name]; the initials below are the
       first-frame fallback until the directory answers. */
    avatar.dataset.avatarName = member.name
    avatar.textContent = initialsOf(member.name)
    row.append(avatar)

    const name = document.createElement('span')
    name.className = 'presence-name'
    name.textContent = sameName(member.name, state.selfName) ? member.name + '（我）' : member.name
    row.append(name)

    if (member.owner) row.append(badge('群主', 'presence-badge owner'))
    else if (member.admin) row.append(badge('管理员', 'presence-badge admin'))
    if (talking) {
      const mark = document.createElement('span')
      mark.className = 'presence-callmark'
      mark.textContent = mutedInCall(member.name)
        ? '🔇 通话中'
        : cameraInCall(member.name)
          ? '🎥 通话中'
          : '🎙 通话中'
      row.append(mark)
    }
    list.append(row)
  }
}

function badge(text, className) {
  const span = document.createElement('span')
  span.className = className
  span.textContent = text
  return span
}

/** The key that identifies one call, for "忽略" to survive a repaint. */
function callKey() {
  return state.participants.map((member) => member.name.toLowerCase()).sort().join('\u0000')
}

/** Names of this page's peers whose audio path is actually established. */
function connectedPeerCount() {
  let connected = 0
  for (const entry of state.peers.values()) {
    if (entry.pc.connectionState === 'connected') connected += 1
  }
  return connected
}

/** Draw the call bar above the composer. */
function renderCall() {
  const bar = el('web-call')
  if (!bar) return
  const title = el('web-call-title')
  const note = el('web-call-note')
  const people = el('web-call-people')
  const joinButton = el('web-call-join')
  const muteButton = el('web-call-mute')
  const cameraButton = el('web-call-camera')
  const switchCameraButton = el('web-call-switch-camera')
  const leaveButton = el('web-call-leave')
  const dismissButton = el('web-call-dismiss')

  const others = state.participants.filter((member) => !sameName(member.name, state.selfName))
  const othersInCall = others.length > 0
  const selfInCall = inCall(state.selfName)
  const visible = state.joined || othersInCall || selfInCall
  bar.classList.toggle('hidden', !visible)
  document.body.classList.toggle('in-call', state.joined)
  bar.dataset.joined = state.joined ? '1' : '0'
  bar.dataset.connected = String(connectedPeerCount())
  bar.dataset.peers = String(state.peers.size)
  bar.dataset.participants = state.participants.map((member) => member.name).join(',')
  /* The bar's height is one of the two things the mini window sits above. */
  if (state.stageMode === 'minimized') updateStageMiniOffset()

  if (!visible) return

  if (people) {
    people.replaceChildren()
    for (const member of state.participants) {
      const chip = document.createElement('span')
      chip.className = 'web-call-person' + (member.muted ? ' is-muted' : '')
      chip.dataset.name = member.name
      chip.textContent = sameName(member.name, state.selfName) ? '我' : member.name
      if (member.muted) chip.append(document.createTextNode(' 🔇'))
      people.append(chip)
    }
  }

  const anyCamera = state.cameraOn || state.participants.some((member) => member.camera)
  if (state.joined) {
    if (title) title.textContent = anyCamera ? '视频通话中' : '语音通话中'
    if (note) {
      const total = state.participants.length
      const connected = connectedPeerCount()
      note.textContent = others.length === 0
        ? '等待其他人加入…'
        : `共 ${total} 人 · 已接通 ${connected}/${others.length}`
    }
    joinButton?.classList.add('hidden')
    dismissButton?.classList.add('hidden')
    muteButton?.classList.remove('hidden')
    cameraButton?.classList.remove('hidden')
    /* Offered only while a camera is live and the device list actually has more
       than one input; "若有" in the UI, not a button that always fails. */
    switchCameraButton?.classList.toggle(
      'hidden',
      !(state.cameraOn && state.videoDevices.length > 1),
    )
    leaveButton?.classList.remove('hidden')
    if (muteButton) muteButton.textContent = state.muted ? '取消静音' : '静音'
    if (cameraButton) cameraButton.textContent = state.cameraOn ? '关摄像头' : '开摄像头'
    return
  }

  /* Not joined: either the account is already in the call from another tab, or
     the room is inviting this page to join. */
  joinButton?.classList.remove('hidden')
  muteButton?.classList.add('hidden')
  cameraButton?.classList.add('hidden')
  switchCameraButton?.classList.add('hidden')
  leaveButton?.classList.add('hidden')
  if (selfInCall) {
    if (title) title.textContent = '你已在语音通话中'
    if (note) note.textContent = '这个账号已在另一个标签页加入通话'
    joinButton?.classList.add('hidden')
    dismissButton?.classList.add('hidden')
    return
  }
  const first = others[0] ? (sameName(others[0].name, state.selfName) ? '你' : others[0].name) : '有人'
  const kind = anyCamera ? '视频通话' : '语音通话'
  if (title) title.textContent = others.length > 1 ? `${first} 等 ${others.length} 人正在${kind}` : `${first} 正在${kind}`
  if (note) note.textContent = '加入后大家就能听见你，可以随时静音或开摄像头'
  const dismissed = state.dismissedCall === callKey()
  bar.classList.toggle('hidden', dismissed)
  dismissButton?.classList.toggle('hidden', dismissed)
}

/* ------------------------------------------------------------------ */
/* Media playback                                                     */
/* ------------------------------------------------------------------ */

/*
 * Starting a media element is not guaranteed to succeed.
 *
 * Browsers refuse audible playback without a user gesture (Safari is the
 * strictest, and Chrome can refuse while the tab is in the background), and a
 * <video> that was detached and re-attached can come back paused on some
 * engines, which is a frozen last frame or a black tile with no error at all.
 *
 * A refused play() used to be swallowed, which left the call silent or blank
 * with no way back. Now the element is remembered and played again on the next
 * tap or keypress, when the tab becomes visible, and by the call's watchdog.
 */
const blockedMedia = new Set()
let playbackRetryArmed = false
let playbackHintShown = false

/** Try to start one media element; keep it for a later retry if refused. */
function playMedia(element, audible) {
  if (!element || !element.srcObject || typeof element.play !== 'function') return
  let attempt = null
  try {
    attempt = element.play()
  } catch {
    attempt = null
  }
  if (!attempt || typeof attempt.then !== 'function') return
  attempt.then(
    () => {
      blockedMedia.delete(element)
    },
    () => {
      blockedMedia.add(element)
      armPlaybackRetry()
      if (audible && !playbackHintShown && state.joined) {
        playbackHintShown = true
        showToast('浏览器暂停了通话声音，点一下页面即可恢复', true, 6000)
      }
    },
  )
}

/** Play every refused element again on the next gesture or when the tab returns. */
function armPlaybackRetry() {
  if (playbackRetryArmed) return
  playbackRetryArmed = true
  const retry = () => {
    for (const element of Array.from(blockedMedia)) {
      if (!element.isConnected || !element.srcObject) {
        blockedMedia.delete(element)
        continue
      }
      playMedia(element, element.tagName === 'AUDIO')
    }
  }
  for (const type of ['pointerdown', 'keydown', 'touchend']) {
    document.addEventListener(type, retry, { capture: true, passive: true })
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) retry()
  })
}

/** Put every call media element back into playing state if it came back paused. */
function resumeCallMedia() {
  if (!state.joined) return
  for (const entry of state.peers.values()) {
    if (entry.audio && entry.audio.paused) playMedia(entry.audio, true)
    if (entry.videoEl && entry.videoEl.paused) playMedia(entry.videoEl)
  }
  if (state.cameraOn && state.localVideoEl && state.localVideoEl.paused) {
    playMedia(state.localVideoEl)
  }
}

/* ------------------------------------------------------------------ */
/* Video stage                                                        */
/* ------------------------------------------------------------------ */

/** The grid that owns the tiles, created on demand for an older page shell. */
function stageGrid() {
  const existing = el('web-video-grid')
  if (existing) return existing
  const stage = el('web-video-stage')
  if (!stage) return null
  const grid = document.createElement('div')
  grid.id = 'web-video-grid'
  grid.className = 'web-video-grid'
  stage.append(grid)
  return grid
}

/** Leave the browser's own full-screen mode, if this stage put us in it. */
function exitNativeStageFullscreen() {
  const stage = el('web-video-stage')
  if (!stage || !document.fullscreenElement || document.fullscreenElement !== stage) return
  try {
    const result = document.exitFullscreen()
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    /* The browser is already leaving full screen. */
  }
}

/**
 * Ask for the browser's full screen as an enhancement.
 *
 * The stage is a fixed layer that fills the page whether or not this succeeds;
 * hiding the browser chrome too is nice on desktop but not available on an
 * iPhone, and a rejected request must leave the in-page full-screen layout
 * working rather than fall back to a tiny call.
 */
function requestNativeStageFullscreen() {
  const stage = el('web-video-stage')
  if (!stage || document.fullscreenElement) return
  if (typeof stage.requestFullscreen !== 'function') return
  try {
    const result = stage.requestFullscreen({ navigationUI: 'hide' })
    if (result && typeof result.then === 'function') {
      result.then(
        () => {
          /* The user may have left the in-page full screen while the browser
             was asking; do not strand them in a native one afterwards. */
          if (state.stageMode !== 'fullscreen' && document.fullscreenElement === stage) {
            const exit = document.exitFullscreen()
            if (exit && typeof exit.catch === 'function') exit.catch(() => {})
          }
        },
        () => {
          /* in-page full screen is already showing */
        },
      )
    }
  } catch {
    /* in-page full screen is the fallback */
  }
}

/** Tell the mobile shell (and anything listening) that the stage moved. */
function announceStageMode() {
  try {
    window.dispatchEvent(
      new CustomEvent('tcpchat-video-stage', { detail: { mode: state.stageMode } }),
    )
  } catch {
    /* CustomEvent is available in every target browser; ignore an old shim. */
  }
}

/** Move the stage between its inline, full-screen and floating mini forms. */
function setStageMode(mode) {
  const next = mode === 'fullscreen' || mode === 'minimized' ? mode : 'inline'
  if (state.stageMode === next) return
  const stage = el('web-video-stage')
  if (next !== 'inline' && (!stage || stage.classList.contains('hidden') || !state.joined)) return

  if (state.stageMode === 'fullscreen' && next !== 'fullscreen') exitNativeStageFullscreen()
  state.stageMode = next
  renderStage()
  announceStageMode()

  if (next === 'fullscreen') {
    requestNativeStageFullscreen()
    stage?.focus({ preventScroll: true })
  }
}

/**
 * Keep the floating mini window just above whatever is docked at the bottom.
 *
 * Its bottom offset cannot be a constant: the composer grows when a reply is
 * quoted, the call bar appears and wraps, and the safe-area inset changes in a
 * standalone iOS window. Measuring the two elements that own the bottom of the
 * chat pane keeps the video from covering the input while still leaving the
 * conversation visible behind it.
 */
let miniOffsetFrame = 0

function updateStageMiniOffset() {
  if (miniOffsetFrame) cancelAnimationFrame(miniOffsetFrame)
  miniOffsetFrame = requestAnimationFrame(() => {
    miniOffsetFrame = 0
    const stage = el('web-video-stage')
    if (!stage) return
    if (state.stageMode !== 'minimized') {
      stage.style.removeProperty('--web-video-mini-bottom')
      return
    }
    let boundary = window.innerHeight
    for (const id of ['composer', 'web-call']) {
      const node = el(id)
      if (!node || node.classList.contains('hidden')) continue
      const rect = node.getBoundingClientRect()
      if (rect.height > 0) boundary = Math.min(boundary, rect.top)
    }
    const bottom = Math.max(8, Math.round(window.innerHeight - boundary + 8))
    stage.style.setProperty('--web-video-mini-bottom', bottom + 'px')
  })
}

/** The stage bar's labels follow the call state, like the call bar's do. */
function renderStageBar(anyCamera) {
  const title = el('web-video-title')
  const note = el('web-video-note')
  const mute = el('web-video-mute')
  const camera = el('web-video-camera')
  const switchCamera = el('web-video-switch-camera')
  const minimize = el('web-video-minimize')
  const fullscreen = el('web-video-fullscreen')
  const leave = el('web-video-leave')
  const count = state.participants.length
  const inFullscreen = state.stageMode === 'fullscreen'
  const minimized = state.stageMode === 'minimized'

  if (title) title.textContent = anyCamera ? '视频通话' : '语音通话'
  if (note) note.textContent = count > 0 ? `共 ${count} 人` : ''

  if (mute) {
    mute.textContent = state.muted ? '取消静音' : '静音'
    mute.classList.toggle('is-active', state.muted)
    mute.setAttribute('aria-pressed', state.muted ? 'true' : 'false')
  }
  if (camera) camera.textContent = state.cameraOn ? '关摄像头' : '开摄像头'
  if (switchCamera) {
    switchCamera.classList.toggle(
      'hidden',
      !(state.cameraOn && state.videoDevices.length > 1),
    )
  }
  if (minimize) {
    minimize.textContent = minimized ? '还原' : '最小化'
    minimize.title = minimized ? '还原视频通话' : '最小化视频通话'
    minimize.setAttribute('aria-pressed', minimized ? 'true' : 'false')
  }
  if (fullscreen) {
    fullscreen.textContent = inFullscreen ? '退出全屏' : '全屏'
    fullscreen.title = inFullscreen ? '退出全屏' : '全屏视频通话'
    fullscreen.setAttribute('aria-pressed', inFullscreen ? 'true' : 'false')
  }
  if (leave) leave.textContent = '挂断'
}

/**
 * Draw the video tiles while at least one participant has a camera on.
 *
 * A tile exists for every participant, camera or not: people who are in the
 * call but not on camera get their initials, so the stage never reflows into a
 * "who is this?" layout. Tiles are kept between renders and updated in place;
 * a tile attaches a <video> only when that feed should be visible and leaves an
 * attached one alone on later renders. Rebuilding the tiles on every call-state
 * change used to detach and re-attach a playing element, and some browsers come
 * back from that paused — the frozen/black picture users saw.
 *
 * The three stage modes only change classes on this same DOM. Full screen fills
 * the page, and minimizing shrinks the stage to a floating window while the
 * chat, composer and call bar stay usable underneath.
 */
function renderStage() {
  const stage = el('web-video-stage')
  const grid = stageGrid()
  if (!stage || !grid) return
  const members = state.participants
  const anyCamera = state.cameraOn || members.some((member) => member.camera)
  /* Only a participant can actually see the pictures: for everybody else the
     call bar invitation is the honest UI, and an empty stage would just be a
     row of avatars eating chat space. */
  const visible = state.joined && anyCamera && members.length > 0
  stage.classList.toggle('hidden', !visible)
  document.body.classList.toggle('video-call', visible)
  if (!visible) {
    const wasExpanded = state.stageMode !== 'inline'
    if (state.stageMode === 'fullscreen') exitNativeStageFullscreen()
    state.stageMode = 'inline'
    stage.classList.remove('is-fullscreen', 'is-minimized')
    document.body.classList.remove('video-stage-fullscreen')
    stage.style.removeProperty('--web-video-mini-bottom')
    if (state.stageTiles.size > 0) {
      grid.replaceChildren()
      state.stageTiles.clear()
    }
    if (wasExpanded) announceStageMode()
    return
  }

  stage.classList.toggle('is-fullscreen', state.stageMode === 'fullscreen')
  stage.classList.toggle('is-minimized', state.stageMode === 'minimized')
  document.body.classList.toggle('video-stage-fullscreen', state.stageMode === 'fullscreen')
  renderStageBar(anyCamera)

  const cameraOf = (member) =>
    sameName(member.name, state.selfName) ? state.cameraOn : Boolean(member.camera)
  /* The mini window is a preview, so it prefers somebody else's camera over
     this page's mirror, then falls back to any camera and finally the first
     participant (whose tile is an avatar when nobody is on camera at all). */
  const miniMember =
    state.stageMode === 'minimized'
      ? members.find((member) => !sameName(member.name, state.selfName) && cameraOf(member)) ||
        members.find(cameraOf) ||
        members[0]
      : null
  const miniKey = miniMember ? miniMember.name.toLowerCase() : ''

  const wanted = new Set()
  for (const member of members) {
    const key = member.name.toLowerCase()
    wanted.add(key)
    const self = sameName(member.name, state.selfName)
    const camera = cameraOf(member)

    let tile = state.stageTiles.get(key)
    if (!tile) {
      const element = document.createElement('div')
      const media = document.createElement('div')
      media.className = 'web-video-media'
      const label = document.createElement('div')
      label.className = 'web-video-label'
      element.append(media, label)
      tile = { element, media, label, feed: null }
      state.stageTiles.set(key, tile)
    }

    tile.element.className =
      'web-video-tile' +
      (self ? ' is-self' : '') +
      /* The front camera is mirrored like a mirror; the rear camera is not,
         exactly as the phone's own camera app behaves. */
      (self && state.cameraFacing === 'environment' ? ' is-rear' : '') +
      (camera ? '' : ' is-camera-off') +
      (miniKey === key ? ' is-mini' : '')
    tile.element.dataset.name = member.name
    tile.element.dataset.camera = camera ? '1' : '0'

    tile.label.replaceChildren()
    tile.label.append(document.createTextNode(self ? '我' : member.name))
    if (member.muted) tile.label.append(document.createTextNode(' 🔇'))
    if (!camera) tile.label.append(document.createTextNode(' 📷 关'))

    let feed = null
    if (self && state.cameraOn && state.localVideoEl) {
      feed = state.localVideoEl
    } else if (!self && camera) {
      const entry = state.peers.get(key)
      if (entry && entry.videoEl) feed = entry.videoEl
    }
    applyTileFeed(tile, feed, member.name)
  }

  for (const [key, tile] of Array.from(state.stageTiles)) {
    if (wanted.has(key)) continue
    tile.element.remove()
    state.stageTiles.delete(key)
  }

  /* Keep the tiles in participant order, but touch the DOM only when the order
     really changed: moving a tile moves its playing <video> with it. */
  const desired = members.map((member) => state.stageTiles.get(member.name.toLowerCase()).element)
  const current = Array.from(grid.children)
  const ordered =
    current.length === desired.length && desired.every((element, index) => current[index] === element)
  if (!ordered) {
    for (const element of desired) grid.append(element)
  }

  if (state.stageMode === 'minimized') updateStageMiniOffset()
  else stage.style.removeProperty('--web-video-mini-bottom')
}

/** Show one feed in a tile, or the person's picture/initials when there is none. */
function applyTileFeed(tile, feed, personName) {
  if (tile.feed === feed) {
    if (feed && feed.paused) playMedia(feed)
    return
  }
  tile.feed = feed
  if (feed) {
    feed.classList.add('web-video-feed')
    tile.media.replaceChildren(feed)
    playMedia(feed)
    return
  }
  const avatar = document.createElement('div')
  avatar.className = 'web-video-avatar'
  if (personName) avatar.dataset.avatarName = String(personName)
  avatar.textContent = initialsOf(personName)
  tile.media.replaceChildren(avatar)
}
/* ------------------------------------------------------------------ */
/* WebRTC                                                             */
/* ------------------------------------------------------------------ */

/**
 * Who offers to whom.
 *
 * Both sides know both names, so one deterministic rule decides the initiator
 * and there is no offer glare: the lexicographically smaller name offers.
 */
function shouldInitiate(myName, otherName) {
  return String(myName).toLowerCase() < String(otherName).toLowerCase()
}

function sendSignal(to, data) {
  const result = window.tcpchat.chat.callSignal(to, data)
  if (!result || result.ok !== true) {
    // The peer may have left between the call-state and this signal; the next
    // call-state paint closes the connection anyway.
    return result || { ok: false }
  }
  return result
}

function removePeer(key) {
  const entry = state.peers.get(key)
  if (!entry) return
  state.peers.delete(key)
  try {
    entry.pc.close()
  } catch {
    /* already closed */
  }
  if (entry.audio && entry.audio.isConnected) entry.audio.remove()
  if (entry.videoEl && entry.videoEl.isConnected) entry.videoEl.remove()
  if (entry.retryTimer) clearTimeout(entry.retryTimer)
  if (entry.stallTimer) clearTimeout(entry.stallTimer)
  if (entry.restartTimer) clearTimeout(entry.restartTimer)
}

function removeAllPeers() {
  for (const key of Array.from(state.peers.keys())) removePeer(key)
}

/** Create the peer connection for one participant (each side sends its audio). */
function createPeer(name) {
  const key = name.toLowerCase()
  const pc = new RTCPeerConnection(RTC_CONFIG)
  const entry = {
    pc,
    name,
    audio: null,
    videoEl: null,
    videoSender: null,
    pending: [],
    remoteSet: false,
    offered: false,
    retryTimer: null,
    stallTimer: null,
    restartTimer: null,
  }
  state.peers.set(key, entry)

  if (state.localStream) {
    for (const track of state.localStream.getTracks()) pc.addTrack(track, state.localStream)
  }
  /* Every peer gets one video transceiver (sendrecv) from the start, with no
     track attached unless this page's camera is already on. Turning the camera
     on later is then a replaceTrack on this sender: the m-line already exists,
     so no renegotiation — and no offer glare — is ever needed for a toggle.
     Only the initiator creates it here; the answering side attaches its own
     after it sees the offer (see handleSignal). */
  if (shouldInitiate(state.selfName, name)) {
    const transceiver = pc.addTransceiver('video', { direction: 'sendrecv' })
    entry.videoSender = transceiver.sender
    if (localVideoTrack()) {
      transceiver.sender.replaceTrack(localVideoTrack()).catch(() => {})
    }
  }

  pc.onicecandidate = (event) => {
    if (!event.candidate || pc.signalingState === 'closed') return
    sendSignal(name, { kind: 'ice', candidate: event.candidate.toJSON() })
  }
  pc.ontrack = (event) => {
    /* A signal that arrives after this peer was replaced must not touch the
       entries the replaced connection used to own. */
    if (state.peers.get(key) !== entry) return
    if (event.track.kind === 'video') {
      const video = entry.videoEl || document.createElement('video')
      video.autoplay = true
      video.playsInline = true
      video.muted = true
      video.dataset.peer = name
      /* Keeps the call out of the chat's one-media-at-a-time policy: that
         listener pauses every other playing element, which would silence the
         other peer's audio and freeze this picture. */
      video.dataset.callMedia = '1'
      video.srcObject = new MediaStream([event.track])
      entry.videoEl = video
      /* A camera toggled off mutes the track and on unmutes it again; the
         picture has to be started again when frames come back. */
      event.track.addEventListener('unmute', () => playMedia(video))
      playMedia(video)
      renderStage()
      return
    }
    const stream = event.streams && event.streams[0]
      ? event.streams[0]
      : new MediaStream([event.track])
    if (!entry.audio) {
      const audio = document.createElement('audio')
      audio.autoplay = true
      audio.playsInline = true
      audio.dataset.peer = name
      audio.dataset.callMedia = '1'
      entry.audio = audio
      const holder = el('web-call-audio')
      if (holder) holder.append(audio)
    }
    entry.audio.srcObject = stream
    event.track.addEventListener('unmute', () => playMedia(entry.audio, true))
    playMedia(entry.audio, true)
  }
  pc.onconnectionstatechange = () => {
    if (state.peers.get(key) !== entry) return
    const status = pc.connectionState
    if (status === 'connected') {
      /* A connection that came back (maybe after a retry) is healthy again. */
      state.retryCounts.delete(key)
      if (entry.stallTimer) {
        clearTimeout(entry.stallTimer)
        entry.stallTimer = null
      }
    } else if (status === 'disconnected') {
      /* "disconnected" often recovers by itself; only rebuild when it does not. */
      if (!entry.stallTimer) {
        entry.stallTimer = setTimeout(() => {
          entry.stallTimer = null
          if (state.peers.get(key) !== entry) return
          if (pc.connectionState === 'disconnected') schedulePeerRetry(key)
        }, PEER_STALL_MS)
      }
    } else if (status === 'failed') {
      schedulePeerRetry(key)
    }
    renderCall()
    renderStage()
    renderPresence()
  }
  return entry
}

/**
 * A failed peer connection is retried a few times: a brief network glitch or a
 * candidate that arrived too late should not end the call for one pair.
 *
 * The retry count lives outside the entry because the entry is rebuilt on every
 * attempt; a connection that reaches "connected" clears it. Only the initiator
 * can restart the negotiation by itself — the answering side asks the other
 * end for a fresh offer with a "restart" signal instead of recreating a
 * connection nobody would ever talk to.
 */
function schedulePeerRetry(key) {
  const entry = state.peers.get(key)
  if (!entry || entry.retryTimer) return
  const retries = state.retryCounts.get(key) || 0
  if (retries >= PEER_RETRY_LIMIT) {
    showToast('与 ' + entry.name + ' 的通话连接失败', true)
    return
  }
  state.retryCounts.set(key, retries + 1)
  entry.retryTimer = setTimeout(() => {
    const current = state.peers.get(key)
    if (!current) return
    const name = current.name
    removePeer(key)
    if (!state.joined || !inCall(name)) return
    const next = createPeer(name)
    renderCall()
    renderStage()
    if (shouldInitiate(state.selfName, name)) {
      void offerTo(next)
      return
    }
    sendSignal(name, { kind: 'restart' })
    /* If the other side does not answer with a fresh offer, try again. */
    const fresh = state.peers.get(key)
    if (!fresh) return
    fresh.restartTimer = setTimeout(() => {
      fresh.restartTimer = null
      if (state.peers.get(key) !== fresh || fresh.remoteSet || !state.joined) return
      schedulePeerRetry(key)
    }, PEER_RETRY_DELAY_MS * 3)
  }, PEER_RETRY_DELAY_MS)
}

/** Rebuild one peer connection from scratch (the other side asked for it). */
function restartPeer(name) {
  const key = name.toLowerCase()
  removePeer(key)
  if (!state.joined || !inCall(name)) return
  const entry = createPeer(name)
  renderCall()
  renderStage()
  if (shouldInitiate(state.selfName, name)) void offerTo(entry)
}

function flushPending(entry) {
  for (const candidate of entry.pending.splice(0)) {
    entry.pc.addIceCandidate(candidate).catch(() => {})
  }
}

async function offerTo(entry) {
  if (entry.offered) return
  entry.offered = true
  try {
    const offer = await entry.pc.createOffer()
    await entry.pc.setLocalDescription(offer)
    sendSignal(entry.name, { kind: 'offer', sdp: entry.pc.localDescription.toJSON() })
  } catch {
    entry.offered = false
    schedulePeerRetry(entry.name.toLowerCase())
  }
}


/* Incoming signalling from another participant. */
async function handleSignal(payload) {
  if (!payload || typeof payload !== 'object') return
  const from = String(payload.from || '')
  const data = payload.data
  if (from === '' || !data || typeof data !== 'object') return
  if (!state.joined || !inCall(from)) return
  const key = from.toLowerCase()
  let entry = state.peers.get(key)
  if (!entry) entry = createPeer(from)
  try {
    if (data.kind === 'restart') {
      /* The other side rebuilt its connection and, as the answering side, can
         only wait for an offer. The initiator starts over; the other end of a
         restart is already the fresh connection that answers the offer. */
      if (shouldInitiate(state.selfName, from) && state.peers.get(key) === entry) {
        restartPeer(from)
      }
      return
    }
    if (data.kind === 'offer' && data.sdp) {
      await entry.pc.setRemoteDescription(data.sdp)
      if (state.peers.get(key) !== entry) return
      entry.remoteSet = true
      if (entry.restartTimer) {
        clearTimeout(entry.restartTimer)
        entry.restartTimer = null
      }
      flushPending(entry)
      /* The answering side gets a video transceiver from the offer. Make it
         bidirectional and attach the camera (or nothing) before answering, so a
         later camera toggle is just replaceTrack on this sender — no
         renegotiation, no glare with the other side. */
      for (const transceiver of entry.pc.getTransceivers()) {
        const receiverTrack = transceiver.receiver && transceiver.receiver.track
        if (!receiverTrack || receiverTrack.kind !== 'video') continue
        transceiver.direction = 'sendrecv'
        entry.videoSender = transceiver.sender
        await transceiver.sender.replaceTrack(localVideoTrack()).catch(() => {})
        if (state.peers.get(key) !== entry) return
      }
      const answer = await entry.pc.createAnswer()
      if (state.peers.get(key) !== entry) return
      await entry.pc.setLocalDescription(answer)
      if (state.peers.get(key) !== entry) return
      sendSignal(from, { kind: 'answer', sdp: entry.pc.localDescription.toJSON() })
      return
    }
    if (data.kind === 'answer' && data.sdp) {
      await entry.pc.setRemoteDescription(data.sdp)
      if (state.peers.get(key) !== entry) return
      entry.remoteSet = true
      flushPending(entry)
      return
    }
    if (data.kind === 'ice' && data.candidate) {
      if (entry.remoteSet) await entry.pc.addIceCandidate(data.candidate)
      else entry.pending.push(data.candidate)
    }
  } catch {
    /* A signal for a connection that has already been replaced is stale: drop
       it. A stale ICE candidate in particular must never tear down a working
       connection — only a failed offer/answer is worth rebuilding for. */
    if (state.peers.get(key) !== entry || entry.pc.signalingState === 'closed') return
    if (data.kind === 'ice') return
    schedulePeerRetry(key)
  }
}

/** The server's participant list changed. */
function onCallState(next) {
  const previous = state.participants
  state.participants = Array.isArray(next) ? next : []

  const before = previous.map((member) => member.name.toLowerCase())
  const after = state.participants.map((member) => member.name.toLowerCase())
  const added = state.participants.filter((member) => !before.includes(member.name.toLowerCase()))
  const removed = previous.filter((member) => !after.includes(member.name.toLowerCase()))

  if (state.joined) {
    if (!inCall(state.selfName)) {
      /* The server no longer counts this page: the socket dropped or the call
         was ended from elsewhere. Stop the media rather than showing a ghost. */
      endLocalCall('通话已结束')
      renderPresence()
      return
    }
    for (const member of added) {
      if (sameName(member.name, state.selfName)) continue
      showToast(member.name + ' 加入了通话', false, 2500)
    }
    for (const member of removed) {
      if (sameName(member.name, state.selfName)) continue
      showToast(member.name + ' 离开了通话', false, 2500)
    }
    reconcilePeers()
    renderCall()
    renderStage()
    renderPresence()
    return
  }

  /* A call started while this page was in the background: the in-page bar is
     not visible, so hand it to the system notification the shim knows how to
     raise on every browser, Safari included. */
  const startedNow = previous.length === 0 && state.participants.length > 0
  if (startedNow && document.hidden && !inCall(state.selfName)) {
    const first = state.participants[0] ? state.participants[0].name : '有人'
    const room = el('titlebar-room')
    void window.tcpchat.chat.notify({
      title: first + ' 发起了语音通话',
      body: '房间「' + (room ? (room.textContent || '').trim() : '') + '」的通话已开始，点开页面即可加入',
    })
  }
  renderCall()
  renderStage()
  renderPresence()
}

/** Keep one peer connection per other participant. */
function reconcilePeers() {
  if (!state.joined) {
    removeAllPeers()
    return
  }
  const others = state.participants.filter((member) => !sameName(member.name, state.selfName))
  const wanted = new Set(others.map((member) => member.name.toLowerCase()))
  for (const key of Array.from(state.peers.keys())) {
    if (!wanted.has(key)) {
      removePeer(key)
      state.retryCounts.delete(key)
    }
  }
  for (const member of others) {
    const key = member.name.toLowerCase()
    if (state.peers.has(key)) continue
    const entry = createPeer(member.name)
    if (shouldInitiate(state.selfName, member.name)) void offerTo(entry)
  }
}

/* ------------------------------------------------------------------ */
/* Call lifecycle                                                     */
/* ------------------------------------------------------------------ */

/** Map getUserMedia's errors to the one Chinese sentence the user should read. */
function microphoneErrorText(err) {
  const name = err && err.name ? String(err.name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '麦克风权限被拒绝：请允许本站使用麦克风后重试'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有找到麦克风设备'
  if (name === 'NotReadableError' || name === 'TrackStartError') return '麦克风被其他程序占用，暂时无法使用'
  return '打开麦克风失败：' + (err && err.message ? err.message : String(err))
}

async function acquireMicrophone() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return { ok: false, error: '这个浏览器不支持语音通话' }
  }
  if (!window.isSecureContext) return { ok: false, error: '语音通话需要 https 页面' }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    })
    return { ok: true, stream }
  } catch (err) {
    return { ok: false, error: microphoneErrorText(err) }
  }
}

/** Map camera getUserMedia errors to the one Chinese sentence the user reads. */
function cameraErrorText(err) {
  const name = err && err.name ? String(err.name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '摄像头权限被拒绝：请允许本站使用摄像头后重试'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有找到摄像头设备'
  if (name === 'NotReadableError' || name === 'TrackStartError') return '摄像头被其他程序占用，暂时无法使用'
  if (name === 'OverconstrainedError') return '摄像头不支持所需的画面参数'
  return '打开摄像头失败：' + (err && err.message ? err.message : String(err))
}

/**
 * Ask for the camera.
 *
 * Small frame by default: in a mesh call every participant uploads one stream
 * per peer, so 640x480 keeps an ordinary five-person room inside a normal home
 * uplink while still looking like a video call.
 */
async function acquireCamera(deviceId = '', facingMode = 'user') {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return { ok: false, error: '这个浏览器不支持视频通话' }
  }
  if (!window.isSecureContext) return { ok: false, error: '视频通话需要 https 页面' }
  const video = {
    width: { ideal: 640 },
    height: { ideal: 480 },
    frameRate: { ideal: 24, max: 30 },
  }
  /* The first camera asks for the front one; a switch names the exact device so
     two rear/front cameras (or two webcams) are distinguishable. Browsers that
     hide device ids still accept the other facing mode. */
  if (deviceId) video.deviceId = { exact: deviceId }
  else video.facingMode = facingMode === 'environment' ? 'environment' : 'user'
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video })
    const track = stream.getVideoTracks()[0]
    const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : {}
    return {
      ok: true,
      stream,
      facing: settings && settings.facingMode === 'environment' ? 'environment' : 'user',
    }
  } catch (err) {
    return { ok: false, error: cameraErrorText(err) }
  }
}

/** The videoinput devices, after permission (labels/ids are empty before it). */
async function refreshVideoDevices() {
  try {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      state.videoDevices = []
      return state.videoDevices
    }
    const devices = await navigator.mediaDevices.enumerateDevices()
    state.videoDevices = devices.filter((device) => device.kind === 'videoinput')
  } catch {
    state.videoDevices = []
  }
  return state.videoDevices
}

/** The local camera preview element (created once, reused across toggles). */
function localPreviewElement() {
  if (state.localVideoEl) return state.localVideoEl
  const video = document.createElement('video')
  video.autoplay = true
  video.playsInline = true
  video.muted = true
  video.dataset.callMedia = '1'
  video.className = 'web-video-feed'
  state.localVideoEl = video
  return video
}

/** Attach or clear the local preview and push the camera track to every peer. */
function applyLocalCamera() {
  const track = localVideoTrack()
  const replaced = []
  for (const entry of state.peers.values()) {
    if (!entry.videoSender) continue
    replaced.push(entry.videoSender.replaceTrack(track).catch(() => {
      /* The peer may have gone away mid-toggle; the next render drops it. */
    }))
  }
  const preview = localPreviewElement()
  if (track) {
    preview.srcObject = state.localVideoStream
    playMedia(preview)
  } else {
    preview.srcObject = null
  }
  renderStage()
  return Promise.all(replaced)
}

/** Stop the camera hardware (the lamp goes out) without touching the call. */
function stopVideoTracks() {
  if (state.localVideoStream) {
    for (const track of state.localVideoStream.getTracks()) {
      try {
        track.stop()
      } catch {
        /* already stopped */
      }
    }
    state.localVideoStream = null
  }
  if (state.localVideoEl) state.localVideoEl.srcObject = null
}

/** A camera request is in flight; a double click must not open two streams. */
let cameraPending = false

/**
 * Turn this page's camera on or off.
 *
 * Publishing the new flag first is what lets everyone else's tile show the
 * avatar while the last frames drain; the media track itself is replaced on the
 * already-negotiated sender, so the call never renegotiates for a camera toggle.
 */
async function setCameraEnabled(on) {
  if (!state.joined) return { ok: false }
  if (on === state.cameraOn || cameraPending) return { ok: on === state.cameraOn }
  cameraPending = true
  try {
    if (on) {
      const camera = await acquireCamera()
      if (!camera.ok) {
        showToast(camera.error, true)
        return { ok: false, error: camera.error }
      }
      /* The call may have ended while the permission prompt was up. */
      if (!state.joined) {
        for (const track of camera.stream.getTracks()) track.stop()
        return { ok: false }
      }
      state.localVideoStream = camera.stream
      state.cameraOn = true
      state.cameraFacing = camera.facing || 'user'
      window.tcpchat.chat.callCamera(true)
      await applyLocalCamera()
      await refreshVideoDevices()
    } else {
      state.cameraOn = false
      window.tcpchat.chat.callCamera(false)
      stopVideoTracks()
      applyLocalCamera()
      await refreshVideoDevices()
    }
  } finally {
    cameraPending = false
  }
  renderCall()
  renderPresence()
  return { ok: true }
}

function toggleCamera() {
  if (!state.joined) return
  void setCameraEnabled(!state.cameraOn)
}

/**
 * Switch the live camera to another video input (front/back, or another webcam).
 *
 * The new stream is acquired before the old one is stopped. The track is then
 * replaced on every peer's already-negotiated video sender, so switching never
 * renegotiates the call; the old hardware is released only after the new track
 * is in place. If there is no second input, or every other one fails, the button
 * was not shown unless the list had at least two; the toast explains the failure.
 */
async function switchCamera() {
  if (!state.joined || !state.cameraOn || cameraPending) return { ok: false }
  cameraPending = true
  let switched = null
  try {
    const devices = await refreshVideoDevices()
    if (devices.length < 2) {
      showToast('没有可切换的摄像头', true)
      return { ok: false, error: '没有可切换的摄像头' }
    }
    const current = localVideoTrack()?.getSettings?.().deviceId || ''
    const candidates = devices.filter((device) => !current || device.deviceId !== current)
    let camera = null
    /* Safari can expose two videoinputs with no usable deviceId; the facing mode
       is then the only way to pick the other lens. */
    if (!current || devices.every((device) => !device.deviceId)) {
      camera = await acquireCamera('', state.cameraFacing === 'environment' ? 'user' : 'environment')
    }
    if (!camera || !camera.ok) {
      for (const device of candidates) {
        camera = await acquireCamera(device.deviceId)
        if (camera.ok) break
      }
    }
    if (!camera || !camera.ok) {
      showToast(camera && camera.error ? camera.error : '切换摄像头失败', true)
      return { ok: false, error: camera && camera.error ? camera.error : '切换摄像头失败' }
    }
    if (!state.joined) {
      for (const track of camera.stream.getTracks()) track.stop()
      return { ok: false }
    }
    const previous = state.localVideoStream
    state.localVideoStream = camera.stream
    state.cameraFacing = camera.facing || 'user'
    await applyLocalCamera()
    switched = camera.stream
    if (previous) {
      for (const track of previous.getTracks()) {
        try {
          track.stop()
        } catch {
          /* already stopped */
        }
      }
    }
    await refreshVideoDevices()
  } finally {
    cameraPending = false
  }
  if (!switched) return { ok: false }
  renderCall()
  renderPresence()
  return { ok: true }
}

function stopLocalMedia() {
  if (state.localStream) {
    for (const track of state.localStream.getTracks()) {
      try {
        track.stop()
      } catch {
        /* already stopped */
      }
    }
    state.localStream = null
  }
  state.cameraOn = false
  stopVideoTracks()
  removeAllPeers()
  state.retryCounts.clear()
  blockedMedia.clear()
  const holder = el('web-call-audio')
  if (holder) holder.replaceChildren()
  renderStage()
}

/** Stop everything locally without telling the server (connection already gone). */
function endLocalCall(message) {
  const wasJoined = state.joined
  state.joined = false
  state.muted = false
  stopLocalMedia()
  state.dismissedCall = ''
  renderCall()
  renderStage()
  renderPresence()
  if (wasJoined && message) showToast(message, true)
}

/** Join the call, asking for the microphone first. */
async function joinCall() {
  if (state.joined) return { ok: true }
  if (!state.selfName) {
    showToast('还在连接中，请稍后再试', true)
    return { ok: false }
  }
  const mic = await acquireMicrophone()
  if (!mic.ok) {
    showToast(mic.error, true)
    return { ok: false, error: mic.error }
  }
  state.localStream = mic.stream
  state.joined = true
  state.muted = false
  state.dismissedCall = ''
  playbackHintShown = false
  const answer = window.tcpchat.chat.callJoin()
  if (!answer || answer.ok !== true) {
    endLocalCall('')
    showToast((answer && answer.error) || '加入通话失败', true)
    return { ok: false }
  }
  reconcilePeers()
  renderCall()
  renderStage()
  renderPresence()
  return { ok: true }
}

/** Leave the call on purpose. */
function leaveCall() {
  if (!state.joined) return
  const answer = window.tcpchat.chat.callLeave()
  state.joined = false
  state.muted = false
  stopLocalMedia()
  renderCall()
  renderStage()
  renderPresence()
  if (answer && answer.ok === false) showToast(answer.error, true)
}

function toggleMute() {
  if (!state.joined) return
  state.muted = !state.muted
  if (state.localStream) {
    for (const track of state.localStream.getAudioTracks()) track.enabled = !state.muted
  }
  window.tcpchat.chat.callMute(state.muted)
  renderCall()
  renderStageBar(state.cameraOn || state.participants.some((member) => member.camera))
}

/* ------------------------------------------------------------------ */
/* Events and wiring                                                  */
/* ------------------------------------------------------------------ */

function onPresence(next) {
  state.presence = Array.isArray(next) ? next : []
  renderPresence()
}

function onRoomChanged() {
  /* A room switch closes the old socket; the call belonged to it. */
  if (state.joined) endLocalCall('已离开房间，通话结束')
  state.participants = []
  state.presence = []
  state.dismissedCall = ''
  renderCall()
  renderStage()
  renderPresence()
}

function onConnection(next) {
  if (state.joined && next && next.connected === false) {
    /* The socket is the call's signalling and membership: without it there is
       no call to keep, even if the audio happens to survive for a moment. */
    endLocalCall('连接已断开，通话结束')
  }
}

/** Remember the signed-in name; presence rows mark "我". */
function refreshSelfName() {
  try {
    window.tcpchat.settings.get().then((settings) => {
      const name = settings && typeof settings.nickname === 'string' ? settings.nickname : ''
      if (name === state.selfName) return
      state.selfName = name
      renderPresence()
      renderCall()
      renderStage()
    }, () => {})
  } catch {
    /* settings stay as they are */
  }
}

/** Wire the call UI. Safe to call once, from the web boot. */
export function installCall() {
  const api = window.tcpchat
  if (!api || !api.chat || typeof api.on !== 'function') return

  api.on('presence', onPresence)
  api.on('call-state', onCallState)
  api.on('call-signal', (payload) => void handleSignal(payload))
  api.on('connection', onConnection)
  api.on('room-changed', onRoomChanged)
  api.on('settings-changed', refreshSelfName)

  el('web-call-join')?.addEventListener('click', () => void joinCall())
  el('web-call-leave')?.addEventListener('click', () => leaveCall())
  el('web-call-mute')?.addEventListener('click', () => toggleMute())
  el('web-call-camera')?.addEventListener('click', () => toggleCamera())
  el('web-call-switch-camera')?.addEventListener('click', () => void switchCamera())
  el('web-call-dismiss')?.addEventListener('click', () => {
    state.dismissedCall = callKey()
    renderCall()
  })

  el('web-video-mute')?.addEventListener('click', () => toggleMute())
  el('web-video-camera')?.addEventListener('click', () => toggleCamera())
  el('web-video-switch-camera')?.addEventListener('click', () => void switchCamera())
  el('web-video-leave')?.addEventListener('click', () => leaveCall())
  el('web-video-minimize')?.addEventListener('click', () => {
    setStageMode(state.stageMode === 'minimized' ? 'inline' : 'minimized')
  })
  el('web-video-fullscreen')?.addEventListener('click', () => {
    setStageMode(state.stageMode === 'fullscreen' ? 'inline' : 'fullscreen')
  })
  /* In the mini window the whole picture is the way back to the inline stage;
     the two bar buttons keep doing their own jobs. */
  el('web-video-stage')?.addEventListener('click', (event) => {
    if (state.stageMode !== 'minimized') return
    if (!(event.target instanceof Element) || event.target.closest('button')) return
    setStageMode('inline')
  })

  /* The browser can leave full screen without our button (Esc, the system
     back gesture, a display change). Drop the in-page expansion with it. */
  document.addEventListener('fullscreenchange', () => {
    const stage = el('web-video-stage')
    if (state.stageMode !== 'fullscreen') return
    if (stage && document.fullscreenElement === stage) return
    state.stageMode = 'inline'
    renderStage()
    announceStageMode()
    el('web-video-fullscreen')?.focus({ preventScroll: true })
  })
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || state.stageMode !== 'fullscreen') return
    /* A settings/confirm dialog or a context menu painted above the stage owns
       the first Escape; it closes on that key, not the video. */
    if (document.querySelector('.modal-mask, .web-gate, .menu')) return
    event.preventDefault()
    event.stopPropagation()
    setStageMode('inline')
    el('web-video-fullscreen')?.focus({ preventScroll: true })
  }, true)

  const keepMiniInPlace = () => updateStageMiniOffset()
  window.addEventListener('resize', keepMiniInPlace)
  window.addEventListener('orientationchange', keepMiniInPlace)
  window.visualViewport?.addEventListener('resize', keepMiniInPlace)
  el('presence-call')?.addEventListener('click', () => {
    if (state.joined) {
      el('web-call')?.scrollIntoView({ block: 'nearest' })
      return
    }
    void joinCall()
  })
  el('btn-call')?.addEventListener('click', () => {
    if (state.joined) return
    void joinCall()
  })

  refreshSelfName()

  /* Plugging in / removing a camera (or a phone's second camera appearing)
     changes whether the switch is offered; the button itself is toggled by the
     next render. */
  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      void refreshVideoDevices().then(() => {
        renderCall()
        renderStage()
      })
    })
  }

  /* The socket's hello may already have been handled before this module was
     wired; read the current snapshot so the first paint is never empty. */
  Promise.resolve(api.chat.presence()).then(onPresence, () => {})
  Promise.resolve(api.chat.callMembers()).then(onCallState, () => {})

  /* Watchdog: a remote stream the browser paused (a refused autoplay the
     gesture retry has not resolved yet, a screen lock, a detached <video> that
     came back paused) is silent or black with no error of its own. playMedia is
     a no-op for media that is already playing, so this is cheap. */
  window.setInterval(resumeCallMedia, 3000)

  window.addEventListener('beforeunload', () => {
    stopLocalMedia()
  })
  renderPresence()
  renderCall()
  renderStage()
}
