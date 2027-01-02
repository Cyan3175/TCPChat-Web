/**
 * Settings dialog.
 *
 * Field set and semantics mirror the C# build's settings, including the
 * ordered password list where a blank entry means "send in the clear" while the
 * remaining passwords still take part in decryption.
 */

import { $, h, clear, show, clamp } from './dom.js'
import { showToast, confirmDialog } from './overlays.js'
import {
  BACKGROUND_CHANGED_EVENT,
  clearStoredBackground,
  getStoredBackground,
  isBackgroundCropperOpen,
  openBackgroundCropper,
} from './background.js'

let current = null
let pickers = {}
let onChange = async () => {}

/*
 * The same dialog serves the desktop window and the web client, but the web one
 * has no native panel to composite, nothing to poll (the socket pushes), no local
 * data directory and no log file. Those parts are left out there rather than shown
 * dead: the platform is the one capability answer the shim can give synchronously.
 */
const IS_WEB = globalThis.window?.tcpchat?.app?.platform === 'web'

export function configureSettings(handlers) {
  onChange = handlers.onChange ?? onChange
}

/** Windows families offered when the browser cannot enumerate installed fonts. */
const FALLBACK_FONTS = [
  'Microsoft YaHei',
  'Microsoft YaHei UI',
  'SimSun',
  'SimHei',
  'KaiTi',
  'FangSong',
  'DengXian',
  'Segoe UI',
  'Consolas',
  'JetBrains Mono',
  'Cascadia Mono',
  'Source Han Sans SC',
  'Noto Sans SC',
]

/**
 * Common families for the current OS when Chromium's Local Font Access API is
 * unavailable (Safari, Firefox, iOS/Android WebViews) or permission is denied.
 * Every browser can still type any family name freely; these lists make the
 * dropdown useful outside Windows instead of offering only Windows fonts that
 * silently fall back to the default face.
 */
const PLATFORM_FONTS = {
  windows: FALLBACK_FONTS,
  macos: [
    ['PingFang SC', '苹方'],
    ['PingFang TC', '苹方（繁体）'],
    ['Hiragino Sans GB', '冬青黑体'],
    ['Heiti SC', '黑体'],
    ['Songti SC', '宋体'],
    ['Kaiti SC', '楷体'],
    ['Yuanti SC', '圆体'],
    ['STHeiti', '华文黑体'],
    ['STSong', '华文宋体'],
    ['STKaiti', '华文楷体'],
    ['Helvetica Neue', ''],
    ['Helvetica', ''],
    ['Arial', ''],
    ['Times New Roman', ''],
    ['Georgia', ''],
    ['Courier New', ''],
    ['Menlo', ''],
    ['Monaco', ''],
  ],
  ios: [
    ['PingFang SC', '苹方'],
    ['PingFang TC', '苹方（繁体）'],
    ['Hiragino Sans GB', '冬青黑体'],
    ['Heiti SC', '黑体'],
    ['Songti SC', '宋体'],
    ['Kaiti SC', '楷体'],
    ['Yuanti SC', '圆体'],
    ['Arial', ''],
    ['Helvetica Neue', ''],
    ['Times New Roman', ''],
    ['Georgia', ''],
    ['Courier New', ''],
  ],
  linux: [
    ['Noto Sans SC', '思源黑体'],
    ['Noto Sans CJK SC', '思源黑体'],
    ['Source Han Sans SC', '思源黑体'],
    ['Noto Serif SC', '思源宋体'],
    ['Noto Serif CJK SC', '思源宋体'],
    ['WenQuanYi Micro Hei', '文泉驿微米黑'],
    ['WenQuanYi Zen Hei', '文泉驿正黑'],
    ['Droid Sans Fallback', ''],
    ['AR PL UMing CN', '文鼎明体'],
    ['AR PL UKai CN', '文鼎楷体'],
    ['DejaVu Sans', ''],
    ['Liberation Sans', ''],
    ['Ubuntu', ''],
    ['Cantarell', ''],
    ['FreeSans', ''],
    ['Noto Sans', ''],
    ['Noto Serif', ''],
    ['DejaVu Sans Mono', ''],
    ['Liberation Mono', ''],
    ['Ubuntu Mono', ''],
    ['Noto Sans Mono', ''],
  ],
  android: [
    ['Roboto', ''],
    ['Noto Sans CJK SC', '思源黑体'],
    ['Noto Sans SC', '思源黑体'],
    ['Noto Serif CJK SC', '思源宋体'],
    ['Noto Serif SC', '思源宋体'],
    ['Droid Sans Fallback', ''],
    ['Noto Sans', ''],
    ['Noto Sans Mono', ''],
    ['Droid Sans Mono', ''],
  ],
  chromeos: [
    ['Roboto', ''],
    ['Noto Sans SC', '思源黑体'],
    ['Noto Sans CJK SC', '思源黑体'],
    ['Noto Serif SC', '思源宋体'],
    ['Noto Serif CJK SC', '思源宋体'],
    ['DejaVu Sans', ''],
    ['Arimo', ''],
    ['Tinos', ''],
    ['Cousine', ''],
  ],
  other: [
    ['Arial', ''],
    ['Helvetica Neue', ''],
    ['Times New Roman', ''],
    ['Georgia', ''],
    ['Courier New', ''],
    ['Verdana', ''],
    ['Tahoma', ''],
    ['Noto Sans SC', '思源黑体'],
    ['Noto Sans CJK SC', '思源黑体'],
    ['Source Han Sans SC', '思源黑体'],
    ['PingFang SC', '苹方'],
    ['Microsoft YaHei', '微软雅黑'],
    ['DejaVu Sans', ''],
    ['Liberation Sans', ''],
    ['Roboto', ''],
    ['Ubuntu', ''],
    ['Noto Sans', ''],
  ],
}

