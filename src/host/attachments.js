/**
 * Attachment reference scanning and garbage collection.
 * Every removal is gated by a complete scan and the fresh-blob retention window.
 */
import fs from 'node:fs'
import path from 'node:path'
import { setImmediate as tickImmediate } from 'node:timers/promises'
import { attachmentsRoot, encodeSegment, errorCode, readDirDetailed, readDirSafe, sessionIdVariants } from './core.js'
import { findSessionDirsDetailed, readLogTextFromDir, sessionLogScan } from './logs.js'

/** A blob younger than this may belong to a turn that is still settling (or another live session). */
const ATTACHMENT_MIN_AGE_MS = 30 * 60 * 1000
/** Overall budget for the cross-session reference scan; past it the GC is skipped. */
const REFERENCE_SCAN_BUDGET_MS = 20000

/**
 * The attachment references (`sha256:<64 hex>`) carried by a session's own log.
 *
 * @returns a `Set` when the read was trustworthy, `null` when the directory scan
 *   or a log decode could not be completed — the caller must then skip the GC.
 */
function sessionAttachmentHashes(sessionId) {
  const dirs = findSessionDirsDetailed(sessionId)
  if (!dirs.complete) return null
  const hashes = new Set()
  for (const dir of dirs.found) {
    const log = readLogTextFromDir(dir)
    if (!log.complete) return null
    if (!log.sawLog) continue
    for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) hashes.add(match[1])
  }
  return hashes
}

/**
 * Hashes still referenced by any OTHER persisted session log. Returns `null` when
 * the scan could not complete (unreadable directory / timeout / undecodable log):
 * nothing may be deleted then, because "absent from a partial scan" does not
 * prove "unreferenced".
 */
async function referencedAttachmentHashes(excludeNames, budgetMs) {
  const scan = sessionLogScan()
  if (!scan.complete) return null
  const referenced = new Set()
  const deadline = Date.now() + budgetMs
  const exclude = new Set(excludeNames)
  for (const entry of scan.dirs) {
    if (Date.now() > deadline) return null
    if (exclude.has(entry.name)) continue
    const log = readLogTextFromDir(entry.dir)
    if (!log.complete) return null
    if (log.sawLog) {
      for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) referenced.add(match[1])
    }
    // Yield between session logs so a large history cannot starve the event loop.
    await tickImmediate()
  }
  return referenced
}

/**
 * Content-addressed attachment store (`~/.dsh/attachments/v1`).
 *
 * One encoded attachment can live in three places: `objects/<xx>/<hash>` (the
 * canonical object), `file-objects/<xx>/<hash>` (file objects) and
 * `files/<xx>/<hash>` (the directory of name aliases for a file object).
 *
 * Deleting a session must not delete a blob another session still references, so
 * every removal goes through a *complete* reference scan: when the scan cannot
 * finish, the GC is skipped and nothing is deleted. Blobs younger than
 * ATTACHMENT_MIN_AGE_MS are also kept — a live turn may still be settling.
 */

const BLOB_DIRS = ['objects', 'file-objects', 'files']
const HEX64 = /^[0-9a-f]{64}$/

function attachmentBlobPaths(hash) {
  const root = attachmentsRoot()
  const prefix = hash.slice(0, 2)
  return [
    path.join(root, 'objects', prefix, hash),
    path.join(root, 'file-objects', prefix, hash),
    path.join(root, 'files', prefix, hash),
  ]
}

/** Whether every existing blob path for one hash is old enough to delete. */
function attachmentBlobAgeMs(hash) {
  let youngest = null
  for (const target of attachmentBlobPaths(hash)) {
    try {
      const age = Date.now() - fs.lstatSync(target).mtimeMs
      if (youngest === null || age < youngest) youngest = age
    } catch {
      /* absent path */
    }
  }
  return youngest
}

/**
 * Clear the read-only attribute before deleting. dsh-attachment-local publishes
 * immutable objects with `chmod 0o444`, which is the Windows read-only attribute,
 * and Node 24's `fs.rmSync` reports EPERM for such files. Best-effort: the
 * following rm reports the real outcome.
 */
function makeDeletable(target, isDir = false) {
  try {
    fs.chmodSync(target, isDir ? 0o700 : 0o600)
  } catch {
    /* absent or already writable */
  }
  if (!isDir) return
  for (const entry of readDirSafe(target)) {
    // Never follow symlinks: chmodSync on a symlink would alter permissions outside attachments.
    if (entry.isSymbolicLink()) continue
    makeDeletable(path.join(target, entry.name), entry.isDirectory())
  }
}

/** Remove one blob path after clearing the read-only attribute. */
function removeBlobPath(target) {
  try {
    const stat = fs.lstatSync(target)
    const isDir = stat.isDirectory()
    if (!stat.isSymbolicLink()) makeDeletable(target, isDir)
    if (isDir) fs.rmSync(target, { recursive: true, force: true })
    else fs.rmSync(target, { force: true })
    return { removed: true, error: null, missing: false }
  } catch (error) {
    const code = errorCode(error)
    return { removed: false, error: code, missing: code === 'ENOENT' || code === 'ENOTDIR' }
  }
}

function removeAttachmentBlob(hash) {
  let removed = false
  const failures = []
  for (const target of attachmentBlobPaths(hash)) {
    const outcome = removeBlobPath(target)
    if (outcome.removed) removed = true
    else if (!outcome.missing) failures.push({ hash, error: outcome.error })
  }
  return { removed, failures }
}

