/**
 * Background picture: local storage, the plain-theme backdrop, and the crop
 * dialog used to choose which part of a picture becomes the wallpaper.
 *
 * The picture belongs to this device only. It is kept as a data URL in
 * localStorage under the key the old web build used, so a picture saved by an
 * earlier version still loads (its `url`, `path` and `fit` fields are read).
 * New saves store a WebP rendered at the window's aspect ratio, which keeps the
 * wallpaper sharp without keeping the user's multi-megabyte original.
 */

import { h } from './dom.js'
import { showToast } from './overlays.js'

export const BACKGROUND_KEY = 'tcpchat.web.background'
export const BACKGROUND_CHANGED_EVENT = 'tcpchat-background-changed'

/* A data URL is a JS string, and localStorage charges roughly two bytes per
   character. 1.9M characters leaves room for the JSON wrapper and metadata
   inside the usual 5 MiB quota. The encoder steps quality down, then pixels,
   until the picture fits this budget. */
const MAX_DATA_URL_CHARS = 1_900_000
const ZOOM_MIN = 1
const ZOOM_MAX = 4
const ZOOM_STEP = 0.1

let initialized = false
let activeCropper = null

function storage() {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function notifyBackgroundChanged() {
  window.dispatchEvent(new CustomEvent(BACKGROUND_CHANGED_EVENT))
}

/**
 * Read the saved wallpaper, accepting both the current schema and the
 * `{url, path, fit}` record written before backgrounds were removed.
 */
export function getStoredBackground() {
  const store = storage()
  if (!store) return null
  let value = null
  try {
    value = JSON.parse(store.getItem(BACKGROUND_KEY) || 'null')
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const url = typeof value.url === 'string' ? value.url : ''
  if (!url) return null

  const rawName = typeof value.name === 'string' ? value.name : value.path
  const name = typeof rawName === 'string' ? rawName.split(/[\\/]/).pop() || '' : ''
  const positive = (candidate) => {
    const number = Number(candidate)
    return Number.isFinite(number) && number > 0 ? Math.round(number) : 0
  }
  return {
    url,
    name,
    width: positive(value.width),
    height: positive(value.height),
    frameWidth: positive(value.frameWidth),
    frameHeight: positive(value.frameHeight),
    updatedAt: Number(value.updatedAt) || 0,
    legacy: !value.version,
  }
}

function quotaError(error) {
  return (
    error &&
    (error.name === 'QuotaExceededError' ||
      error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      error.code === 22 ||
      error.code === 1014)
  )
}

/**
 * Save a rendered wallpaper and notify the backdrop and the open settings
 * dialog. Replacing a large old picture can fail while both strings exist, so a
 * quota failure first frees the old slot and tries once more; if that still
 * fails the old record is put back.
 */
export function saveStoredBackground(dataUrl, meta = {}) {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) throw new Error('invalid background image')
  const store = storage()
  if (!store) throw new Error('local storage unavailable')
  const record = {
    version: 1,
    url: dataUrl,
    name: String(meta.name || '背景图片'),
    width: Math.round(Number(meta.width) || 0),
    height: Math.round(Number(meta.height) || 0),
    frameWidth: Math.round(Number(meta.frameWidth) || 0),
    frameHeight: Math.round(Number(meta.frameHeight) || 0),
    updatedAt: Date.now(),
  }
  const serialized = JSON.stringify(record)
  const previous = store.getItem(BACKGROUND_KEY)
  try {
    store.setItem(BACKGROUND_KEY, serialized)
  } catch (error) {
    if (!quotaError(error)) throw error
    try {
      store.removeItem(BACKGROUND_KEY)
      store.setItem(BACKGROUND_KEY, serialized)
    } catch (retryError) {
      if (previous !== null) {
        try {
          store.setItem(BACKGROUND_KEY, previous)
        } catch {
          /* The old value no longer fits either; the new one was not saved. */
        }
      }
      throw retryError
    }
  }
  notifyBackgroundChanged()
  return record
}

export function clearStoredBackground() {
  const store = storage()
  try {
    store?.removeItem(BACKGROUND_KEY)
  } catch {
    /* a storage-disabled browser simply has nothing to clear */
  }
  notifyBackgroundChanged()
}

/**
 * Paint the saved picture behind #app. It is shown only when the plain theme is
 * active: under liquid glass #app is a tint over the native panel, and the
 * picture would appear behind the desktop mirror instead.
 */
export function applyPlainBackground() {
  const layer = document.getElementById('plain-bg')
  const image = document.getElementById('plain-bg-img')
  if (!layer || !image) return

  const stored = getStoredBackground()
  const show = Boolean(stored?.url) && document.body.dataset.glass !== 'on'
  if (!show) {
    image.removeAttribute('src')
    layer.hidden = true
    document.body.dataset.plainBg = ''
    return
  }

  image.draggable = false
  if (image.getAttribute('src') !== stored.url) {
    image.onerror = () => {
      if (image.getAttribute('src') !== stored.url) return
      layer.hidden = true
      document.body.dataset.plainBg = ''
    }
    image.src = stored.url
  }
  layer.hidden = false
  document.body.dataset.plainBg = 'on'
}

/** Register once at boot: apply now, on local changes, and across tabs. */
export function initBackground() {
  if (initialized) return
  initialized = true

  window.addEventListener(BACKGROUND_CHANGED_EVENT, applyPlainBackground)
  window.addEventListener('storage', (event) => {
    if (event.key !== BACKGROUND_KEY && event.key !== null) return
    applyPlainBackground()
    /* Let the settings preview follow a change made in another tab too. */
    notifyBackgroundChanged()
  })

  const layer = document.getElementById('plain-bg')
  if (layer) {
    layer.addEventListener('contextmenu', (event) => event.preventDefault())
    layer.addEventListener('dragstart', (event) => event.preventDefault())
  }
  applyPlainBackground()
}

export function isBackgroundCropperOpen() {
  return Boolean(activeCropper)
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('image could not be decoded'))
    image.src = src
  })
}

