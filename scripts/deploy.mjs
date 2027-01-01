/**
 * Deploy without wrangler.
 *
 * Wrangler's HTTP client cannot reach api.cloudflare.com from this machine
 * ("fetch failed" from its own CF API client, while plain Node fetches the same
 * endpoint fine), so this drives the same REST API directly, with the OAuth
 * token wrangler already stored during login.
 *
 *   node scripts/deploy.mjs
 *
 * Idempotent: it creates what is missing and re-uploads the rest. Reads the token
 * from wrangler's config; it is never printed.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const dist = path.join(root, 'dist')

const SCRIPT = 'tcp'
const BUCKET = 'tcpchat-files'
/* The name to attach, and the zone it lives in. A hostname whose zone is not in
   this account is skipped with a message rather than failing the deploy: the
   Worker needs no zone at all, and its workers.dev address is enough to use. */
const HOSTNAMES = ['tcpchat.dpdns.org']
const API = 'https://api.cloudflare.com/client/v4'

/*
 * The access token wrangler stored at login lasts an hour; the refresh token
 * lasts far longer. A deploy days later therefore has to refresh rather than
 * assume, and the three fields it rewrites are all wrangler reads.
 */
const CONFIG = path.join(os.homedir(), 'AppData', 'Roaming', 'xdg.config', '.wrangler', 'config', 'default.toml')

const token = await (async () => {
  const text = fs.readFileSync(CONFIG, 'utf8')
  const field = (key) => {
    const hit = new RegExp(key + '\\s*=\\s*"([^"]+)"').exec(text)
    return hit ? hit[1] : null
  }
  const access = field('oauth_token')
  const expires = field('expiration_time')
  if (access && expires && new Date(expires).getTime() - Date.now() > 60_000) return access

  const response = await fetch('https://dash.cloudflare.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: field('refresh_token'),
      client_id: '54d11594-84e4-41aa-b438-e81b8fa78ee7',
    }),
  })
  const payload = await response.json()
  if (!response.ok || !payload.access_token) {
    throw new Error('token refresh failed: ' + JSON.stringify(payload).slice(0, 200))
  }
  fs.writeFileSync(CONFIG, text
    .replace(/(oauth_token\s*=\s*")[^"]+(")/, '$1' + payload.access_token + '$2')
    .replace(/(refresh_token\s*=\s*")[^"]+(")/, '$1' + (payload.refresh_token || field('refresh_token')) + '$2')
    .replace(/(expiration_time\s*=\s*")[^"]+(")/, '$1' + new Date(Date.now() + (payload.expires_in || 3600) * 1000).toISOString() + '$2'), 'utf8')
  console.log('[deploy] access token refreshed')
  return payload.access_token
})()

async function api(method, url, options = {}) {
  const response = await fetch(url.startsWith('http') ? url : API + url, {
    method,
    ...options,
    headers: { Authorization: 'Bearer ' + token, ...(options.headers || {}) },
  })
  const text = await response.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    body = { raw: text.slice(0, 300) }
  }
  if (!response.ok || body.success === false) {
    const detail = JSON.stringify(body.errors || body).slice(0, 400)
    const error = new Error(method + ' ' + url + ' -> ' + response.status + ' ' + detail)
    error.status = response.status
    throw error
  }
  return body.result
}

const step = (message) => console.log('[deploy] ' + message)

/* ---- who and where ---- */
const accounts = await api('GET', '/accounts')
const account = accounts.find((a) => a.name) || accounts[0]
step('account: ' + account.name + ' (' + account.id + ')')

/*
 * The zone that owns a hostname.
 *
 * Not simply "the last two labels": a delegated free domain like
 * tcpchat.dpdns.org is itself the zone, while chat.example.com belongs to
 * example.com. So the full name is tried first, then each parent, and the first
 * one the account actually holds wins.
 */
const zoneCache = new Map()
async function findZone(hostname) {
  const labels = hostname.split('.')
  for (let i = 0; i <= labels.length - 2; i += 1) {
    const candidate = labels.slice(i).join('.')
    if (zoneCache.has(candidate)) {
      if (zoneCache.get(candidate)) return zoneCache.get(candidate)
      continue
    }
    const found = await api('GET', '/zones?name=' + candidate)
    const zone = found[0] || null
    zoneCache.set(candidate, zone)
    if (zone) return zone
  }
  return null
}

/* ---- the seeded admin password ---- */
/*
 * The Worker creates the account "Cyanclay" on first use from ADMIN_PASSWORD, so
 * that secret is what makes an admin exist at all. It lives in a gitignored file
 * (or the environment) rather than in this script, and redeploying with the same
 * value leaves the existing account alone.
 */
const adminFile = path.join(root, '.admin-password')
let adminPassword = process.env.ROOM_ADMIN_PASSWORD
if (!adminPassword && fs.existsSync(adminFile)) adminPassword = fs.readFileSync(adminFile, 'utf8').trim()
if (!adminPassword) {
  /*
   * Never ship a hard-coded password: a fresh checkout generates a random one
   * and keeps it in the gitignored .admin-password file, so the only copy is
   * local (or in ROOM_ADMIN_PASSWORD for an explicit choice).
   */
  adminPassword = crypto.randomBytes(18).toString('base64url')
  fs.writeFileSync(adminFile, adminPassword + '\n', 'utf8')
  step('generated a random admin password (kept in .admin-password)')
} else {
  step('using the admin password from .admin-password')
}

/* ---- R2: attachments, and optional ---- */
/*
 * R2 has to be switched on once in the dashboard before its API will create a
 * bucket (error 10042). Text chat needs none of it, so a refusal here downgrades
 * the deployment instead of stopping it: the binding is simply left out, the
 * file routes answer 503, and enabling R2 later is one more run of this script.
 */
let hasR2 = false
try {
  await api('POST', '/accounts/' + account.id + '/r2/buckets', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: BUCKET }),
  })
  hasR2 = true
  step('created bucket ' + BUCKET)
} catch (err) {
  if (/already exists|10004/.test(String(err.message))) {
    hasR2 = true
    step('bucket ' + BUCKET + ' already exists')
  } else if (/10042|enable R2/i.test(String(err.message))) {
    step('R2 is not enabled on this account: deploying without file storage')
  } else {
    throw err
  }
}

/* ---- static assets ---- */
const files = []
const walk = (dir, prefix) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, prefix + '/' + entry.name)
    else files.push({ path: prefix + '/' + entry.name, full })
  }
}
walk(dist, '')
step('assets: ' + files.length + ' files')

