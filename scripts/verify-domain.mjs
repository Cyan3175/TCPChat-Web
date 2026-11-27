/**
 * Check the deployed site from the outside.
 *
 *   ROOM_ADMIN=Cyanclay ROOM_ADMIN_PASSWORD=... node scripts/verify-domain.mjs https://tcpchat.dpdns.org
 *
 * Logs in as the admin, then checks the four things that make the room usable: the
 * page loads, the API answers a session, the API refuses without one, and the
 * WebSocket greets a client. Finally it counts the messages.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const base = (process.argv[2] || 'https://tcpchat.dpdns.org').replace(/\/+$/, '')
const admin = process.env.ROOM_ADMIN || 'Cyanclay'
const passwordFile = path.join(root, '.admin-password')
const password =
  process.env.ROOM_ADMIN_PASSWORD ||
  (fs.existsSync(passwordFile) ? fs.readFileSync(passwordFile, 'utf8').trim() : '')

const line = (label, value) => console.log(label.padEnd(14) + ': ' + value)

const page = await fetch(base + '/')
const html = await page.text()
line('page', page.status + ' (' + html.length + ' bytes, app.js ' + (html.includes('app.js') ? 'yes' : 'NO') + ')')

const anonymous = await fetch(base + '/api/state?limit=1')
line('anonymous', String(anonymous.status))

if (!password) {
  console.log('')
  console.log('no admin password: set ROOM_ADMIN_PASSWORD or write .admin-password')
  process.exit(1)
}

const login = await fetch(base + '/api/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: admin, password }),
})
const session = await login.json().catch(() => null)
line('login', login.status + ' ' + JSON.stringify(session && session.ok ? { name: session.name, admin: session.admin } : session))
if (!login.ok || !session || !session.ok) process.exit(1)

const auth = { Authorization: 'Bearer ' + session.token }
const health = await fetch(base + '/api/health', { headers: auth })
line('health', health.status + ' ' + (await health.text()).slice(0, 140))

const state = await fetch(base + '/api/state?limit=5', { headers: auth })
const stateBody = await state.json().catch(() => null)
line('state', state.status + ' (' + ((stateBody && stateBody.messages && stateBody.messages.length) || 0) + ' in the last page)')

const wsUrl = base.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(session.token)
const ws = new WebSocket(wsUrl)
const first = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no frame in 10s')), 10000)
  ws.addEventListener('message', (event) => {
    clearTimeout(timer)
    resolve(JSON.parse(event.data))
  })
  ws.addEventListener('error', () => reject(new Error('websocket error')))
}).catch((err) => ({ type: 'error', message: err.message }))
line('websocket', first.type + (first.type === 'hello' ? ' (' + (first.messages || []).length + ' seeded)' : ' ' + (first.message || '')))
ws.close()
