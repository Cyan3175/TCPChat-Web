/**
 * Inline SVG icons for the WeChat-style shell.
 *
 * The page ships no icon font and no sprite sheet: every glyph is a path in this
 * module, rendered with currentColor so CSS decides size and colour. The shell
 * puts `<span data-icon="chat">` placeholders in the markup and fillIcons()
 * fills them at install time; dialogs built later can call iconSvg() directly.
 */

const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'
const FILL = 'fill="currentColor" stroke="none"'

const ICONS = {
  /* Navigation rail / tab bar */
  chat: `<path ${FILL} d="M12 3.2c-5.2 0-9.2 3.3-9.2 7.5 0 2.3 1.3 4.4 3.3 5.8-.2 1.2-.8 2.3-1.6 3.1-.2.2 0 .5.2.5 2 0 3.7-.7 4.9-1.5.8.1 1.6.2 2.4.2 5.2 0 9.2-3.3 9.2-7.5S17.2 3.2 12 3.2z"/>`,
  contacts: `<circle cx="9" cy="8.2" r="3.2" ${STROKE}/><path ${STROKE} d="M3.4 19.2c.6-3.1 2.9-5 5.6-5s5 1.9 5.6 5"/><circle cx="16.9" cy="9.3" r="2.5" ${STROKE}/><path ${STROKE} d="M15.3 14.6c2.5.2 4.4 2 5 4.6"/>`,
  compass: `<circle cx="12" cy="12" r="8.6" ${STROKE}/><path ${STROKE} d="M15.4 8.6l-2.2 4.9-4.9 2.2 2.2-4.9z"/>`,
  me: `<circle cx="12" cy="8" r="3.6" ${STROKE}/><path ${STROKE} d="M4.6 20c.8-4 3.8-6.1 7.4-6.1s6.6 2.1 7.4 6.1"/>`,
  settings: `<circle cx="12" cy="12" r="3" ${STROKE}/><path ${STROKE} d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>`,
  logout: `<path ${STROKE} d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path ${STROKE} d="M10 17l5-5-5-5"/><path ${STROKE} d="M15 12H3"/>`,

  /* Composer / dialog controls */
  search: `<circle cx="11" cy="11" r="7" ${STROKE}/><path ${STROKE} d="M20 20l-3.6-3.6"/>`,
  plus: `<path ${STROKE} d="M12 5v14M5 12h14"/>`,
  'plus-circle': `<circle cx="12" cy="12" r="9.4" ${FILL}/><path stroke="#fff" stroke-width="2" stroke-linecap="round" d="M12 7.8v8.4M7.8 12h8.4"/>`,
  more: `<circle cx="5" cy="12" r="1.6" ${FILL}/><circle cx="12" cy="12" r="1.6" ${FILL}/><circle cx="19" cy="12" r="1.6" ${FILL}/>`,
  back: `<path ${STROKE} d="M15 5l-7 7 7 7"/>`,
  forward: `<path ${STROKE} d="M9 5l7 7-7 7"/>`,
  close: `<path ${STROKE} d="M6 6l12 12M18 6L6 18"/>`,
  check: `<path ${STROKE} d="M5 13l4 4L19 7"/>`,
  group: `<circle cx="9" cy="8.2" r="3.2" ${STROKE}/><path ${STROKE} d="M3.4 19.2c.6-3.1 2.9-5 5.6-5s5 1.9 5.6 5"/><circle cx="16.9" cy="9.3" r="2.5" ${STROKE}/><path ${STROKE} d="M15.3 14.6c2.5.2 4.4 2 5 4.6"/>`,
  smiley: `<circle cx="12" cy="12" r="8.8" ${STROKE}/><path ${STROKE} d="M8.4 14.4c.8 1.4 2.1 2.2 3.6 2.2s2.8-.8 3.6-2.2"/><circle cx="9.2" cy="9.6" r="1" ${FILL}/><circle cx="14.8" cy="9.6" r="1" ${FILL}/>`,
  folder: `<path ${STROKE} d="M3.4 7.2a2 2 0 0 1 2-2h4l2 2.4h7.2a2 2 0 0 1 2 2v9.2a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2z"/>`,
  mic: `<rect x="9" y="3.2" width="6" height="10.6" rx="3" ${STROKE}/><path ${STROKE} d="M5.4 11.2a6.6 6.6 0 0 0 13.2 0"/><path ${STROKE} d="M12 17.8v3"/>`,
  phone: `<path ${FILL} d="M6.4 3.2h3.2l1.5 4-2 1.5a13 13 0 0 0 6.2 6.2l1.5-2 4 1.5v3.2a2.4 2.4 0 0 1-2.6 2.4A17.3 17.3 0 0 1 4 5.8a2.4 2.4 0 0 1 2.4-2.6z"/>`,

  /* Plus panel */
  image: `<rect x="3.2" y="4.4" width="17.6" height="15.2" rx="2" ${STROKE}/><circle cx="8.6" cy="9.8" r="1.5" ${STROKE}/><path ${STROKE} d="M21 15.8l-5-5-9.4 9.4"/>`,
  camera: `<path ${STROKE} d="M4 8.2h2.9l1.9-2.8h6.4l1.9 2.8H20a1 1 0 0 1 1 1v9.4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.2a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.4" r="3.5" ${STROKE}/>`,
  location: `<path ${STROKE} d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11z"/><circle cx="12" cy="10" r="2.6" ${STROKE}/>`,
  bookmark: `<path ${STROKE} d="M7 4.2h10a1 1 0 0 1 1 1v15.2l-6-4-6 4V5.2a1 1 0 0 1 1-1z"/>`,
  card: `<rect x="3.2" y="5" width="17.6" height="14" rx="2" ${STROKE}/><circle cx="9" cy="10.2" r="2.2" ${STROKE}/><path ${STROKE} d="M5.9 16.2c.5-1.7 1.7-2.7 3.1-2.7s2.6 1 3.1 2.7"/><path ${STROKE} d="M14.6 9.6h4M14.6 13h4"/>`,
  file: `<path ${STROKE} d="M14 3.2H7.2a2 2 0 0 0-2 2v13.6a2 2 0 0 0 2 2h9.6a2 2 0 0 0 2-2V8z"/><path ${STROKE} d="M14 3.2V8h4.8"/>`,
  music: `<path ${STROKE} d="M9 17.6V6.4l10-2v11.2"/><circle cx="6.6" cy="17.8" r="2.6" ${STROKE}/><circle cx="16.6" cy="15.8" r="2.6" ${STROKE}/>`,

  /* Contacts page */
  'person-add': `<circle cx="9.6" cy="8" r="3.4" ${STROKE}/><path ${STROKE} d="M3.8 19.6c.5-3.4 2.9-5.6 5.8-5.6 1.4 0 2.7.5 3.7 1.4"/><path ${STROKE} d="M18.4 8.4v6M15.4 11.4h6"/>`,
  'group-chat': `<path ${STROKE} d="M8 5h8a4 4 0 0 1 4 4v3a4 4 0 0 1-4 4h-3.6L8.8 18.6V16H8a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4z"/><path ${STROKE} d="M8.6 10.2h.01M12 10.2h.01M15.4 10.2h.01"/>`,
  tag: `<path ${STROKE} d="M3.2 12.2l9-9h6.8a1.8 1.8 0 0 1 1.8 1.8v6.8l-9 9a2 2 0 0 1-2.8 0l-5.8-5.8a2 2 0 0 1 0-2.8z"/><circle cx="16.4" cy="7.6" r="1.4" ${FILL}/>`,
  office: `<rect x="3.2" y="7" width="17.6" height="13" rx="2" ${STROKE}/><path ${STROKE} d="M9 7V5.2a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2V7"/><path ${STROKE} d="M3.2 12h17.6"/>`,
  star: `<path ${STROKE} d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.2-4.1 5.8-.8z"/>`,
  'star-fill': `<path ${FILL} d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.2-4.1 5.8-.8z"/>`,
  qr: `<rect x="3.6" y="3.6" width="7" height="7" rx="1" ${STROKE}/><rect x="13.4" y="3.6" width="7" height="7" rx="1" ${STROKE}/><rect x="3.6" y="13.4" width="7" height="7" rx="1" ${STROKE}/><path ${STROKE} d="M13.4 13.4h3v3h-3zM19.4 13.4h1M13.4 19.4h1M17.4 20.4h3M20.4 16.4v1"/>`,
  bell: `<path ${STROKE} d="M6.2 9.2a5.8 5.8 0 0 1 11.6 0c0 3.9 1.5 5.3 1.9 5.8H4.3c.4-.5 1.9-1.9 1.9-5.8z"/><path ${STROKE} d="M10 18.8a2.1 2.1 0 0 0 4 0"/>`,
  info: `<circle cx="12" cy="12" r="8.8" ${STROKE}/><path ${STROKE} d="M12 11v5.4"/><circle cx="12" cy="7.8" r="1.1" ${FILL}/>`,
  wechat: `<path ${STROKE} d="M9.4 4.2c-4 0-7 2.6-7 5.9 0 1.9 1 3.5 2.6 4.6-.2 1-.7 1.9-1.3 2.5 1.5 0 2.8-.5 3.7-1.2.6.1 1.3.2 2 .2 4 0 7-2.6 7-5.9s-3-6.1-7-6.1z"/><path ${STROKE} d="M16 9.4c.2 0 .4 0 .6.1 3.1.2 5.4 2.3 5.4 4.9 0 1.6-.9 3-2.2 3.9.2.8.6 1.5 1.1 2-1.2 0-2.3-.4-3.1-1-.5.1-1 .1-1.6.1-3.1 0-5.6-2-5.6-4.5 0-.3 0-.5.1-.8"/>`,
  send: `<path ${FILL} d="M3.6 11.2l16.8-7.8-4.6 17.2-4-6.2-8.2-3.2z"/>`,
  voice: `<path ${STROKE} d="M4 10v4M8 7v10M12 4.5v15M16 7.5v9M20 10v4"/>`,
}

/** One icon as an SVG string; safe to insert with innerHTML (no user data). */
export function iconSvg(name, size = 20) {
  const body = ICONS[name] || ICONS.more
  return (
    '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" aria-hidden="true" focusable="false">' +
    body +
    '</svg>'
  )
}

/** Fill every `<span data-icon="name">` placeholder under `root`. */
export function fillIcons(root = document) {
  for (const node of root.querySelectorAll('[data-icon]')) {
    const name = node.getAttribute('data-icon')
    if (!name || node.dataset.iconFilled === '1') continue
    node.innerHTML = iconSvg(name)
    node.dataset.iconFilled = '1'
  }
  /* Buttons that carry an icon name in an attribute (so their text stays free
     for the renderer's own labels). */
  for (const node of root.querySelectorAll('[data-icon-btn]')) {
    if (node.dataset.iconFilled === '1') continue
    node.insertAdjacentHTML('afterbegin', iconSvg(node.getAttribute('data-icon-btn')))
    node.dataset.iconFilled = '1'
  }
}

export { ICONS }
