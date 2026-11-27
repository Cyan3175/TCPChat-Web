/**
 * Generate web/emoji-data.js — the emoji set behind the picker.
 *
 * The picker mirrors the Windows 11 emoji panel (Win+.), so the data is derived
 * from the same three sources Windows itself uses:
 *
 *   - Unicode emoji-test.txt (latest published version): every fully-qualified
 *     emoji with its official Unicode name and its Unicode group/subgroup;
 *   - CLDR zh annotations: the Chinese names and search keywords Windows shows
 *     when the panel language is Chinese;
 *   - the local Segoe UI Emoji font's cmap: a candidate is kept only when every
 *     base code point has a glyph, which is the same coverage limit the Windows
 *     panel has on this machine. Without the font (non-Windows hosts) the filter
 *     is skipped and the complete Unicode set is written.
 *
 * Windows groups its panel into six emoji categories plus 最近 (recent):
 *
 *   笑脸和动物       Smileys & Emotion + the animal subgroups of Animals & Nature
 *   人物             People & Body (skin-tone variants are not listed; the base
 *                    emoji are, including ZWJ roles and families)
 *   庆祝和物品       Activities + Objects
 *   食品和植物       Food & Drink + the plant subgroups of Animals & Nature
 *   交通和地点       Travel & Places (including sky & weather)
 *   符号             Symbols + Flags
 *
 * 最近 is not stored here: the picker builds it from localStorage.
 *
 * Usage:
 *   node scripts/gen-emoji-data.mjs
 *   node scripts/gen-emoji-data.mjs --emoji-test <emoji-test.txt> --annotations <annotations.json>
 *
 * The two optional file arguments let a host without direct internet access for
 * node:fetch (corporate proxy, offline CI) feed in already-downloaded copies of
 * the same two inputs.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(ROOT, 'web', 'emoji-data.js')
const TEST_URL = 'https://unicode.org/Public/emoji/latest/emoji-test.txt'
const ANNOTATION_URL =
  'https://raw.githubusercontent.com/unicode-org/cldr-json/main/cldr-json/cldr-annotations-full/annotations/zh/annotations.json'
const FONT_PATH = 'C:\\Windows\\Fonts\\seguiemj.ttf'

const ARGS = process.argv.slice(2)
const argValue = (name) => {
  const index = ARGS.indexOf(name)
  return index >= 0 ? ARGS[index + 1] || '' : ''
}

/** Windows panel categories, in panel order. */
const CATEGORIES = [
  {
    id: 'recent',
    title: '最近',
    icon: 'clock',
    sections: [],
  },
  {
    id: 'smileys',
    title: '笑脸和动物',
    icon: 'smiley',
    sections: [
      {
        title: '笑脸',
        groups: ['Smileys & Emotion'],
        subgroups: [
          'face-smiling',
          'face-affection',
          'face-tongue',
          'face-hand',
          'face-neutral-skeptical',
          'face-sleepy',
          'face-unwell',
          'face-hat',
          'face-glasses',
          'face-concerned',
          'face-negative',
          'face-costume',
        ],
      },
      { title: '猫和猴子', groups: ['Smileys & Emotion'], subgroups: ['cat-face', 'monkey-face'] },
      { title: '爱心与情绪', groups: ['Smileys & Emotion'], subgroups: ['heart', 'emotion'] },
      {
        title: '动物',
        groups: ['Animals & Nature'],
        subgroups: [
          'animal-mammal',
          'animal-bird',
          'animal-amphibian',
          'animal-reptile',
          'animal-marine',
          'animal-bug',
        ],
      },
    ],
  },
  {
    id: 'people',
    title: '人物',
    icon: 'person',
    sections: [
      {
        title: '手势',
        groups: ['People & Body'],
        subgroups: [
          'hand-fingers-open',
          'hand-fingers-partial',
          'hand-single-finger',
          'hand-fingers-closed',
          'hands',
          'hand-prop',
        ],
      },
      { title: '身体', groups: ['People & Body'], subgroups: ['body-parts'] },
      {
        title: '人物',
        groups: ['People & Body'],
        subgroups: ['person', 'person-gesture', 'person-role', 'person-fantasy', 'person-symbol'],
      },
      {
        title: '活动',
        groups: ['People & Body'],
        subgroups: ['person-activity', 'person-sport', 'person-resting'],
      },
      { title: '家庭', groups: ['People & Body'], subgroups: ['family'] },
    ],
  },
  {
    id: 'celebration',
    title: '庆祝和物品',
    icon: 'balloon',
    sections: [
      {
        title: '庆祝与活动',
        groups: ['Activities'],
        subgroups: ['event', 'award-medal', 'arts & crafts'],
      },
      { title: '运动与游戏', groups: ['Activities'], subgroups: ['sport', 'game'] },
      {
        title: '生活物品',
        groups: ['Objects'],
        subgroups: ['clothing', 'household', 'other-object', 'lock', 'tool', 'medical', 'science'],
      },
      {
        title: '影音与科技',
        groups: ['Objects'],
        subgroups: [
          'phone',
          'computer',
          'light & video',
          'sound',
          'music',
          'musical-instrument',
        ],
      },
      {
        title: '书本与办公',
        groups: ['Objects'],
        subgroups: ['book-paper', 'money', 'mail', 'writing', 'office'],
      },
    ],
  },
  {
    id: 'food',
    title: '食品和植物',
    icon: 'pizza',
    sections: [
      {
        title: '水果与蔬菜',
        groups: ['Food & Drink'],
        subgroups: ['food-fruit', 'food-vegetable'],
      },
      {
        title: '食物',
        groups: ['Food & Drink'],
        subgroups: ['food-prepared', 'food-asian', 'food-marine'],
      },
      { title: '甜点与饮料', groups: ['Food & Drink'], subgroups: ['food-sweet', 'drink'] },
      { title: '餐具', groups: ['Food & Drink'], subgroups: ['dishware'] },
      {
        title: '植物',
        groups: ['Animals & Nature'],
        subgroups: ['plant-flower', 'plant-other'],
      },
    ],
  },
  {
    id: 'travel',
    title: '交通和地点',
    icon: 'car',
    sections: [
      {
        title: '地点',
        groups: ['Travel & Places'],
        subgroups: [
          'place-map',
          'place-geographic',
          'place-building',
          'place-religious',
          'place-other',
          'hotel',
        ],
      },
      {
        title: '交通',
        groups: ['Travel & Places'],
        subgroups: ['transport-ground', 'transport-water', 'transport-air'],
      },
      { title: '时间', groups: ['Travel & Places'], subgroups: ['time'] },
      { title: '天空与天气', groups: ['Travel & Places'], subgroups: ['sky & weather'] },
    ],
  },
  {
    id: 'symbols',
    title: '符号',
    icon: 'heart',
    sections: [
      {
        title: '符号',
        groups: ['Symbols'],
        subgroups: [
          'keycap',
          'alphanum',
          'arrow',
          'religion',
          'zodiac',
          'av-symbol',
          'gender',
          'math',
          'punctuation',
          'currency',
          'other-symbol',
          'geometric',
          'transport-sign',
          'warning',
        ],
      },
      { title: '旗帜', groups: ['Flags'], subgroups: ['flag', 'country-flag', 'subdivision-flag'] },
    ],
  },
]

