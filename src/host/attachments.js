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
import fs from 'node:fs'
import path from 'node:path'
import {
  ATTACHMENT_MIN_AGE_MS,
  REFERENCE_SCAN_BUDGET_MS,
  attachmentsRoot,
  encodeSegment,
  readDirSafe,
  sessionIdVariants,
} from './util.js'
import { readLogTextFromDir, referencedAttachmentHashes, sessionLogScan } from './logs.js'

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
function makeDeletable(target) {
  try {
    fs.chmodSync(target, 0o777)
  } catch {
    /* absent or already writable */
  }
}

function removeAttachmentBlob(hash) {
  let removed = false
  for (const target of attachmentBlobPaths(hash)) {
    try {
      const stat = fs.lstatSync(target)
      makeDeletable(target)
      if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true })
      else fs.rmSync(target, { force: true })
      removed = true
    } catch {
      /* absent */
    }
  }
  return removed
}

/** Remove the hash-prefix directories left empty after blob removal. */
export function removeEmptyAttachmentDirs() {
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
export function gcSessionAttachments(sessionId, hashes) {
  const result = { candidates: hashes ? hashes.size : 0, removed: 0, keptReferenced: 0, keptFresh: 0, skipped: false }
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
    referenced = referencedAttachmentHashes(excludeNames, REFERENCE_SCAN_BUDGET_MS)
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
    if (removeAttachmentBlob(hash)) result.removed += 1
  }
  return result
}

/**
 * Global attachment GC for the maintenance tool: delete blobs no persisted
 * session log references any more. Skipped entirely when the session-log scan or
 * any log read cannot complete.
 *
 * @param [options.dryRun] report candidates without deleting anything.
 */
export function gcOrphanAttachments({ dryRun = false } = {}) {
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
    if (!log) continue
    if (!log.complete) {
      report.skipped = true
      report.reason = `log not fully readable: ${entry.name}`
      return report
    }
    report.scannedLogs += 1
    for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) referenced.add(match[1])
  }
  report.referenced = referenced.size
  for (const sub of BLOB_DIRS) {
    const base = path.join(attachmentsRoot(), sub)
    for (const prefixDir of readDirSafe(base)) {
      if (!prefixDir.isDirectory()) continue
      const prefixPath = path.join(base, prefixDir.name)
      for (const blob of readDirSafe(prefixPath)) {
        report.blobs += 1
        if (!HEX64.test(blob.name)) continue
        if (referenced.has(blob.name)) continue
        const target = path.join(prefixPath, blob.name)
        let age = null
        try {
          age = Date.now() - fs.lstatSync(target).mtimeMs
        } catch {
          continue
        }
        if (age < ATTACHMENT_MIN_AGE_MS) {
          report.keptFresh += 1
          continue
        }
        report.candidates += 1
        if (dryRun) continue
        try {
          const stat = fs.lstatSync(target)
          makeDeletable(target)
          if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true })
          else fs.rmSync(target, { force: true })
          report.removed += 1
        } catch {
          /* report only */
        }
      }
    }
  }
  if (!dryRun) report.emptyDirs = removeEmptyAttachmentDirs()
  return report
}