/** Remove the hash-prefix directories left empty after blob removal. */
function removeEmptyAttachmentDirs() {
  let removed = 0
  for (const sub of BLOB_DIRS) {
    const base = path.join(attachmentsRoot(), sub)
    for (const entry of readDirSafe(base)) {
      if (!entry.isDirectory()) continue
      const prefixPath = path.join(base, entry.name)
      try {
        if (fs.readdirSync(prefixPath).length === 0) {
          fs.rmdirSync(prefixPath)
          removed += 1
        }
      } catch {
        /* keep scanning */
      }
    }
  }
  return removed
}

/**
 * Targeted GC: delete the blobs used by the deleted session only.
 *
 * @param hashes `Set` of hashes the session referenced, or `null`/`undefined`
 *   when that could not be determined — then nothing is deleted.
 * @returns `{ candidates, removed, keptReferenced, keptFresh, skipped }`; `skipped`
 *   means a scan was incomplete, so nothing was deleted.
 */
async function gcSessionAttachments(sessionId, hashes) {
  const result = { candidates: hashes ? hashes.size : 0, removed: 0, keptReferenced: 0, keptFresh: 0, skipped: false, failures: [] }
  if (!(hashes instanceof Set)) {
    // The session's own references are unknown: deleting any blob would be a guess.
    result.skipped = true
    return result
  }
  if (hashes.size === 0) return result
  let referenced
  try {
    const excludeNames = []
    for (const variant of sessionIdVariants(sessionId)) {
      try { excludeNames.push(encodeSegment(variant)) } catch { /* skip empty */ }
    }
    referenced = await referencedAttachmentHashes(excludeNames, REFERENCE_SCAN_BUDGET_MS)
  } catch {
    result.skipped = true
    return result
  }
  if (referenced === null) {
    result.skipped = true
    return result
  }
  for (const hash of hashes) {
    if (referenced.has(hash)) {
      result.keptReferenced += 1
      continue
    }
    const age = attachmentBlobAgeMs(hash)
    if (age === null) continue
    if (age < ATTACHMENT_MIN_AGE_MS) {
      result.keptFresh += 1
      continue
    }
    const removal = removeAttachmentBlob(hash)
    if (removal.removed) result.removed += 1
    for (const failure of removal.failures) result.failures.push(failure)
  }
  if (result.removed > 0) removeEmptyAttachmentDirs()
  return result
}

/**
 * Global attachment GC for the maintenance sweep: delete blobs no persisted
 * session log references any more. Skipped entirely when the session-log scan or
 * any log read cannot complete.
 *
 * @param [options.dryRun] report candidates without deleting anything.
 */
async function gcOrphanAttachments({ dryRun = false } = {}) {
  const report = {
    dryRun,
    scannedLogs: 0,
    referenced: 0,
    blobs: 0,
    candidates: 0,
    removed: 0,
    keptFresh: 0,
    emptyDirs: 0,
    skipped: false,
    reason: null,
    failures: [],
  }
  const referenced = new Set()
  const scan = sessionLogScan()
  if (!scan.complete) {
    report.skipped = true
    report.reason = 'session log scan incomplete'
    return report
  }
  const deadline = Date.now() + REFERENCE_SCAN_BUDGET_MS
  for (const entry of scan.dirs) {
    if (Date.now() > deadline) {
      report.skipped = true
      report.reason = 'reference scan budget exhausted'
      return report
    }
    const log = readLogTextFromDir(entry.dir)
    if (!log.complete) {
      report.skipped = true
      report.reason = `log not fully readable: ${entry.name}`
      return report
    }
    if (log.sawLog) {
      report.scannedLogs += 1
      for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) referenced.add(match[1])
    }
    await tickImmediate()
  }
  report.referenced = referenced.size
  for (const sub of BLOB_DIRS) {
    const base = path.join(attachmentsRoot(), sub)
    const baseRead = readDirDetailed(base)
    if (!baseRead.ok) {
      report.failures.push({ hash: null, error: baseRead.error })
      continue
    }
    for (const prefixDir of baseRead.entries) {
      if (!prefixDir.isDirectory()) continue
      const prefixPath = path.join(base, prefixDir.name)
      const prefixRead = readDirDetailed(prefixPath)
      if (!prefixRead.ok) {
        report.failures.push({ hash: null, error: prefixRead.error })
        continue
      }
      for (const blob of prefixRead.entries) {
        report.blobs += 1
        if (!HEX64.test(blob.name)) continue
        if (referenced.has(blob.name)) continue
        const target = path.join(prefixPath, blob.name)
        const age = attachmentBlobAgeMs(blob.name)
        if (age === null) continue
        if (age < ATTACHMENT_MIN_AGE_MS) {
          report.keptFresh += 1
          continue
        }
        report.candidates += 1
        if (dryRun) continue
        const outcome = removeBlobPath(target)
        if (outcome.removed) report.removed += 1
        else if (!outcome.missing) report.failures.push({ hash: blob.name, error: outcome.error })
      }
    }
  }
  if (!dryRun) report.emptyDirs = removeEmptyAttachmentDirs()
  return report
}

export { sessionAttachmentHashes }
export { gcSessionAttachments }
export { gcOrphanAttachments }