/** Output pixels for a viewport: crisp on HiDPI, capped for memory and storage. */
function outputFor(viewportWidth, viewportHeight, dpr) {
  const ratio = Math.max(1, Number(dpr) || 1)
  const scale = Math.min(
    ratio,
    2,
    3200 / Math.max(viewportWidth, viewportHeight),
    Math.sqrt(5_500_000 / (viewportWidth * viewportHeight)),
  )
  return {
    width: Math.max(1, Math.round(viewportWidth * scale)),
    height: Math.max(1, Math.round(viewportHeight * scale)),
  }
}

/**
 * Encode the cropped canvas as WebP, lowering quality and then pixel size until
 * the data URL can live inside the localStorage budget. Returns the actual
 * dimensions so the settings preview can report what was stored.
 */
function encodeCanvas(source, maxChars) {
  let canvas = source
  let width = source.width
  let height = source.height
  let last = { dataUrl: source.toDataURL('image/webp', 0.8), width, height }

  for (let scalePass = 0; scalePass < 6; scalePass++) {
    for (const quality of [0.88, 0.78, 0.68, 0.58, 0.5]) {
      let dataUrl = canvas.toDataURL('image/webp', quality)
      if (!dataUrl.startsWith('data:image/webp')) {
        /* A browser without a WebP encoder still gets a usable JPEG. Alpha is
           flattened onto white because JPEG has no alpha channel. */
        const flat = document.createElement('canvas')
        flat.width = width
        flat.height = height
        const context = flat.getContext('2d')
        context.fillStyle = '#ffffff'
        context.fillRect(0, 0, width, height)
        context.drawImage(canvas, 0, 0)
        dataUrl = flat.toDataURL('image/jpeg', quality)
      }
      last = { dataUrl, width, height }
      if (dataUrl.length <= maxChars) return last
    }
    width = Math.max(1, Math.round(width * 0.8))
    height = Math.max(1, Math.round(height * 0.8))
    const smaller = document.createElement('canvas')
    smaller.width = width
    smaller.height = height
    const context = smaller.getContext('2d')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(canvas, 0, 0, width, height)
    canvas = smaller
  }
  return last
}

/**
 * Open the crop dialog for one image file. Resolves true after the rendered
 * wallpaper has been saved, or false when the dialog was cancelled.
 */