const manifest = {}
const byHash = new Map()
/*
 * The Blob type of each upload part is the asset's Content-Type: the API takes
 * the base64 text for its content and remembers the type. Sending every part as
 * text/plain (the first version did) makes the deployed site serve HTML, CSS and
 * JavaScript as text/plain, and with nosniff the browser refuses to run the app.
 */
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
}
const contentTypeFor = (file) => CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream'
for (const file of files) {
  const bytes = fs.readFileSync(file.full)
  /* 32 hex characters, not the full 64: the assets API rejects a longer digest
     ("file hash size of 64 is too large"), and this is the content address that
     the upload session and the buckets are keyed by. */
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32)
  manifest[file.path] = { hash, size: bytes.length }
  byHash.set(hash, { bytes, type: contentTypeFor(file.path) })
}

const session = await api('POST', '/accounts/' + account.id + '/workers/scripts/' + SCRIPT + '/assets-upload-session', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ manifest }),
})

let completionToken = session.jwt
for (const bucket of session.buckets || []) {
  const form = new FormData()
  for (const hash of bucket) {
    const asset = byHash.get(hash)
    if (!asset) continue
    /* base64 text, not raw bytes: the upload endpoint is called with
       ?base64=true, so each part is the file's base64 text under its hash. Raw
       bytes there come back as an opaque 500. The Blob's type becomes the
       deployed asset's Content-Type. */
    form.append(hash, new Blob([asset.bytes.toString('base64')], { type: asset.type }), hash)
  }
  const uploaded = await api(
    'POST',
    '/accounts/' + account.id + '/workers/assets/upload?base64=true',
    { headers: { Authorization: 'Bearer ' + session.jwt }, body: form },
  )
  if (uploaded && uploaded.jwt) completionToken = uploaded.jwt
}
step('assets uploaded')

/* ---- the Worker's plain-text variables ---- */
/*
 * wrangler.toml's [vars] are part of the script's binding set. This upload
 * replaces the complete set on every run, so they have to travel in the metadata
 * as well: leaving them out silently turns the Turnstile challenge off (the site
 * key is a var), drops the dashboard allowlist and resets the R2 quota guard to
 * its defaults on the next deploy. Only the simple `KEY = "value"` subset used by
 * this file's [vars] section is parsed; a commented-out entry stays unset.
 */
function readWranglerVars(file) {
  const vars = []
  let inVars = false
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (/^\[vars\]$/i.test(trimmed)) {
      inVars = true
      continue
    }
    if (inVars && /^\[/.test(trimmed)) break
    if (!inVars || trimmed === '' || trimmed.startsWith('#')) continue
    const match = /^([A-Za-z0-9_]+)\s*=\s*"([^"]*)"\s*$/.exec(trimmed)
    if (match) vars.push({ type: 'plain_text', name: match[1], text: match[2] })
  }
  return vars
}
const wranglerVars = readWranglerVars(path.join(root, 'wrangler.toml'))
step('vars: ' + (wranglerVars.map((entry) => entry.name).join(', ') || '(none)'))

