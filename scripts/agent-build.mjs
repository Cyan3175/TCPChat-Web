/**
 * Serialised web build for parallel agents.
 *
 * Several agents edit different web sources in the same checkout; running
 * scripts/build-web.mjs concurrently would interleave writes into dist/ and
 * esbuild temp files. This wrapper takes an exclusive lock in %TEMP% and runs
 * the normal build inside it.
 *
 *   node scripts/agent-build.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const lock = path.join(os.tmpdir(), 'tcpchat-build.lock')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let fd = null
const started = Date.now()
for (;;) {
  try {
    fd = fs.openSync(lock, 'wx')
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    break
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err
    try {
      const stat = fs.statSync(lock)
      if (Date.now() - stat.mtimeMs > 180_000) fs.unlinkSync(lock)
    } catch {
      /* raced with the owner; try again */
    }
    if (Date.now() - started > 180_000) throw new Error('timed out waiting for the build lock')
    await wait(1200)
  }
}

try {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-web.mjs')], {
    cwd: root,
    stdio: 'inherit',
  })
  process.exit(result.status === null ? 1 : result.status)
} finally {
  try {
    fs.closeSync(fd)
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(lock)
  } catch {
    /* ignore */
  }
}