const SKIN_TONES = new Set()
for (let cp = 0x1f3fb; cp <= 0x1f3ff; cp += 1) SKIN_TONES.add(cp)
/** Code points that are part of emoji syntax rather than font glyphs to check. */
const SYNTAX = new Set([0xfe0e, 0xfe0f, 0x200d])

/* ------------------------------------------------------------------ */
/* Segoe UI Emoji cmap                                                */
/* ------------------------------------------------------------------ */

function readFontCmap(file) {
  let data
  try {
    data = readFileSync(file)
  } catch {
    return null
  }
  const numTables = data.readUInt16BE(4)
  let cmapOffset = -1
  for (let i = 0; i < numTables; i += 1) {
    const record = 12 + i * 16
    const tag = data.toString('latin1', record, record + 4)
    if (tag === 'cmap') cmapOffset = data.readUInt32BE(record + 8)
  }
  if (cmapOffset < 0) return null
  const numSub = data.readUInt16BE(cmapOffset + 2)
  const supported = new Set()
  for (let i = 0; i < numSub; i += 1) {
    const sub = cmapOffset + data.readUInt32BE(cmapOffset + 4 + i * 8 + 4)
    const format = data.readUInt16BE(sub)
    if (format === 4) readFormat4(data, sub, supported)
    else if (format === 12) readFormat12(data, sub, supported)
  }
  return supported
}