/* ---- the script itself ---- */
const moduleSource = fs.readFileSync(path.join(root, 'worker', 'src', 'index.js'), 'utf8')
const metadata = {
  main_module: 'worker.js',
  compatibility_date: '2026-01-01',
  bindings: [
    { type: 'durable_object_namespace', name: 'ROOM', class_name: 'Room' },
    ...(hasR2 ? [{ type: 'r2_bucket', name: 'FILES', bucket_name: BUCKET }] : []),
    { type: 'assets', name: 'ASSETS' },
    /* Non-secret deployment settings: Turnstile keys/hostnames, the dashboard
       allowlist and the R2 quota. */
    ...wranglerVars,
    /* The value travels in the metadata here; the /secrets call below repeats it
       so the dashboard lists it as a secret rather than an inline binding. */
    { type: 'secret_text', name: 'ADMIN_PASSWORD', text: adminPassword },
  ],
  assets: {
    jwt: completionToken,
    /* The same router settings wrangler derives from [assets]: every request
       goes through the Worker first (so /api/* and /ws can never be shadowed),
       and the Worker's own handleAsset does the index.html fallback. */
    config: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'none',
      run_worker_first: true,
    },
  },
}

const putScript = (meta) => {
  const form = new FormData()
  form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'metadata.json')
  form.append('worker.js', new Blob([moduleSource], { type: 'application/javascript+module' }), 'worker.js')
  return api('PUT', '/accounts/' + account.id + '/workers/scripts/' + SCRIPT, { body: form })
}

/*
 * The Durable Object class has to be introduced by a migration, and a migration
 * tag can only be applied once: the first upload needs it, every later one is
 * rejected for repeating it. So the first attempt carries it and a refusal falls
 * back to the plain metadata — which is also what makes this script re-runnable.
 */
let script
try {
  script = await putScript({ ...metadata, migrations: { new_tag: 'v1', new_sqlite_classes: ['Room'] } })
} catch (err) {
  if (/migration|1006[0-9]|10061/i.test(String(err.message))) {
    step('migration already applied; uploading without it')
    script = await putScript(metadata)
  } else {
    throw err
  }
}
step('script uploaded (etag ' + (script && script.etag ? script.etag.slice(0, 12) : '?') + ')')

/* ---- the secret ---- */
await api('PUT', '/accounts/' + account.id + '/workers/scripts/' + SCRIPT + '/secrets', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'ADMIN_PASSWORD', text: adminPassword, type: 'secret_text' }),
})
step('admin password stored as a secret')

/* ---- the hostnames ---- */
/*
 * A Workers *route* rather than a custom domain. Both end at the same place — the
 * hostname's traffic goes to this script — but the custom-domain endpoint
 * (/accounts/:id/workers/domains) answers 405 "Method not allowed for this
 * authentication scheme" to a wrangler OAuth token, while the route endpoint is
 * covered by workers_routes:write and works. Routes do not create DNS, so the
 * zone still needs one proxied record; the AAAA 100:: placeholder below is the
 * conventional one, since a routed Worker answers before any origin is dialled.
 */
const attached = []
for (const hostname of HOSTNAMES) {
  const zone = await findZone(hostname)
  if (!zone) {
    step('SKIPPED ' + hostname + ': no zone in this account owns it')
    continue
  }
  if (zone.status !== 'active') {
    step('SKIPPED ' + hostname + ': zone is ' + zone.status + ', not active yet')
    continue
  }
  const pattern = hostname + '/*'
  try {
    const routes = await api('GET', '/zones/' + zone.id + '/workers/routes')
    const existing = (routes || []).find((route) => route.pattern === pattern)
    if (existing) {
      if (existing.script === SCRIPT) step('route ' + pattern + ' already points at ' + SCRIPT)
      else {
        await api('PUT', '/zones/' + zone.id + '/workers/routes/' + existing.id, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pattern, script: SCRIPT }),
        })
        step('route ' + pattern + ' re-pointed at ' + SCRIPT)
      }
    } else {
      await api('POST', '/zones/' + zone.id + '/workers/routes', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pattern, script: SCRIPT }),
      })
      step('route ' + pattern + ' -> ' + SCRIPT)
    }
    attached.push(hostname)

    const records = await api('GET', '/zones/' + zone.id + '/dns_records?name=' + hostname).catch(() => [])
    if (!records || records.length === 0) {
      step('DNS for ' + hostname + ' is missing: add a proxied AAAA 100:: record in the dashboard')
    }

    /* The page's asset links are content-hashed by scripts/build-web.mjs, but the
       HTML itself has an unchanged URL. Purge the edge copy so a reload after a
       deploy gets the page that references the new hashes, not the previous
       stylesheet. A token without cache_purge still deploys; it only misses this
       convenience. */
    try {
      await api('POST', '/zones/' + zone.id + '/purge_cache', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: ['https://' + hostname + '/', 'https://' + hostname + '/index.html'],
        }),
      })
      step('cache purged for ' + hostname)
    } catch (err) {
      step('cache purge skipped for ' + hostname + ': ' + err.message)
    }
  } catch (err) {
    step('route ' + pattern + ' FAILED: ' + err.message)
  }
}

console.log('')
console.log('ADMIN:    ' + 'Cyanclay' + ' (password in .admin-password)')
for (const hostname of attached) {
  console.log('URL:      https://' + hostname + '/')
}