export async function openBackgroundCropper(file) {
  if (activeCropper) activeCropper.cancel()
  if (!(file instanceof Blob)) {
    showToast('请选择图片文件', true)
    return false
  }
  if (file.type && !file.type.startsWith('image/')) {
    showToast('请选择图片文件', true)
    return false
  }

  const objectUrl = URL.createObjectURL(file)
  let image = null
  try {
    image = await loadImage(objectUrl)
  } catch {
    URL.revokeObjectURL(objectUrl)
    showToast('图片无法读取，请换一张图片重试', true)
    return false
  }
  if (!image.naturalWidth || !image.naturalHeight) {
    URL.revokeObjectURL(objectUrl)
    showToast('图片无法读取，请换一张图片重试', true)
    return false
  }

  return new Promise((resolve) => {
    const imageWidth = image.naturalWidth
    const imageHeight = image.naturalHeight
    let viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1)
    let viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1)
    let output = outputFor(viewportWidth, viewportHeight, window.devicePixelRatio)

    let stageWidth = 1
    let stageHeight = 1
    let baseScale = 1
    let zoom = 1
    let offsetX = 0
    let offsetY = 0
    let pointer = null
    let saving = false
    let closed = false
    const previousFocus = document.activeElement

    const resolutionText = h('div', {
      class: 'bg-crop-sub',
      id: 'bg-crop-resolution',
      text: `当前窗口 ${viewportWidth} × ${viewportHeight}`,
    })
    const badge = h('div', {
      class: 'bg-crop-badge',
      id: 'bg-crop-badge',
      text: `${viewportWidth} × ${viewportHeight}`,
    })
    image.id = 'bg-crop-img'
    image.className = 'bg-crop-image'
    image.alt = ''
    image.draggable = false
    image.addEventListener('dragstart', (event) => event.preventDefault())

    const grid = h('div', { class: 'bg-crop-grid', 'aria-hidden': 'true' }, [
      h('span', { class: 'bg-crop-grid-v v1' }),
      h('span', { class: 'bg-crop-grid-v v2' }),
      h('span', { class: 'bg-crop-grid-h h1' }),
      h('span', { class: 'bg-crop-grid-h h2' }),
    ])
    const stage = h(
      'div',
      {
        class: 'bg-crop-stage',
        id: 'bg-crop-stage',
        tabindex: '0',
        role: 'group',
        'aria-label': '背景取景框：拖动或方向键选择范围，滚轮或加减键调整大小',
      },
      [image, grid, badge],
    )
    const host = h('div', { class: 'bg-crop-host', id: 'bg-crop-host' }, [stage])

    const zoomOut = h('button', {
      class: 'bg-crop-step',
      id: 'bg-crop-zoom-out',
      type: 'button',
      'aria-label': '缩小背景',
      title: '缩小 (-)',
      text: '−',
    })
    const zoomIn = h('button', {
      class: 'bg-crop-step',
      id: 'bg-crop-zoom-in',
      type: 'button',
      'aria-label': '放大背景',
      title: '放大 (+)',
      text: '+',
    })
    const zoomRange = h('input', {
      class: 'slider bg-crop-slider',
      id: 'bg-crop-zoom',
      type: 'range',
      min: String(ZOOM_MIN),
      max: String(ZOOM_MAX),
      step: '0.01',
      value: '1',
      'aria-label': '背景大小',
    })
    const zoomLabel = h('output', {
      class: 'bg-crop-zoom-label',
      id: 'bg-crop-zoom-label',
      for: 'bg-crop-zoom',
      text: '100%',
    })
    const resetButton = h('button', {
      class: 'bg-crop-reset',
      id: 'bg-crop-reset',
      type: 'button',
      text: '重置',
    })
    const outputText = h('span', {
      id: 'bg-crop-output',
      text: `输出 ${output.width} × ${output.height} 像素`,
    })
    const regionText = h('span', {
      id: 'bg-crop-region',
      text: `取景范围 ${imageWidth} × ${imageHeight} 像素`,
    })
    const confirmButton = h('button', {
      class: 'btn btn-primary',
      id: 'bg-crop-confirm',
      type: 'button',
      text: '使用这张背景',
    })
    const cancelButton = h('button', {
      class: 'btn',
      id: 'bg-crop-cancel',
      type: 'button',
      text: '取消',
    })
    const closeButton = h('button', {
      class: 'btn btn-ghost btn-icon bg-crop-close',
      id: 'bg-crop-close',
      type: 'button',
      title: '取消',
      'aria-label': '取消并关闭取景框',
      text: '✕',
    })

    const dialog = h('div', { class: 'bg-crop', id: 'bg-crop-dialog' }, [
      h('div', { class: 'bg-crop-head' }, [
        h('div', { class: 'bg-crop-heading' }, [
          h('div', { class: 'bg-crop-title', id: 'bg-crop-title', text: '选择背景范围' }),
          resolutionText,
        ]),
        closeButton,
      ]),
      h('div', { class: 'bg-crop-main' }, [
        host,
        h('div', { class: 'bg-crop-meta' }, [outputText, regionText]),
        h('div', { class: 'bg-crop-zoom-row' }, [
          h('span', { class: 'bg-crop-control-label', text: '大小' }),
          zoomOut,
          zoomRange,
          zoomIn,
          zoomLabel,
          resetButton,
        ]),
        h('div', {
          class: 'bg-crop-hint',
          text: '拖动图片选择范围，滚轮或滑块调整大小。图片始终铺满取景框，确认后立即作为背景使用。',
        }),
      ]),
      h('div', { class: 'bg-crop-foot' }, [
        h('span', { class: 'bg-crop-foot-note', text: '取景框与当前窗口分辨率相同' }),
        h('div', { class: 'bg-crop-actions' }, [cancelButton, confirmButton]),
      ]),
    ])
    const mask = h(
      'div',
      {
        class: 'bg-crop-mask',
        id: 'bg-crop-mask',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'bg-crop-title',
      },
      [dialog],
    )

    function maxOffsets() {
      const drawWidth = imageWidth * baseScale * zoom
      const drawHeight = imageHeight * baseScale * zoom
      return {
        x: Math.max(0, (drawWidth - stageWidth) / 2),
        y: Math.max(0, (drawHeight - stageHeight) / 2),
      }
    }

    function clampOffset() {
      const limit = maxOffsets()
      offsetX = Math.min(limit.x, Math.max(-limit.x, offsetX))
      offsetY = Math.min(limit.y, Math.max(-limit.y, offsetY))
    }

    function render() {
      const drawWidth = imageWidth * baseScale * zoom
      const drawHeight = imageHeight * baseScale * zoom
      image.style.width = `${drawWidth}px`
      image.style.height = `${drawHeight}px`
      image.style.left = `${(stageWidth - drawWidth) / 2 + offsetX}px`
      image.style.top = `${(stageHeight - drawHeight) / 2 + offsetY}px`

      zoomRange.value = String(zoom)
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`
      const cropWidth = Math.round(stageWidth / (baseScale * zoom))
      const cropHeight = Math.round(stageHeight / (baseScale * zoom))
      regionText.textContent = `取景范围 ${cropWidth} × ${cropHeight} 像素`
    }

    function fitStage() {
      if (closed) return
      const hostWidth = host.clientWidth
      const hostHeight = host.clientHeight
      if (!hostWidth || !hostHeight) return
      const ratio = viewportWidth / viewportHeight
      let width = Math.min(hostWidth, hostHeight * ratio)
      let height = width / ratio
      width = Math.max(1, width)
      height = Math.max(1, height)

      const previousWidth = stageWidth
      const previousHeight = stageHeight
      stage.style.width = `${width}px`
      stage.style.height = `${height}px`
      const rect = stage.getBoundingClientRect()
      stageWidth = Math.max(1, rect.width)
      stageHeight = Math.max(1, rect.height)
      if (previousWidth > 1 && previousHeight > 1 && (width !== previousWidth || height !== previousHeight)) {
        offsetX *= stageWidth / previousWidth
        offsetY *= stageHeight / previousHeight
      }
      baseScale = Math.max(stageWidth / imageWidth, stageHeight / imageHeight)
      clampOffset()
      render()
    }

    function updateViewport() {
      const nextWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1)
      const nextHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1)
      if (nextWidth === viewportWidth && nextHeight === viewportHeight) {
        fitStage()
        return
      }
      viewportWidth = nextWidth
      viewportHeight = nextHeight
      output = outputFor(viewportWidth, viewportHeight, window.devicePixelRatio)
      resolutionText.textContent = `当前窗口 ${viewportWidth} × ${viewportHeight}`
      badge.textContent = `${viewportWidth} × ${viewportHeight}`
      outputText.textContent = `输出 ${output.width} × ${output.height} 像素`
      fitStage()
    }

    function setZoom(next, anchorX = null, anchorY = null) {
      const value = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(next) || ZOOM_MIN))
      if (Math.abs(value - zoom) < 0.0001) return
      if (anchorX === null || anchorY === null) {
        offsetX *= value / zoom
        offsetY *= value / zoom
      } else {
        const rect = stage.getBoundingClientRect()
        const pointX = anchorX - (rect.left + rect.width / 2)
        const pointY = anchorY - (rect.top + rect.height / 2)
        const ratio = value / zoom
        offsetX = pointX - (pointX - offsetX) * ratio
        offsetY = pointY - (pointY - offsetY) * ratio
      }
      zoom = value
      clampOffset()
      render()
    }

    function resetView() {
      zoom = 1
      offsetX = 0
      offsetY = 0
      render()
    }

    function drawSelection() {
      const scale = baseScale * zoom
      const cropWidth = stageWidth / scale
      const cropHeight = stageHeight / scale
      const rawX = imageWidth / 2 - offsetX / scale - cropWidth / 2
      const rawY = imageHeight / 2 - offsetY / scale - cropHeight / 2
      const sourceX = Math.min(Math.max(0, rawX), Math.max(0, imageWidth - cropWidth))
      const sourceY = Math.min(Math.max(0, rawY), Math.max(0, imageHeight - cropHeight))
      const canvas = document.createElement('canvas')
      canvas.width = output.width
      canvas.height = output.height
      const context = canvas.getContext('2d')
      context.imageSmoothingEnabled = true
      context.imageSmoothingQuality = 'high'
      context.drawImage(
        image,
        sourceX,
        sourceY,
        cropWidth,
        cropHeight,
        0,
        0,
        output.width,
        output.height,
      )
      return canvas
    }

    async function confirmCrop() {
      if (saving || closed) return
      saving = true
      confirmButton.disabled = true
      confirmButton.textContent = '正在生成…'
      try {
        let maxChars = MAX_DATA_URL_CHARS
        let saved = null
        for (let attempt = 0; attempt < 3 && !saved; attempt++) {
          const canvas = drawSelection()
          const encoded = encodeCanvas(canvas, maxChars)
          try {
            saved = saveStoredBackground(encoded.dataUrl, {
              name: file.name || '背景图片',
              width: encoded.width,
              height: encoded.height,
              frameWidth: viewportWidth,
              frameHeight: viewportHeight,
            })
          } catch (error) {
            if (!quotaError(error) || attempt === 2) throw error
            maxChars = Math.floor(maxChars * 0.55)
          }
        }
        if (!saved) throw new Error('background could not be stored')
        showToast('背景已保存')
        close(true)
      } catch (error) {
        saving = false
        confirmButton.disabled = false
        confirmButton.textContent = '使用这张背景'
        showToast(
          quotaError(error)
            ? '背景保存失败：图片过大，浏览器本地存储空间不足'
            : '背景保存失败，请检查浏览器是否允许本地存储',
          true,
        )
      }
    }

    function onGlobalKey(event) {
      if (closed) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        close(false)
        return
      }
      /* Keep Ctrl+F / zoom shortcuts from reaching the app behind the dialog. */
      if ((event.ctrlKey || event.metaKey) && ['f', 'F', '=', '+', '-', '_', '0'].includes(event.key)) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }

    function onResize() {
      updateViewport()
    }

    function close(saved) {
      if (closed) return
      closed = true
      window.removeEventListener('keydown', onGlobalKey, true)
      window.removeEventListener('resize', onResize)
      if (pointer) {
        try {
          stage.releasePointerCapture(pointer.id)
        } catch {
          /* capture may already be gone */
        }
        pointer = null
      }
      mask.remove()
      restoreInert()
      URL.revokeObjectURL(objectUrl)
      if (activeCropper?.close === close) activeCropper = null
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true })
      }
      resolve(Boolean(saved))
    }

    let inerted = []
    function makeBackgroundInert() {
      if (!('inert' in HTMLElement.prototype)) return
      inerted = []
      for (const element of [...document.body.children]) {
        if (!(element instanceof HTMLElement)) continue
        if (element === mask || element.classList.contains('toasts')) continue
        inerted.push([element, element.inert])
        element.inert = true
      }
    }
    function restoreInert() {
      for (const [element, wasInert] of inerted) element.inert = wasInert
      inerted = []
    }

    stage.addEventListener('pointerdown', (event) => {
      if (saving || closed) return
      if (event.pointerType === 'mouse' && event.button !== 0) return
      if (pointer) return
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, offsetX, offsetY }
      try {
        stage.setPointerCapture(event.pointerId)
      } catch {
        /* pointer capture is a hint; dragging still works while over the stage */
      }
      stage.focus({ preventScroll: true })
      stage.classList.add('is-dragging')
      event.preventDefault()
    })
    stage.addEventListener('pointermove', (event) => {
      if (!pointer || pointer.id !== event.pointerId || saving) return
      offsetX = pointer.offsetX + (event.clientX - pointer.x)
      offsetY = pointer.offsetY + (event.clientY - pointer.y)
      clampOffset()
      render()
      event.preventDefault()
    })
    const endDrag = (event) => {
      if (!pointer || pointer.id !== event.pointerId) return
      const id = pointer.id
      pointer = null
      stage.classList.remove('is-dragging')
      try {
        if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id)
      } catch {
        /* ignore */
      }
    }
    stage.addEventListener('pointerup', endDrag)
    stage.addEventListener('pointercancel', endDrag)
    stage.addEventListener('lostpointercapture', endDrag)
    stage.addEventListener(
      'wheel',
      (event) => {
        if (saving || closed) return
        event.preventDefault()
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1
        const factor = Math.exp(-event.deltaY * unit * 0.0015)
        setZoom(zoom * Math.min(1.12, Math.max(0.88, factor)), event.clientX, event.clientY)
      },
      { passive: false },
    )
    stage.addEventListener('dblclick', (event) => {
      if (saving || closed) return
      if (zoom > 1.01) resetView()
      else setZoom(2, event.clientX, event.clientY)
    })
    stage.addEventListener('keydown', (event) => {
      if (saving || closed) return
      const pan = event.shiftKey ? 60 : 20
      let handled = true
      if (event.key === 'ArrowLeft') offsetX += pan
      else if (event.key === 'ArrowRight') offsetX -= pan
      else if (event.key === 'ArrowUp') offsetY += pan
      else if (event.key === 'ArrowDown') offsetY -= pan
      else if (event.key === '+' || event.key === '=') setZoom(zoom + ZOOM_STEP)
      else if (event.key === '-' || event.key === '_') setZoom(zoom - ZOOM_STEP)
      else if (event.key === '0') resetView()
      else handled = false
      if (!handled) return
      event.preventDefault()
      if (event.key.startsWith('Arrow')) {
        clampOffset()
        render()
      }
    })

    zoomRange.addEventListener('input', () => setZoom(Number(zoomRange.value)))
    zoomOut.addEventListener('click', () => setZoom(zoom - ZOOM_STEP))
    zoomIn.addEventListener('click', () => setZoom(zoom + ZOOM_STEP))
    resetButton.addEventListener('click', resetView)
    confirmButton.addEventListener('click', () => void confirmCrop())
    cancelButton.addEventListener('click', () => close(false))
    closeButton.addEventListener('click', () => close(false))
    mask.addEventListener('pointerdown', (event) => {
      if (event.target === mask && event.button === 0) close(false)
    })
    mask.addEventListener('contextmenu', (event) => event.preventDefault())

    activeCropper = { cancel: () => close(false), close }
    window.addEventListener('keydown', onGlobalKey, true)
    window.addEventListener('resize', onResize)
    document.body.append(mask)
    makeBackgroundInert()
    fitStage()
    requestAnimationFrame(() => {
      if (!closed) fitStage()
    })
    stage.focus({ preventScroll: true })
  })
}