function readFormat4(data, sub, out) {
  const segCountX2 = data.readUInt16BE(sub + 6)
  const seg = segCountX2 / 2
  const endCodes = sub + 14
  const startCodes = sub + 16 + segCountX2
  const deltas = sub + 16 + segCountX2 * 2
  const rangeOffsets = sub + 16 + segCountX2 * 3
  for (let i = 0; i < seg; i += 1) {
    const start = data.readUInt16BE(startCodes + i * 2)
    const end = data.readUInt16BE(endCodes + i * 2)
    if (start === 0xffff && end === 0xffff) continue
    const delta = data.readInt16BE(deltas + i * 2)
    const rangeOffset = data.readUInt16BE(rangeOffsets + i * 2)
    for (let cp = start; cp <= end; cp += 1) {
      let glyph
      if (rangeOffset === 0) {
        glyph = (cp + delta) & 0xffff
      } else {
        const at = rangeOffsets + i * 2 + rangeOffset + (cp - start) * 2
        if (at + 2 > data.length) continue
        glyph = data.readUInt16BE(at)
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff
      }
      if (glyph !== 0) out.add(cp)
    }
  }
}

function readFormat12(data, sub, out) {
  const groups = data.readUInt32BE(sub + 12)
  for (let i = 0; i < groups; i += 1) {
    const at = sub + 16 + i * 12
    const start = data.readUInt32BE(at)
    const end = data.readUInt32BE(at + 4)
    for (let cp = start; cp <= end; cp += 1) out.add(cp)
  }
}

/* ------------------------------------------------------------------ */
/* Unicode + CLDR input                                               */
/* ------------------------------------------------------------------ */

async function fetchText(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`fetch ${url} failed: ${response.status}`)
  return response.text()
}

function parseEmojiTest(text) {
  const entries = []
  let group = ''
  let subgroup = ''
  let version = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('# Version:')) {
      version = line.split(':', 2)[1].trim()
      continue
    }
    if (line.startsWith('# group:')) {
      group = line.slice('# group:'.length).trim()
      continue
    }
    if (line.startsWith('# subgroup:')) {
      subgroup = line.slice('# subgroup:'.length).trim()
      continue
    }
    if (line === '' || line.startsWith('#')) continue
    const match = /^([0-9A-F ]+);\s*([a-z-]+)\s*#\s*(.*)$/.exec(line)
    if (!match) continue
    if (match[2] !== 'fully-qualified') continue
    const cps = match[1].trim().split(/\s+/).map((hex) => Number.parseInt(hex, 16))
    // "😀 E1.0 grinning face" -> "grinning face"
    const comment = match[3].trim()
    const name = comment.replace(/^.*?\bE\d+\.\d+\s+/, '')
    entries.push({ cps, group, subgroup, name, emoji: String.fromCodePoint(...cps) })
  }
  return { version, entries }
}

function annotationKeys(emoji) {
  const keys = [emoji]
  // CLDR often keys the text-presentation form without VS16.
  if (emoji.includes('\uFE0F')) keys.push(emoji.replace(/\uFE0F/g, ''))
  return keys
}

