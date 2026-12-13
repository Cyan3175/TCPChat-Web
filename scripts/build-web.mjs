/**
 * Web build.
 *
 * The page is the chat renderer with a different bridge, so this script has two
 * jobs: bundle web/boot.js (which installs the shim and then imports the renderer)
 * and lay the static files out the way index.html expects them.
 *
 * The renderer itself lives at renderer/ in this project, and the handful of npm
 * packages it imports are vendored under vendor/node_modules. That keeps the web
 * project buildable on its own — no desktop checkout next door, nothing to install
 * before the first build.
 *
 *   node scripts/build-web.mjs
 */

import * as esbuild from 'esbuild'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const renderer = path.join(root, 'renderer')
const vendor = path.join(root, 'vendor', 'node_modules')
const out = path.join(root, 'dist')

if (!fs.existsSync(path.join(renderer, 'js', 'main.js'))) {
  console.error('the desktop renderer is not where this script expects it: ' + renderer)
  process.exit(1)
}

/*
 * Wipe the output first so a deleted file does not linger, but do not die on a
 * locked one: a running `wrangler dev` holds the asset directory open on
 * Windows, and failing the whole build over a file that is about to be
 * overwritten anyway is the wrong trade. Every path below is rewritten.
 */
try {
  fs.rmSync(out, { recursive: true, force: true })
} catch (err) {
  console.warn('[web] dist is partly locked (' + err.code + '); overwriting in place')
}
fs.mkdirSync(out, { recursive: true })

const copy = (from, to) => fs.copyFileSync(from, to)
const copyTree = (from, to) => fs.cpSync(from, to, { recursive: true })

/* ---- the bundle ---- */
const result = await esbuild.build({
  entryPoints: [path.join(root, 'web', 'boot.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120'],
  outfile: path.join(out, 'app.js'),
  sourcemap: true,
  /*
   * Minified on purpose: the unminified bundle was ~3.2 MB, and every load and
   * every hard refresh of the page paid for it. The source map still ships next
   * to it, so a browser's devtools shows the original modules when needed.
   */
  minify: true,
  /* markdown-it, its plugins, highlight.js and katex, vendored in this project. */
  nodePaths: [vendor],
  logLevel: 'warning',
})
if (result.errors.length) process.exit(1)

/* ---- styles, fonts, icon ---- */
fs.mkdirSync(path.join(out, 'styles'), { recursive: true })
/* Only the one UI style this build ships (DeepSeek's official site set) plus the
   structural sheets it builds on. The renderer's glass/deepseek/harness sets are
   not part of the web client any more, so they are neither linked nor copied. */
for (const file of ['tokens.css', 'base.css', 'markdown.css', 'app.css', 'site.css', 'controls.css']) {
  copy(path.join(renderer, 'styles', file), path.join(out, 'styles', file))
}
copy(path.join(root, 'web', 'web.css'), path.join(out, 'web.css'))
copy(path.join(root, 'web', 'index.html'), path.join(out, 'index.html'))
/* The admin dashboard is one self-contained page; it is copied rather than bundled
   because it shares nothing with the chat client and would only make the bundle
   bigger for the people who never open it. */
copy(path.join(root, 'web', 'admin.html'), path.join(out, 'admin.html'))
/* 小T's PyBot runtime: the worker, its Python glue, the immutable bundle and
   the licence. Served under /bot/ next to the page that starts the worker. */
copyTree(path.join(root, 'web', 'bot'), path.join(out, 'bot'))
/* Tab icons sit at the dist root next to the pages, so /favicon.svg is what a
   browser asks for when no <base> or sub-path is involved. The manifest and the
   installation icons are what a browser reads to install the page as an app;
   icon-192/icon-512/apple-touch-icon are generated from the app icon by
   scripts/make-ios-icons.py (opaque full-bleed squares, as iOS wants) and the
   icon-monochrome-* set is the manifest's purpose:"monochrome" artwork. */
for (const file of [
  'favicon.svg',
  'favicon-32.png',
  'favicon.ico',
  'apple-touch-icon.png',
  'icon-192.png',
  'icon-512.png',
  'icon-monochrome.svg',
  'icon-monochrome-192.png',
  'icon-monochrome-512.png',
  'manifest.webmanifest',
]) {
  const from = path.join(root, 'web', file)
  if (fs.existsSync(from)) copy(from, path.join(out, file))
  else console.warn('[web] missing ' + file + ' (run scripts/make-ios-icons.py or scripts/make-favicons.py)')
}
/* The notification service worker has to live at the site root: its default
   scope is its own directory, and the page registers it as ./sw.js. */
copy(path.join(root, 'web', 'sw.js'), path.join(out, 'sw.js'))

const katex = path.join(vendor, 'katex', 'dist')
if (fs.existsSync(katex)) {
  fs.mkdirSync(path.join(out, 'katex'), { recursive: true })
  copy(path.join(katex, 'katex.min.css'), path.join(out, 'katex', 'katex.min.css'))
  copyTree(path.join(katex, 'fonts'), path.join(out, 'katex', 'fonts'))
}

fs.mkdirSync(path.join(out, 'assets'), { recursive: true })
copy(path.join(renderer, 'assets', 'icon.png'), path.join(out, 'assets', 'icon.png'))

/*
 * Content-hash the CSS and JS links in the built page.
 *
 * An unchanged URL plus `Cache-Control: max-age=0, must-revalidate` is not
 * enough in practice: a browser tab restored after a shutdown (or an edge that
 * still holds the old object) can keep the previous stylesheet and run the old
 * animations until a hard refresh. A hash in the query makes every build's
 * stylesheet and bundle a new URL, so an ordinary reload cannot mix a new page
 * with an old animation. The source index.html stays unversioned; only dist is
 * rewritten.
 */
const indexFile = path.join(out, 'index.html')
if (fs.existsSync(indexFile)) {
  const html = fs.readFileSync(indexFile, 'utf8')
  const versioned = html.replace(
    /(href|src)="\.\/([^"?]+\.(?:css|js))"/g,
    (match, attribute, relative) => {
      const file = path.join(out, relative)
      if (!fs.existsSync(file)) return match
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12)
      return `${attribute}="./${relative}?v=${hash}"`
    },
  )
  fs.writeFileSync(indexFile, versioned)
}

const size = (dir) => {
  let total = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    total += entry.isDirectory() ? size(p) : fs.statSync(p).size
  }
  return total
}
console.log('[web] dist: ' + (size(out) / 1024).toFixed(0) + ' kB')