/** Font-name examples used in the field's hint on each platform. */
const FONT_EXAMPLES = {
  windows: 'Microsoft YaHei、SimSun',
  macos: 'PingFang SC、Songti SC',
  ios: 'PingFang SC、Songti SC',
  linux: 'Noto Sans SC、DejaVu Sans',
  android: 'Roboto、Noto Sans SC',
  chromeos: 'Roboto、Noto Sans SC',
  other: 'Arial、Noto Sans SC',
}

/**
 * Which family list fits this device. iPadOS can report MacIntel, so a Mac with
 * touch points is treated as iOS; Android and ChromeOS identify themselves in
 * the user agent before the generic Linux check.
 */
function detectFontPlatform() {
  try {
    const nav = globalThis.navigator || {}
    const ua = String(nav.userAgent || '')
    const platform = String(nav.platform || '')
    const touch = Number(nav.maxTouchPoints) || 0
    if (/Android/i.test(ua)) return 'android'
    if (/iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(platform) && touch > 1)) return 'ios'
    if (/CrOS/i.test(ua)) return 'chromeos'
    if (/Mac/i.test(platform) || /Mac OS X/i.test(ua)) return 'macos'
    if (/Linux/i.test(platform) || /Linux/i.test(ua)) return 'linux'
    if (/Win/i.test(platform) || /Windows/i.test(ua)) return 'windows'
    return 'other'
  } catch {
    return 'other'
  }
}

