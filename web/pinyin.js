/**
 * Pinyin initials for the contacts A–Z index (WeChat-style).
 *
 * The contacts page groups friends under the first letter of their pinyin name.
 * Shipping a pinyin dictionary is not an option (megabytes), but the browser's
 * `Intl.Collator('zh')` already knows the Chinese collation order, which is
 * ordered by pinyin. Comparing a name against one boundary character per letter
 * — 啊 for A, 八 for B, 擦 for C … — puts it in the right bucket without any
 * data file. This is the same trick a number of contact apps use.
 *
 * Everything falls back to '#' when the collator is unavailable or the name
 * starts with something that is neither Latin nor Han.
 */

/* The first character of each pinyin initial in Chinese collation order.
   I, U and V are not pinyin initials and are intentionally absent. */
const BOUNDARIES = [
  ['A', '啊'],
  ['B', '八'],
  ['C', '擦'],
  ['D', '搭'],
  ['E', '娥'],
  ['F', '发'],
  ['G', '噶'],
  ['H', '哈'],
  ['J', '击'],
  ['K', '喀'],
  ['L', '拉'],
  ['M', '妈'],
  ['N', '拿'],
  ['O', '哦'],
  ['P', '啪'],
  ['Q', '期'],
  ['R', '然'],
  ['S', '撒'],
  ['T', '塌'],
  ['W', '挖'],
  ['X', '昔'],
  ['Y', '压'],
  ['Z', '匝'],
]

let collator = null
try {
  collator = new Intl.Collator('zh-Hans-CN', { sensitivity: 'base', usage: 'sort' })
} catch {
  collator = null
}

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/

/**
 * The index bucket for one display name: a single upper-case letter, or '#'.
 * @param {string} name
 */
export function initialOf(name) {
  const text = String(name == null ? '' : name).trim()
  if (text === '') return '#'
  const first = Array.from(text)[0]
  if (/[A-Za-z]/.test(first)) return first.toUpperCase()
  // Digits and punctuation get their own bucket, as in WeChat.
  if (!HAN.test(first)) return '#'
  if (!collator) return '#'

  /* Find the last boundary the character sorts at or after. Comparing whole
     names with the boundary is fine: the first character dominates. */
  let bucket = 'A'
  for (const [letter, boundary] of BOUNDARIES) {
    if (collator.compare(first, boundary) >= 0) bucket = letter
  }
  return bucket
}

/** Sort helper: Chinese names in collation order, others after them. */
export function compareNames(a, b) {
  const left = String(a == null ? '' : a)
  const right = String(b == null ? '' : b)
  if (collator) return collator.compare(left, right)
  return left.localeCompare(right)
}

/** The A→Z order the index bar shows, with '#' last. */
export const INDEX_LETTERS = [
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'W', 'X', 'Y', 'Z', '#',
]

/** The full alphabet the WeChat rail displays (I/U/V never start a pinyin
    initial, so they are only ever dimmed placeholders). */
export const RAIL_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', '#']
