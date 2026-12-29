/**
 * Tool-output spill cleanup for one deleted session.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readDirSafe, removePathSafe, sessionIdVariants } from './core.js'

/** Hex sha256 of a string (the spill backend names session dirs by its prefix). */
function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/**
 * Tool-output spill files.
 *
 * DSH persists oversized tool output under `<spill root>/session-<sha256(id)[0..12]>`
 * and only reclaims it after `cleanupPeriodDays`, so a deleted session would leave
 * its temporary output behind. The spill root comes from the `spillStore` service
 * when present; `%TEMP%/dsh-spill-*` roots are also swept, because the backend
 * mints a fresh root per launch.
 */

const SPILL_ROOT_RE = /^dsh-spill-[A-Za-z0-9_-]{6}$/

function removeSpillDirs(ctx, sessionId) {
  const hashes = [...new Set(sessionIdVariants(sessionId).map((variant) => sha256Hex(variant).slice(0, 12)))]
  const roots = new Set()
  try {
    const store = ctx.get('spillStore')
    if (store && typeof store.root === 'string' && store.root.trim() !== '') roots.add(store.root)
  } catch {
    /* service unavailable: the temp scan below still applies */
  }
  const temp = os.tmpdir()
  for (const entry of readDirSafe(temp)) {
    if (entry.isDirectory() && SPILL_ROOT_RE.test(entry.name)) roots.add(path.join(temp, entry.name))
  }

  let removed = 0
  for (const root of roots) {
    for (const hash of hashes) {
      const dir = path.join(root, `session-${hash}`)
      try {
        if (fs.lstatSync(dir).isDirectory()) {
          const outcome = removePathSafe(dir, { root, recursive: true })
          if (outcome.removed) removed += 1
        }
      } catch {
        /* absent */
      }
    }
  }
  return removed
}

export { removeSpillDirs }