/** Ask Chromium for the installed font families; [] when unavailable. */
async function queryFontFamilies() {
  try {
    if (typeof window.queryLocalFonts !== 'function') return []
    const fonts = await window.queryLocalFonts()
    return [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

function field(label, control, hint) {
  return h('label', { class: 'field' }, [
    h('div', { class: 'field-label', text: label }),
    control,
    hint ? h('div', { class: 'caption', text: hint }) : null,
  ])
}

function textInput(id, value, extra = {}) {
  return h('input', {
    class: 'input',
    id,
    type: 'text',
    value: value ?? '',
    autocomplete: 'off',
    spellcheck: 'false',
    ...extra,
  })
}

function numberInput(id, value, min, max, step = 1) {
  return h('input', {
    class: 'input',
    id,
    type: 'number',
    value: String(value ?? ''),
    min: String(min),
    max: String(max),
    step: String(step),
  })
}

function switchRow(id, checked, label) {
  return h('label', { class: 'switch' }, [
    h('input', { type: 'checkbox', id, checked: checked === true }),
    h('span', { class: 'switch-track' }),
    h('span', { text: label }),
  ])
}

function buildDialog(state) {
  const body = h('div', { class: 'modal-body' })
  const fontPlatform = detectFontPlatform()

  /*
   * ---- connection (desktop only) ----
   *
   * The web build has nothing to connect to beyond the page itself and no local
   * folder: the account name is the identity the server stamps on every message,
   * so an editable nickname here can only desync "my message" detection, and the
   * 测试连接 button just checks the room this page already talks to. The whole
   * group is a desktop leftover and is not rendered on the web.
   */
  if (!IS_WEB) {
    body.append(
      h('div', { class: 'settings-group' }, [
        h('div', { class: 'settings-group-title', text: '连接' }),
        /*
         * The address, the password and the chat folder are not shown.
         *
         * There is one service, one password and one folder now — the WebDAV host
         * they used to be a choice against is gone — so three editable boxes only
         * offered ways to break a working install. They keep their values; the
         * folder and address are shown read-only by the status bar, which is where
         * you would look to confirm what you are connected to anyway.
         */
        field('昵称', textInput('set-nickname', state.nickname), '显示在消息上，仅作为身份标识'),
        h('div', { class: 'settings-row' }, [
          h('button', { class: 'btn', id: 'set-test', type: 'button', text: '测试连接' }),
          h('span', { class: 'caption', id: 'set-test-result', text: '' }),
        ]),
      ]),
    )
  }

  // ---- sync ----
  body.append(
    h('div', { class: 'settings-group' }, [
      h('div', { class: 'settings-group-title', text: '同步' }),
      /* No polling on the web: the socket pushes, so the interval has nothing to
         govern and the only honest control is no control. */
      ...(IS_WEB
        ? []
        : [
            field(
              '同步周期（秒）',
              numberInput('set-poll', state.pollSeconds, 1, 120),
              '1–120 秒，改完立即生效。填 1 就是实时——服务没有推送通道，轮询到秒级已经是它能让的最快速度。',
            ),
          ]),
      field(
        '历史天数',
        numberInput('set-history', state.historyDays, 1, 365),
        '1–365 天，只加载最近这么多天的消息',
      ),
      switchRow('set-autoscroll', state.autoScroll, '新消息自动滚动到底部'),
      switchRow(
        'set-notify',
        state.notifyOnMessage !== false,
        '新消息弹通知（只在窗口不在前面时）',
      ),
      /* Desktop-only: a browser has no autostart or tray to put this window in. */
      ...(IS_WEB
        ? []
        : [
            switchRow(
              'set-launch',
              state.launchAtLogin === true,
              '开机时自动启动（直接进托盘，不弹窗口）',
            ),
          ]),
    ]),
  )

  // ---- appearance ----
  const fontInput = h('input', {
    class: 'font-picker-input',
    id: 'set-font',
    type: 'text',
    value: state.fontFamily ?? '',
    placeholder: '留空 = 系统默认字体',
    autocomplete: 'off',
    spellcheck: 'false',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-controls': 'font-list',
  })
  const fontList = h('div', {
    class: 'font-picker-list',
    id: 'font-list',
    role: 'listbox',
    'aria-label': '界面字体',
    hidden: true,
  })
  const fontArrow = h('span', { class: 'font-picker-arrow', 'aria-hidden': 'true' })
  const fontPickerWrap = h('div', { class: 'select font-picker', id: 'set-font-picker' }, [
    fontInput,
    fontArrow,
    fontList,
  ])

  const fontPreview = h('div', {
    class: 'font-preview',
    id: 'set-font-preview',
    text: '中文示例 Aa Bb 0123 — The quick brown fox',
  })
  const applyPreview = () => {
    const family = fontInput.value.trim()
    fontPreview.style.fontFamily = family
      ? `"${family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}", var(--dsw-font-family-fallback)`
      : 'var(--dsw-font-family)'
  }
  fontInput.addEventListener('input', applyPreview)

  /*
   * Editable font combobox.
   *
   * The old text input + <datalist> relied on Chromium's datalist popup, which
   * has no reliable arrow and sometimes refuses to open at all. This wrapper
   * keeps the free-text input (so a font name can still be typed) but paints its
   * own triangle and opens a real in-dialog list on every focus/click. The
   * fallback families are present from the first frame; installed fonts are
   * merged in asynchronously and re-render the open list when they arrive.
   */
  const fontOptions = []
  const fontKeys = new Set()
  const addFontOption = (family, note = '') => {
    const value = String(family ?? '').trim()
    if (value === '') return false
    const key = value.toLowerCase()
    if (fontKeys.has(key)) return false
    fontKeys.add(key)
    fontOptions.push({ value, note })
    return true
  }
  for (const entry of PLATFORM_FONTS[fontPlatform] || PLATFORM_FONTS.other) {
    if (Array.isArray(entry)) addFontOption(entry[0], entry[1] || '')
    else addFontOption(entry)
  }
  if (state.fontFamily) addFontOption(state.fontFamily)

  let fontListOpen = false
  let fontFilter = ''
  let fontActive = 0
  let fontVisible = []
  let suppressFontOpen = false
  let fontScroller = null
  const onFontScroll = () => closeFontList()

  const onFontOutside = (event) => {
    if (!fontPickerWrap.contains(event.target)) closeFontList()
  }

  function closeFontList() {
    if (!fontListOpen) return false
    fontListOpen = false
    fontList.hidden = true
    fontPickerWrap.classList.remove('is-open')
    fontInput.setAttribute('aria-expanded', 'false')
    fontInput.removeAttribute('aria-activedescendant')
    document.removeEventListener('pointerdown', onFontOutside, true)
    if (fontScroller) {
      fontScroller.removeEventListener('scroll', onFontScroll)
      fontScroller = null
    }
    window.removeEventListener('resize', onFontScroll)
    return true
  }

  function renderFontList(selectCurrent = false) {
    if (!fontListOpen) return
    const value = fontInput.value.trim()
    const current = value.toLowerCase()
    const items = []
    if (fontFilter === '') items.push({ value: '', label: '系统默认（留空）', note: '' })
    for (const option of fontOptions) {
      if (fontFilter === '' || option.value.toLowerCase().includes(fontFilter)) {
        items.push({ value: option.value, label: option.value, note: option.note })
      }
    }
    if (fontFilter !== '' && !fontOptions.some((option) => option.value.toLowerCase() === current)) {
      items.unshift({ value, label: value, note: '自定义字体' })
    }
    if (selectCurrent) {
      const selected = items.findIndex((item) => item.value.toLowerCase() === current)
      fontActive = selected >= 0 ? selected : 0
    }
    if (fontActive >= items.length) fontActive = Math.max(0, items.length - 1)
    fontVisible = items
    fontList.textContent = ''
    items.forEach((item, index) => {
      const selected = item.value.toLowerCase() === current
      const row = h(
        'div',
        {
          class:
            'font-picker-option' +
            (index === fontActive ? ' is-active' : '') +
            (selected ? ' is-selected' : ''),
          id: 'font-option-' + index,
          role: 'option',
          'aria-selected': selected ? 'true' : 'false',
        },
        [
          h('span', { class: 'font-picker-option-name', text: item.label }),
          item.note ? h('span', { class: 'font-picker-option-note', text: item.note }) : null,
        ],
      )
      row.addEventListener('mousedown', (event) => event.preventDefault())
      row.addEventListener('click', (event) => {
        /* The picker sits inside a <label class="field">; without this the
           label activation would click/focus the input after the choice and
           immediately reopen the list. */
        event.preventDefault()
        event.stopPropagation()
        chooseFont(item.value)
      })
      fontList.append(row)
    })
    if (items.length === 0) {
      fontList.append(h('div', { class: 'font-picker-empty', text: '没有匹配的字体' }))
      fontInput.removeAttribute('aria-activedescendant')
    } else {
      fontInput.setAttribute('aria-activedescendant', 'font-option-' + fontActive)
      const activeEl = fontList.querySelector('.is-active')
      if (activeEl) {
        const top = activeEl.offsetTop
        const bottom = top + activeEl.offsetHeight
        if (top < fontList.scrollTop) fontList.scrollTop = top
        else if (bottom > fontList.scrollTop + fontList.clientHeight) {
          fontList.scrollTop = bottom - fontList.clientHeight
        }
      }
    }
  }

  /*
   * Keep the list inside the modal body's scroll viewport: open downward when
   * there is room, otherwise flip above the field and cap its height to the
   * available side. Without this the modal body clips a long list near the
   * bottom of the dialog.
   */
  function positionFontList() {
    const scroller = fontPickerWrap.closest('.modal-body')
    const bounds = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight }
    const rect = fontPickerWrap.getBoundingClientRect()
    const below = bounds.bottom - rect.bottom - 8
    const above = rect.top - bounds.top - 8
    const placeAbove = below < 160 && above > below
    const space = Math.max(90, placeAbove ? above : below)
    fontList.classList.toggle('is-above', placeAbove)
    fontList.style.maxHeight = Math.min(220, Math.floor(space)) + 'px'
  }

  function openFontList(resetFilter = false) {
    if (resetFilter) fontFilter = ''
    if (!fontListOpen) {
      fontListOpen = true
      fontList.hidden = false
      fontPickerWrap.classList.add('is-open')
      fontInput.setAttribute('aria-expanded', 'true')
      document.addEventListener('pointerdown', onFontOutside, true)
      fontScroller = fontPickerWrap.closest('.modal-body')
      if (fontScroller) fontScroller.addEventListener('scroll', onFontScroll, { passive: true })
      window.addEventListener('resize', onFontScroll)
      positionFontList()
    }
    renderFontList(resetFilter)
  }

  function chooseFont(value) {
    fontInput.value = value
    applyPreview()
    closeFontList()
    if (document.activeElement !== fontInput) {
      /* Focus normally opens the list, but choosing an option must leave it
         closed even when the click did not already focus the input. */
      suppressFontOpen = true
      fontInput.focus({ preventScroll: true })
      suppressFontOpen = false
    }
  }

  fontInput.addEventListener('focus', () => {
    if (suppressFontOpen) return
    openFontList(true)
  })
  fontInput.addEventListener('click', () => {
    if (!fontListOpen) openFontList(true)
  })
  fontInput.addEventListener('input', () => {
    fontFilter = fontInput.value.trim().toLowerCase()
    fontActive = 0
    if (!fontListOpen) openFontList(false)
    else renderFontList()
  })
  fontInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!fontListOpen) {
        openFontList(true)
        return
      }
      if (fontVisible.length > 0) {
        const delta = event.key === 'ArrowDown' ? 1 : -1
        fontActive = (fontActive + delta + fontVisible.length) % fontVisible.length
        renderFontList()
      }
      return
    }
    if (event.key === 'Enter' && fontListOpen && fontVisible.length > 0) {
      event.preventDefault()
      chooseFont(fontVisible[fontActive].value)
      return
    }
    if (event.key === 'Tab') closeFontList()
  })
  fontPickerWrap.addEventListener('mousedown', (event) => {
    if (event.target === fontInput || fontList.contains(event.target)) return
    event.preventDefault()
    fontInput.focus()
    openFontList(true)
  })
  fontPickerWrap.addEventListener('focusout', (event) => {
    if (event.relatedTarget instanceof Node && fontPickerWrap.contains(event.relatedTarget)) return
    closeFontList()
  })

  const fontPicker = {
    addFonts(families) {
      let added = false
      for (const family of families) {
        if (addFontOption(family)) added = true
      }
      if (added && fontListOpen) renderFontList()
      return added
    },
    closeList: closeFontList,
    isOpen: () => fontListOpen,
  }

  const themeSelect = h('select', { class: 'select', id: 'set-theme' }, [
    h('option', { value: '0', text: '跟随系统' }),
    h('option', { value: '1', text: '浅色模式' }),
    h('option', { value: '2', text: '深色模式' }),
  ])
  themeSelect.value = String(state.theme ?? 0)

  /*
   * The UI style picker is gone: the web client always uses the DeepSeek
   * official site set, so a control that could only ever show that one option
   * would be noise. The theme below still chooses the palette.
   */

  /*
   * The slider moves in zoom levels, the same unit Ctrl +/- and Ctrl+wheel use,
   * and shows percentages because that is what a person reads it as.
   *
   * It used to run 60..240% as a factor, which was a third scale of its own: the
   * keyboard stepped by a factor, the menu spoke levels, and the slider could sit
   * between two values neither of the others could produce. One unit, thirteen
   * stops, 58%..173%.
   */
  const zoomPercent = (level) => `${Math.round(Math.pow(1.2, level) * 100)}%`
  const zoomValue = typeof state.zoomLevel === 'number' ? state.zoomLevel : 0
  const zoomRange = h('input', {
    class: 'slider',
    id: 'set-zoom',
    type: 'range',
    min: '-3',
    max: '3',
    step: '0.5',
    value: String(zoomValue),
  })
  const zoomLabel = h('span', {
    class: 'caption',
    id: 'set-zoom-label',
    text: zoomPercent(zoomValue),
  })
  zoomRange.addEventListener('input', () => {
    zoomLabel.textContent = zoomPercent(Number(zoomRange.value))
  })

  body.append(
    h('div', { class: 'settings-group' }, [
      h('div', { class: 'settings-group-title', text: '外观' }),
      field(
        '界面字体',
        fontPickerWrap,
        (typeof window.queryLocalFonts === 'function'
          ? '点击右侧三角形展开字体列表，也可以直接输入本机字体名（如 '
          : '当前浏览器不能读取完整字体列表，已列出当前系统的常见字体；也可直接输入本机字体名（如 ') +
          (FONT_EXAMPLES[fontPlatform] || FONT_EXAMPLES.other) +
          '）；留空使用系统默认',
      ),
      fontPreview,
      field('主题', themeSelect),
      h('div', { class: 'field' }, [
        h('div', { class: 'field-label', text: '缩放' }),
        h('div', { class: 'settings-row' }, [zoomRange, zoomLabel]),
        h('div', { class: 'caption', text: '也可以随时用 Ctrl + / Ctrl - / Ctrl 0 / Ctrl + 滚轮' }),
      ]),
    ]),
  )

  // ---- background ----
  const initialBackground = getStoredBackground()
  const bgPreviewImage = h('img', {
    class: 'bg-preview-image',
    id: 'set-bg-preview',
    alt: '',
    draggable: 'false',
  })
  if (initialBackground?.url) bgPreviewImage.src = initialBackground.url
  body.append(
    h('div', { class: 'settings-group' }, [
      h('div', { class: 'settings-group-title', text: '背景' }),
      h('div', { class: 'bg-settings' }, [
        h(
          'div',
          {
            class: `bg-preview-frame${initialBackground?.url ? '' : ' is-empty'}`,
            id: 'set-bg-preview-frame',
          },
          [
            bgPreviewImage,
            h('div', { class: 'bg-preview-empty', id: 'set-bg-empty', text: '未设置背景' }),
          ],
        ),
        h('div', { class: 'bg-settings-copy' }, [
          h('div', {
            class: 'bg-preview-summary',
            id: 'set-bg-summary',
            text: initialBackground?.url ? '已设置背景' : '未设置背景',
          }),
          h('div', { class: 'settings-row' }, [
            h('button', { class: 'btn', id: 'set-bg-pick', type: 'button', text: '选择图片…' }),
            h('button', {
              class: 'btn',
              id: 'set-bg-clear',
              type: 'button',
              text: '清除',
              disabled: true,
            }),
          ]),
          h('div', {
            class: 'caption',
            id: 'set-bg-ratio',
            text: `取景框与当前窗口同比例 · 当前窗口 ${Math.max(1, window.innerWidth)} × ${Math.max(1, window.innerHeight)}`,
          }),
          h('input', {
            class: 'hidden',
            id: 'set-bg-file',
            type: 'file',
            accept: 'image/*',
            'aria-label': '选择背景图片',
          }),
        ]),
      ]),
      h('div', {
        class: 'caption',
        text: '选择图片后可拖动选择范围并缩放大小；确认后立即生效。背景只保存在这台设备上，不随账号同步，开启液态玻璃时不显示。',
      }),
    ]),
  )

  // ---- liquid glass ----
  const qualityRange = h('input', {
    class: 'slider',
    id: 'set-glass-quality',
    type: 'range',
    min: '0',
    max: '100',
    step: '1',
    value: String(state.glassQuality ?? 60),
  })
  const qualityLabel = h('span', {
    class: 'caption',
    id: 'set-glass-quality-label',
    text: String(state.glassQuality ?? 60),
  })
  qualityRange.addEventListener('input', () => {
    qualityLabel.textContent = qualityRange.value
  })

  const glassStatus = h('span', { class: 'caption', id: 'set-glass-status', text: '' })

  if (!IS_WEB) {
    body.append(
      h('div', { class: 'settings-group' }, [
        h('div', { class: 'settings-group-title', text: '液态玻璃' }),
        /*
         * No switch here: turning glass on and off is now the 液态玻璃 entry
         * in 界面风格, and two controls for one setting is a way to leave them
         * disagreeing. What is left below only matters once it is on.
         */
        h('div', {
          class: 'caption',
          text: '开关在「外观 → 界面风格」里选「液态玻璃」。下面几项只在开启后起作用。',
        }),
        h('div', { class: 'field' }, [
          h('div', { class: 'field-label', text: '玻璃质量' }),
          h('div', { class: 'settings-row' }, [qualityRange, qualityLabel]),
          h('div', { class: 'caption', text: '质量越高，模糊半径、边缘位移与色散越强' }),
        ]),
        h('div', { class: 'settings-row' }, [
          h('button', { class: 'btn', id: 'set-glass-retry', type: 'button', text: '重建玻璃面板' }),
          h('span', {
            class: 'caption',
            text: '分辨率或显示器变化后可以点这个重新贴合，不用重启',
          }),
        ]),
        h('div', { class: 'settings-row' }, [glassStatus]),
      ]),
    )
  }

  // ---- about: desktop only ----
  /*
   * The web client has no local data directory and no log file to open, so the
   * whole card would be a version line above two buttons that do nothing. It is
   * left out there rather than shown dead.
   */
  if (!IS_WEB) {
    const versions = window.tcpchat.versions
    body.append(
      h('div', { class: 'settings-group' }, [
        h('div', { class: 'settings-group-title', text: '关于' }),
        h('div', { class: 'caption' }, [
          `TCP Chat ${versions.app} · Electron ${versions.electron} · Chromium ${versions.chrome}`,
        ]),
        h('div', { class: 'settings-row' }, [
          h('button', { class: 'btn', id: 'set-open-data', type: 'button', text: '打开数据目录' }),
          h('button', { class: 'btn', id: 'set-open-log', type: 'button', text: '查看日志' }),
        ]),
        h('div', { class: 'caption', text: '设置与日志都在 %LOCALAPPDATA%\\TCPChat\\，与 C# 版共用同一份配置文件' }),
      ]),
    )
  }

  pickers = {
    /*
     * No nwUrl, nwPassword or folder picker: those three have no input any more.
     * They are left out of the patch entirely rather than sent back unchanged, so
     * `settings:update` keeps the values it already holds.
     *
     * nickname and launchAtLogin are desktop-only inputs, so their pickers are
     * tolerant: on the web the elements do not exist and these are simply never
     * read into a patch.
     */
    nickname: () => document.getElementById('set-nickname')?.value ?? current?.nickname ?? '',
    poll: () =>
      IS_WEB ? 1 : clamp(Number(document.getElementById('set-poll').value) || 1, 1, 120),
    history: () => clamp(Number(document.getElementById('set-history').value) || 7, 1, 365),
    autoScroll: () => document.getElementById('set-autoscroll').checked,
    launchAtLogin: () =>
      Boolean(document.getElementById('set-launch')?.checked ?? current?.launchAtLogin),
    notifyOnMessage: () => document.getElementById('set-notify').checked,
    font: () => fontInput.value.trim(),
    theme: () => Number(themeSelect.value) || 0,
    zoomLevel: () => clamp(Number(zoomRange.value), -3, 3),
    /* The one UI style is fixed; no picker writes this any more. Glass cannot
       be selected either, so a stored value is carried through unchanged. */
    glass: () => !IS_WEB && Boolean(state.glassEnabled),
    glassQuality: () => clamp(Number(qualityRange.value) || 0, 0, 100),
  }

  applyPreview()

  const dialog = h('div', { class: 'modal' }, [
    h('div', { class: 'modal-header' }, [
      h('span', { text: '设置' }),
      h('span', { style: { flex: '1' } }),
      h('button', { class: 'btn btn-ghost btn-icon', type: 'button', text: '✕', id: 'set-close' }),
    ]),
    body,
    h('div', { class: 'modal-footer' }, [
      h('button', { class: 'btn', type: 'button', text: '取消', id: 'set-cancel' }),
      h('button', { class: 'btn btn-primary', type: 'button', text: '保存', id: 'set-save' }),
    ]),
  ])

  dialog._fontPicker = fontPicker
  return dialog
}