function buildKeywords(entry, annotations) {
  const words = []
  for (const key of annotationKeys(entry.emoji)) {
    const item = annotations[key]
    if (!item) continue
    const defaults = Array.isArray(item.default) ? item.default : []
    const tts = Array.isArray(item.tts) ? item.tts : []
    words.push(...tts, ...defaults)
    break
  }
  /* The Chinese name is CLDR's text-to-speech label, which is the short name
     Windows shows in a tooltip; the English Unicode name follows it as a
     keyword so the search box also understands English words. */
  const name = words.length > 0 ? String(words[0]) : entry.name
  words.push(entry.name)
  const seen = new Set()
  const keywords = []
  for (const word of words) {
    const clean = String(word || '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    keywords.push(clean)
    if (keywords.length >= 12) break
  }
  return { name, keywords: keywords.join(' ') }
}

/* ------------------------------------------------------------------ */
/* Assembly                                                           */
/* ------------------------------------------------------------------ */

function main() {
  const font = readFontCmap(FONT_PATH)
  if (font) console.log(`font cmap: ${font.size} code points (${FONT_PATH})`)
  else console.log('font cmap: not available, writing the complete Unicode set')

  return (async () => {
    const localTest = argValue('--emoji-test')
    const localAnnotations = argValue('--annotations')
    const [testText, annotationText] = await Promise.all([
      localTest ? readFileSync(localTest, 'utf8') : fetchText(TEST_URL),
      localAnnotations ? readFileSync(localAnnotations, 'utf8') : fetchText(ANNOTATION_URL),
    ])
    const { version, entries } = parseEmojiTest(testText)
    const annotations = JSON.parse(annotationText).annotations.annotations
    console.log(`emoji-test ${version}: ${entries.length} fully-qualified emoji`)

    const kept = entries.filter((entry) => {
      const base = entry.cps.filter((cp) => !SYNTAX.has(cp))
      if (base.some((cp) => SKIN_TONES.has(cp))) return false
      if (font && !base.every((cp) => font.has(cp))) return false
      return true
    })
    console.log(`kept ${kept.length} emoji`)

    const used = new Set()
    const categories = CATEGORIES.map((category) => {
      if (category.id === 'recent') {
        return { id: category.id, title: category.title, icon: category.icon, groups: [] }
      }
      const groups = []
      for (const section of category.sections) {
        const items = []
        for (const entry of kept) {
          if (!section.groups.includes(entry.group)) continue
          if (!section.subgroups.includes(entry.subgroup)) continue
          const { name, keywords } = buildKeywords(entry, annotations)
          items.push(`${entry.emoji}|${name}|${keywords}`)
          used.add(entry.emoji)
        }
        if (items.length > 0) groups.push({ title: section.title, items })
      }
      return { id: category.id, title: category.title, icon: category.icon, groups }
    })

    const missing = kept.filter((entry) => !used.has(entry.emoji))
    if (missing.length > 0) {
      console.warn(`warning: ${missing.length} emoji fell outside every section, e.g. ${missing[0].emoji} (${missing[0].group}/${missing[0].subgroup})`)
    }

    const total = categories.reduce(
      (sum, category) =>
        sum + category.groups.reduce((inner, group) => inner + group.items.length, 0),
      0,
    )
    console.log(`wrote ${total} emoji in ${categories.length - 1} categories + 最近`)

    const body = categories
      .map(
        (category) =>
          `  {\n` +
          `    id: ${JSON.stringify(category.id)},\n` +
          `    title: ${JSON.stringify(category.title)},\n` +
          `    icon: ${JSON.stringify(category.icon)},\n` +
          `    groups: [\n` +
          category.groups
            .map(
              (group) =>
                `      { title: ${JSON.stringify(group.title)}, items: [\n` +
                group.items.map((item) => `        ${JSON.stringify(item)},`).join('\n') +
                `\n      ] },`,
            )
            .join('\n') +
          `\n    ],\n  },`,
      )
      .join('\n')

    const categoryLines = CATEGORIES.slice(1)
      .map(
        (category) =>
          ` *   ${category.title}: ${category.sections.map((section) => section.title).join(' / ')}`,
      )
      .join('\n')
    const output = `/**
 * Emoji picker data — generated by scripts/gen-emoji-data.mjs, do not edit.
 *
 * Source: Unicode emoji-test.txt ${version} (fully-qualified emoji only) and the
 * CLDR zh annotations. Every item is "emoji|name|search keywords".
 *
 * Categories mirror the Windows 11 emoji panel:
${categoryLines}
 *
 * The 最近 category is built by the picker from localStorage, so it has no
 * generated groups.
 */
export const EMOJI_CATEGORIES = [
${body}
]
`
    writeFileSync(OUT, output, 'utf8')
    console.log(`wrote ${path.relative(ROOT, OUT)} (${Buffer.byteLength(output)} bytes)`)
  })()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