function collect() {
  /* No room passwords are collected any more: the picker that produced them was
     removed with the old room-password gate (the web client has no password
     list), and leaving the call here made every save throw before it could
     return a patch. */

  const patch = {
    ...(IS_WEB ? {} : { nickname: pickers.nickname(), launchAtLogin: pickers.launchAtLogin() }),
    pollSeconds: pickers.poll(),
    historyDays: pickers.history(),
    autoScroll: pickers.autoScroll(),
    notifyOnMessage: pickers.notifyOnMessage(),
    fontFamily: pickers.font(),
    theme: pickers.theme(),
    zoomLevel: pickers.zoomLevel(),
    glassEnabled: pickers.glass(),
    glassQuality: pickers.glassQuality(),
  }

  return patch
}

export async function openSettings(state) {
  current = state
  const dialog = buildDialog(state)
  const mask = h('div', { class: 'modal-mask' }, [dialog])
  document.body.append(mask)

  /*
   * Background preview and controls.
   *
   * The preview keeps the current window's aspect ratio and is sized to fit
   * the settings card. Picking a file opens the shared crop dialog; the crop is
   * confirmed inside that dialog and stored immediately, so this card only
   * reflects the stored picture (Save/Cancel below concern the other settings).
   */
  const bgFrame = dialog.querySelector('#set-bg-preview-frame')
  const bgImage = dialog.querySelector('#set-bg-preview')
  const bgEmpty = dialog.querySelector('#set-bg-empty')
  const bgSummary = dialog.querySelector('#set-bg-summary')
  const bgRatio = dialog.querySelector('#set-bg-ratio')
  const bgPick = dialog.querySelector('#set-bg-pick')
  const bgClear = dialog.querySelector('#set-bg-clear')
  const bgFile = dialog.querySelector('#set-bg-file')

  const refreshBackground = () => {
    const stored = getStoredBackground()
    const has = Boolean(stored?.url)
    const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1)
    const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1)

    if (bgFrame) {
      const available = Math.max(
        72,
        Math.min(280, bgFrame.parentElement?.clientWidth || 280),
      )
      let width = available
      let height = width / (viewportWidth / viewportHeight)
      if (height > 160) {
        height = 160
        width = height * (viewportWidth / viewportHeight)
      }
      bgFrame.style.width = `${Math.round(width)}px`
      bgFrame.style.height = `${Math.round(height)}px`
      bgFrame.classList.toggle('is-empty', !has)
    }

    if (bgImage) {
      bgImage.classList.toggle('hidden', !has)
      if (has) {
        if (bgImage.getAttribute('src') !== stored.url) bgImage.src = stored.url
      } else {
        bgImage.removeAttribute('src')
      }
    }
    bgEmpty?.classList.toggle('hidden', has)

    if (bgSummary) {
      const parts = []
      if (has && stored.width && stored.height) parts.push(`${stored.width} × ${stored.height} 像素`)
      if (has && stored.name) parts.push(stored.name)
      bgSummary.textContent = has ? parts.join(' · ') || '已设置背景' : '未设置背景'
      bgSummary.title = has ? parts.join(' · ') : ''
    }
    if (bgPick) bgPick.textContent = has ? '更换图片…' : '选择图片…'
    if (bgClear) bgClear.disabled = !has
    if (bgRatio) {
      bgRatio.textContent = `取景框与当前窗口同比例 · 当前窗口 ${viewportWidth} × ${viewportHeight}`
    }
  }

  const onBackgroundChanged = () => refreshBackground()
  window.addEventListener(BACKGROUND_CHANGED_EVENT, onBackgroundChanged)
  window.addEventListener('resize', onBackgroundChanged)
  refreshBackground()

  bgPick?.addEventListener('click', () => bgFile?.click())
  bgFile?.addEventListener('change', async () => {
    const file = bgFile.files?.[0]
    /* Clearing the input lets the same file be picked again after cancelling. */
    bgFile.value = ''
    if (!file) return
    await openBackgroundCropper(file)
    refreshBackground()
  })
  bgClear?.addEventListener('click', () => {
    if (!getStoredBackground()) return
    clearStoredBackground()
    showToast('背景已清除')
    refreshBackground()
  })

  // Populate the full system font list asynchronously so opening the dialog
  // never waits on it.
  void queryFontFamilies().then((families) => {
    if (!families.length) return
    dialog._fontPicker?.addFonts(families)
  })

  const close = () => {
    dialog._fontPicker?.closeList?.()
    mask.remove()
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener(BACKGROUND_CHANGED_EVENT, onBackgroundChanged)
    window.removeEventListener('resize', onBackgroundChanged)
  }
  const onKey = (event) => {
    if (event.key === 'Escape') {
      /* The crop dialog owns Escape while it is open; it is layered above this
         dialog and closes itself from its own window-capture listener. */
      if (isBackgroundCropperOpen()) {
        event.stopPropagation()
        return
      }
      if (dialog._fontPicker?.isOpen?.()) {
        dialog._fontPicker.closeList()
        event.stopPropagation()
        return
      }
      event.stopPropagation()
      close()
    }
  }
  window.addEventListener('keydown', onKey, true)

  dialog.querySelector('#set-close').addEventListener('click', close)
  dialog.querySelector('#set-cancel').addEventListener('click', close)
  mask.addEventListener('pointerdown', (event) => {
    if (event.target === mask) close()
  })

  dialog.querySelector('#set-open-data')?.addEventListener('click', () => window.tcpchat.app.openDataDir())
  dialog.querySelector('#set-open-log')?.addEventListener('click', () => window.tcpchat.app.openLog())

  /* Desktop-only: the web build does not render the 连接 group at all. */
  const testResult = dialog.querySelector('#set-test-result')
  dialog.querySelector('#set-test')?.addEventListener('click', async () => {
    testResult.textContent = '正在测试…'
    testResult.style.color = ''
    // Nothing to pass: the address, password and folder are no longer editable,
    // so the main process tests what it already has.
    const result = await window.tcpchat.settings.test()
    testResult.textContent = result.message
    testResult.style.color = result.ok ? 'var(--notice-success-fg)' : 'var(--notice-error-fg)'
  })

  const glassStatus = IS_WEB ? null : dialog.querySelector('#set-glass-status')
  const describe = (glass) => {
    if (!glass.supported) return `原生玻璃不可用：${glass.reason}`
    if (glass.active) return '原生玻璃面板正在运行'
    if (glass.requested) return '已请求开启，正在创建面板…'
    return '原生玻璃可用，当前已关闭'
  }
  const glass = glassStatus ? await window.tcpchat.glass.status() : null
  if (glassStatus) {
    glassStatus.textContent = describe(glass)
    glassStatus.style.color =
      glass.supported && (!glass.requested || glass.active)
        ? ''
        : 'var(--notice-warn-fg)'
  }
  // Rebuild the panel without restarting (display or driver changes).
  dialog.querySelector('#set-glass-retry')?.addEventListener('click', async () => {
    glassStatus.textContent = '正在重建玻璃面板…'
    glassStatus.style.color = ''
    const after = await window.tcpchat.glass.retry()
    glassStatus.textContent = describe(after)
    glassStatus.style.color = after.active === false && after.supported ? 'var(--notice-warn-fg)' : ''
  })

  dialog.querySelector('#set-save').addEventListener('click', async () => {
    const patch = collect()

    /*
     * Changing the folder abandons the current board: warn first.
     *
     * Checked against `in patch` rather than by comparing values. The folder and
     * the address no longer have inputs, so they are absent from the patch, and
     * an absent key read as `undefined` compares unequal to the saved string —
     * which would have raised this dialog on every single save.
     */
    const boardChanged = 'chatFolder' in patch && patch.chatFolder !== current.chatFolder
    if (boardChanged) {
      const proceed = await confirmDialog({
        title: '切换聊天目录',
        message: `将从「${current.chatFolder}」切换到「${patch.chatFolder}」。\n当前列表会清空并重新同步，本地缓存按目录分开保存，不会串消息。`,
        confirmLabel: '切换',
      })
      if (!proceed) return
    }

    const updated = await onChange(patch)
    if (updated) {
      showToast('设置已保存')
      close()
    } else {
      showToast('保存失败', true)
    }
  })
}
