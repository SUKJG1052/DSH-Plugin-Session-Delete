/**
 * dsh-plugin-session-delete — host half (single file).
 *
 * Sections, top to bottom:
 *   1. Path/identity safety and shared helpers
 *   2. Session logs: locate, decode, delete (completeness-aware)
 *   3. Attachment GC and tool-output spill cleanup
 *   4. Storage state (projection cache + workspace accounting)
 *   5. Cascade cleanup (subagent tree + scheduled tasks)
 *   6. The delete chain, the session list and the residue sweep
 *   7. Plugin entry: HTTP routes, model tools and the read-only start probe
 *
 * Safety contract: an incomplete scan is "unknown", never "empty"; nothing is
 * deleted when a live session cannot be proven stopped/released; a partial
 * cascade is reported as partial. See README.md for the full contract.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as tickImmediate } from 'node:timers/promises'
import zlib from 'node:zlib'

// ============================================================================
// 1. Shared helpers and path safety
// ============================================================================

/**
 * Path safety, identity and shared constants.
 *
 * A session id is only ever used as ONE path segment under
 * `~/.dsh/sessions/<project>/`, so the rule is path safety rather than a UUID
 * shape: reject separators, Windows-reserved characters, control characters,
 * `.` / `..`, and trailing dots or spaces (Windows strips those silently, so such
 * an id could never name a directory the scan would match).
 */

/**
 * Carries an HTTP status plus a machine-readable `code` and optional structured
 * `details`, so the route can answer 400/404/409/500 instead of a flat 500 and
 * the caller can tell "nothing was deleted" from "partially deleted".
 */
class DeleteError extends Error {
  constructor(message, status, code = null, details = null) {
    super(message)
    this.name = 'DeleteError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** One short, safe token for a thrown value (path errors carry a `code`). */
function errorCode(error) {
  if (error === null || error === undefined) return 'unknown'
  if (typeof error === 'string') return error.slice(0, 200)
  if (typeof error.code === 'string' || typeof error.code === 'number') return String(error.code)
  if (typeof error.message === 'string' && error.message !== '') return error.message.slice(0, 200)
  return String(error).slice(0, 200)
}

const SETTLE_TIMEOUT = Symbol('settle-timeout')

/**
 * Await one operation for at most `ms`, reporting a timeout instead of letting it
 * look like success. `start` is a thunk so a synchronous throw is captured too.
 *
 * @returns `{ ok: true, value }` on settlement, otherwise
 *   `{ ok: false, timedOut }` — never a silent success.
 */
async function settleWithin(start, ms) {
  let timer = null
  try {
    const pending = Promise.resolve(typeof start === 'function' ? start() : start)
    const value = await Promise.race([
      pending,
      new Promise((resolve) => {
        // Never unref: the wait itself must keep the loop alive long enough to
        // time out, otherwise an awaited call would never settle.
        timer = setTimeout(() => resolve(SETTLE_TIMEOUT), ms)
      }),
    ])
    if (value === SETTLE_TIMEOUT) return { ok: false, timedOut: true, error: null, value: undefined }
    return { ok: true, timedOut: false, error: null, value }
  } catch (error) {
    return { ok: false, timedOut: false, error, value: undefined }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** Compressed-log ceiling: a huge log skips the scan instead of risking a giant decode. */
const MAX_LOG_BYTES = 64 * 1024 * 1024
/** A blob younger than this may belong to a turn that is still settling (or another live session). */
const ATTACHMENT_MIN_AGE_MS = 30 * 60 * 1000
/** Overall budget for the cross-session reference scan; past it the GC is skipped. */
const REFERENCE_SCAN_BUDGET_MS = 20000
/** Largest delete request body accepted (the payload is one session id). */
const MAX_REQUEST_BYTES = 64 * 1024

/** Hex sha256 of a string (the spill backend names session dirs by its prefix). */
function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/**
 * Encode a string as one safe path segment — mirrors the JSONL persistence
 * backend: `[A-Za-z0-9._-]` survive, everything else becomes `~XXXX` (uppercase
 * hex), with `.` / `..` special-cased.
 */
function encodeSegment(raw) {
  if (!raw) throw new Error('cannot encode empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) out += char
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function sessionsRoot() {
  return path.join(dshHome(), 'sessions')
}

function attachmentsRoot() {
  return path.join(dshHome(), 'attachments', 'v1')
}

/**
 * Read one directory while keeping "genuinely empty" and "could not be read"
 * apart — the distinction the destructive scans depend on. `ENOENT` counts as an
 * empty directory (nothing there yet); every other failure is `ok: false`.
 */
function readDirDetailed(dir) {
  try {
    return { ok: true, entries: fs.readdirSync(dir, { withFileTypes: true }), error: null, missing: false }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT') return { ok: true, entries: [], error: null, missing: true }
    return { ok: false, entries: [], error: code, missing: false }
  }
}

/**
 * Convenience view for callers that only *read* (a failed read yields no entries,
 * which can never cause a deletion). Anything that deletes must use
 * {@link readDirDetailed} or one of the structured scans built on it.
 */
function readDirSafe(dir) {
  return readDirDetailed(dir).entries
}

const MAX_SESSION_ID_LENGTH = 200
const UNSAFE_SESSION_ID_CHARS = /[\\/:*?"<>|\u0000-\u001f]/

function normalizeSessionId(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > MAX_SESSION_ID_LENGTH) return null
  if (id === '.' || id === '..') return null
  if (UNSAFE_SESSION_ID_CHARS.test(id)) return null
  if (id.endsWith('.') || id.endsWith(' ')) return null
  return id
}

/**
 * Session ids appear in two spellings across stores: the bare id and the
 * `session-` prefixed form. Clean up every spelling, whatever the id shape
 * (UUID, counter, custom).
 */
function sessionIdVariants(sessionId) {
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  return bare ? [bare, `session-${bare}`] : [sessionId]
}

// ============================================================================
// 2. Session logs
// ============================================================================

/**
 * Persistent session logs: locate, read (decompress), delete.
 *
 * The JSONL backend compresses every write as its own zstd frame, so a log file
 * is a CONCATENATED zstd stream and `zstdDecompressSync` only returns the first
 * frame. The frames are walked one by one here; a frame that cannot be decoded
 * marks the read `complete: false`, which callers must treat as "unknown", never
 * as "references nothing" — otherwise the attachment GC would delete a blob that
 * only this session still used.
 *
 * Listing is the same kind of contract: `readDirSafe()`-style empty results are
 * NOT proof that a directory is empty, so every destructive caller goes through
 * {@link sessionLogScan} / {@link findSessionDirsDetailed} and treats
 * `complete: false` as "refuse to delete".
 */

/** zstd frame magic: 28 B5 2F FD. The backend may also write plain JSONL. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const LOG_FILE_RE = /\.jsonl(\.zstd)?$/

/** Codes that mean "this path does not exist", not "this path is unknown". */
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR'])

/**
 * Scan every persisted session directory, reporting completeness.
 *
 * @returns `{ dirs, complete, failed, rootMissing }` — `failed` lists the
 *   directories that could not be read; `complete` is false when at least one
 *   could not be read, so the result is a lower bound, never an authority.
 */
function sessionLogScan() {
  const root = sessionsRoot()
  const scan = { root, dirs: [], complete: true, failed: [], rootMissing: false }
  const rootRead = readDirDetailed(root)
  if (!rootRead.ok) {
    scan.complete = false
    scan.failed.push({ path: root, error: rootRead.error })
    return scan
  }
  if (rootRead.missing) {
    scan.rootMissing = true
    return scan
  }
  for (const project of rootRead.entries) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    const projectRead = readDirDetailed(projectDir)
    if (!projectRead.ok) {
      scan.complete = false
      scan.failed.push({ path: projectDir, error: projectRead.error })
      continue
    }
    for (const session of projectRead.entries) {
      if (session.isDirectory()) scan.dirs.push({ name: session.name, dir: path.join(projectDir, session.name) })
    }
  }
  return scan
}

/** Every persisted session directory, as `{name, dir}` (read-only callers only). */
function sessionLogDirs() {
  return sessionLogScan().dirs
}

/**
 * Log directories belonging to one session (either id spelling), reporting
 * whether the scan below the sessions root could be trusted.
 */
function findSessionDirsDetailed(sessionId) {
  const root = sessionsRoot()
  const result = { root, found: [], complete: true, failed: [], rootMissing: false }
  const wanted = new Set()
  for (const variant of sessionIdVariants(sessionId)) {
    try { wanted.add(encodeSegment(variant)) } catch { /* empty id: no directory can exist */ }
  }
  const rootRead = readDirDetailed(root)
  if (!rootRead.ok) {
    result.complete = false
    result.failed.push({ path: root, error: rootRead.error })
    return result
  }
  if (rootRead.missing) {
    result.rootMissing = true
    return result
  }
  for (const project of rootRead.entries) {
    if (!project.isDirectory()) continue
    for (const name of wanted) {
      const candidate = path.join(root, project.name, name)
      try {
        if (fs.statSync(candidate).isDirectory()) result.found.push(candidate)
      } catch (error) {
        const code = errorCode(error)
        // Absent is a fact; anything else means the probe itself is unreliable.
        if (!ABSENT_CODES.has(code)) {
          result.complete = false
          result.failed.push({ path: candidate, error: code })
        }
      }
    }
  }
  return result
}

/** Log directories belonging to one session (either id spelling). */
function findSessionDirs(sessionId) {
  return findSessionDirsDetailed(sessionId).found
}

/**
 * Remove every log directory of one session.
 *
 * @returns `{ attempted, removed, failed, complete }` — `removed` counts
 *   directories actually gone, and an untrustworthy scan is reported as
 *   `complete: false` rather than "nothing to remove".
 */
function removeSessionDirs(sessionId) {
  const scan = findSessionDirsDetailed(sessionId)
  const result = { attempted: scan.found.length, removed: 0, failed: [...scan.failed], complete: scan.complete }
  for (const dir of scan.found) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      result.removed += 1
    } catch (error) {
      result.failed.push({ path: dir, error: errorCode(error) })
    }
  }
  return result
}

/**
 * Decode one persisted log generation.
 *
 * Each frame starts with the magic bytes; a frame is decoded from its magic to
 * the next one, and a failed decode is retried against the next candidate magic
 * (a compressed payload can contain the magic by accident, and the real boundary
 * then decodes cleanly).
 */
function decodeSessionLog(buffer) {
  if (buffer.length < 4 || !buffer.subarray(0, 4).equals(ZSTD_MAGIC)) {
    return { text: buffer.toString('utf8'), complete: true }
  }
  // Node builds without the zstd API (older runtimes) cannot prove what the log
  // references: report an incomplete read so no attachment is deleted on a guess.
  if (typeof zlib.zstdDecompressSync !== 'function') return { text: '', complete: false }
  const positions = [0]
  for (let at = buffer.indexOf(ZSTD_MAGIC, 1); at >= 0; at = buffer.indexOf(ZSTD_MAGIC, at + 1)) {
    positions.push(at)
  }
  const parts = []
  let index = 0
  while (index < positions.length) {
    let next = index + 1
    let decoded = null
    while (next <= positions.length) {
      const end = next < positions.length ? positions[next] : buffer.length
      try {
        decoded = zlib.zstdDecompressSync(buffer.subarray(positions[index], end))
        break
      } catch {
        next += 1
        if (next - index > 64) break
      }
    }
    if (decoded === null) return { text: Buffer.concat(parts).toString('utf8'), complete: false }
    parts.push(decoded)
    index = next
  }
  return { text: Buffer.concat(parts).toString('utf8'), complete: true }
}

/**
 * Read every log generation in one session directory.
 *
 * Returns `null` only when the directory holds no log at all (a session with no
 * content yet). A generation that could not be read in full — unreadable, or
 * above MAX_LOG_BYTES — keeps its text but marks `complete: false`.
 */
function readLogTextFromDir(dir) {
  const chunks = []
  let complete = true
  let sawLog = false
  for (const entry of readDirDetailed(dir).entries) {
    if (!entry.isFile() || !LOG_FILE_RE.test(entry.name)) continue
    sawLog = true
    let buffer
    try {
      buffer = fs.readFileSync(path.join(dir, entry.name))
    } catch {
      complete = false
      continue
    }
    if (buffer.length > MAX_LOG_BYTES) {
      complete = false
      continue
    }
    const decoded = decodeSessionLog(buffer)
    chunks.push(decoded.text)
    if (!decoded.complete) complete = false
  }
  return sawLog ? { text: chunks.join('\n'), complete } : null
}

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
    if (!log) continue
    if (!log.complete) return null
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
function referencedAttachmentHashes(excludeNames, budgetMs) {
  const scan = sessionLogScan()
  if (!scan.complete) return null
  const referenced = new Set()
  const deadline = Date.now() + budgetMs
  const exclude = new Set(excludeNames)
  for (const entry of scan.dirs) {
    if (Date.now() > deadline) return null
    if (exclude.has(entry.name)) continue
    const log = readLogTextFromDir(entry.dir)
    if (!log) continue
    if (!log.complete) return null
    for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) referenced.add(match[1])
  }
  return referenced
}

// ============================================================================
// 3. Attachments and spill files
// ============================================================================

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
function gcSessionAttachments(sessionId, hashes) {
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
function gcOrphanAttachments({ dryRun = false } = {}) {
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
/**
 * Tool-output spill files.
 *
 * DSH persists oversized tool output under `<spill root>/session-<sha256(id)[0..12]>`
 * and only reclaims it after `cleanupPeriodDays`, so a deleted session would leave
 * its temporary output behind. The spill root comes from the `spillStore` service
 * when present; `%TEMP%/dsh-spill-*` roots are also swept, because the backend
 * mints a fresh root per launch.
 */

const SPILL_ROOT_RE = /^dsh-spill-[A-Za-z0-9]{6}$/

function removeSpillDirs(ctx, sessionId) {
  const hashes = [...new Set(sessionIdVariants(sessionId).map((variant) => sha256Hex(variant).slice(0, 12)))]
  const roots = new Set()
  try {
    const store = ctx.get('spillStore')
    if (store && typeof store.root === 'string') roots.add(store.root)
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
        if (fs.statSync(dir).isDirectory()) {
          fs.rmSync(dir, { recursive: true, force: true })
          removed += 1
        }
      } catch {
        /* absent */
      }
    }
  }
  return removed
}

// ============================================================================
// 4. Storage state
// ============================================================================

/**
 * Storage-state removal: the projection-cache row and the workspace accounting.
 *
 * The projection cache is not the grouping authority, so its row goes right after
 * the log. The workspace accounting IS the grouping authority — it is cleared
 * only after the log is confirmed gone, otherwise a half-deleted session could
 * fall out of its group into "Ungrouped".
 *
 * The registry keeps its own in-memory snapshot and writes that snapshot back on
 * every pin/archive, so the registry API is always preferred; the raw
 * storageDomain write stays as a fallback for profiles without it. Every read of
 * the registry is guarded: before it starts, its getters throw.
 */

/** The projection-cache `sessions` table, or `null` when the service is absent. */
function projectionTable(ctx) {
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return null
  try {
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return null
    const table = domain.table('sessions')
    return table && typeof table.delete === 'function' ? table : null
  } catch {
    return null
  }
}

/**
 * Whether the projection cache still holds a row for this session.
 *
 * @returns `true` / `false`, or `null` when a table exists but cannot be read
 *   (unknown, never "absent"). A profile without the domain has no rows, so the
 *   answer is a fact rather than an assumption.
 */
async function projectionRowExists(ctx, sessionId) {
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return false
  let table = null
  try {
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return false
    table = domain.table('sessions')
  } catch {
    return false
  }
  if (!table || typeof table.get !== 'function') return null
  try {
    for (const variant of sessionIdVariants(sessionId)) {
      if (table.get(variant) !== undefined) return true
    }
    return false
  } catch {
    return null
  }
}

/** Remove the session's projection-cache row (table `sessions` of the domain). */
async function removeProjectionRows(ctx, sessionId) {
  const table = projectionTable(ctx)
  if (!table) return false
  let removed = false
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      if (typeof table.get === 'function' && table.get(variant) === undefined) continue
      await table.delete(variant)
      removed = true
    } catch {
      /* try the other spelling */
    }
  }
  return removed
}

const asStrings = (value) => (Array.isArray(value) ? value.map(String) : [])

/** Guarded read of the registry's global pin set (it throws before startup). */
function pinnedSet(registry) {
  try {
    return asStrings(registry.pinnedSessionIds)
  } catch {
    return []
  }
}

/** Guarded read of the registry's global archive set (it throws before startup). */
function archivedSet(registry) {
  try {
    return asStrings(registry.archivedSessionIds)
  } catch {
    return []
  }
}

/** Guarded read of the registry's workspace list (it throws before startup). */
function workspaceList(registry) {
  try {
    return typeof registry.list === 'function' ? registry.list() || [] : []
  } catch {
    return []
  }
}

function detachedEverywhere(list, variants) {
  for (const workspace of list || []) {
    let ids = []
    try {
      ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map(String) : []
    } catch {
      continue
    }
    if (variants.some((variant) => ids.includes(variant))) return false
  }
  return true
}

/**
 * Clear the session from its workspace accounting (ownership, pin and archive
 * sets). Returns whether anything actually changed — `unpinSession` on an absent
 * id is a silent no-op, so every step is verified against the registry state
 * instead of being assumed.
 */
async function cleanupWorkspaceAccounting(ctx, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const registry = ctx.get('workspaceRegistry')
  let removed = false

  if (registry) {
    // 1. Workspace ownership: detach the session from every workspace that lists it.
    const before = workspaceList(registry)
    for (const workspace of before) {
      if (!workspace || typeof workspace.detachSession !== 'function') continue
      let ids = []
      try {
        ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : []
      } catch {
        continue
      }
      for (const variant of variants) {
        if (!ids.includes(variant)) continue
        try {
          await workspace.detachSession(variant)
        } catch {
          /* the post-check below reports the real outcome */
        }
      }
    }
    if (!detachedEverywhere(before, variants)) removed = true

    // 2. Global pin / archive sets: verify by re-reading, not by "no throw".
    const pinnedBefore = pinnedSet(registry)
    const archivedBefore = archivedSet(registry)
    for (const variant of variants) {
      if (pinnedBefore.includes(variant) && typeof registry.unpinSession === 'function') {
        try { await registry.unpinSession(variant) } catch { /* post-check */ }
      }
      if (archivedBefore.includes(variant) && typeof registry.unarchiveSession === 'function') {
        try { await registry.unarchiveSession(variant) } catch { /* post-check */ }
      }
    }
    const pinnedAfter = pinnedSet(registry)
    const archivedAfter = archivedSet(registry)
    if (variants.some((variant) => pinnedBefore.includes(variant) && !pinnedAfter.includes(variant))) removed = true
    if (variants.some((variant) => archivedBefore.includes(variant) && !archivedAfter.includes(variant))) removed = true
    if (detachedEverywhere(workspaceList(registry), variants) && !detachedEverywhere(before, variants)) removed = true
  }

  // 3. Raw fallback for profiles without the registry service (or when nothing
  //    above registered a change): write the accounting rows directly.
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return removed
  let domain
  try {
    domain = storageDomain.get('workspace')
  } catch {
    return removed
  }
  try {
    if (domain && typeof domain.table === 'function') {
      const table = domain.table('workspaces')
      if (table && typeof table.entries === 'function') {
        for (const [workspaceId, record] of table.entries()) {
          const ids = record && Array.isArray(record.sessionIds) ? record.sessionIds : null
          if (!ids) continue
          const ghosts = ids.filter((id) => variants.includes(id))
          if (ghosts.length === 0) continue
          await table.put(workspaceId, { ...record, sessionIds: ids.filter((id) => !variants.includes(id)) })
          removed = true
        }
      }
    }
  } catch {
    /* accounting is best-effort at this point */
  }
  try {
    const globalHandle = domain && domain.global
    if (globalHandle && typeof globalHandle.get === 'function' && typeof globalHandle.set === 'function') {
      const state = globalHandle.get()
      if (state && typeof state === 'object') {
        const next = { ...state }
        let changed = false
        if (Array.isArray(state.archivedSessionIds)) {
          const kept = state.archivedSessionIds.filter((id) => !variants.includes(id))
          if (kept.length !== state.archivedSessionIds.length) { next.archivedSessionIds = kept; changed = true }
        }
        if (Array.isArray(state.pinnedSessionIds)) {
          const kept = state.pinnedSessionIds.filter((id) => !variants.includes(id))
          if (kept.length !== state.pinnedSessionIds.length) { next.pinnedSessionIds = kept; changed = true }
        }
        if (changed) {
          await globalHandle.set(next)
          removed = true
        }
      }
    }
  } catch {
    /* accounting is best-effort at this point */
  }
  return removed
}

/**
 * Project directories that hold no session anymore.
 *
 * Only a proven-empty listing counts: a directory that cannot be read is not
 * reported, and its presence never causes a deletion.
 */
function emptyProjectDirs() {
  const root = sessionsRoot()
  const empty = []
  for (const entry of readDirDetailed(root).entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(root, entry.name)
    try {
      if (fs.readdirSync(dir).length === 0) empty.push(dir)
    } catch {
      /* keep scanning: an unreadable directory is not empty */
    }
  }
  return empty
}

/** Drop project directories left empty by the deletion. */
function removeEmptyProjectDirs() {
  let removed = 0
  for (const dir of emptyProjectDirs()) {
    try {
      fs.rmdirSync(dir)
      removed += 1
    } catch {
      /* keep scanning */
    }
  }
  return removed
}

// ============================================================================
// 5. Cascade cleanup
// ============================================================================

/**
 * Cascade cleanup: a session's subagent tree and the scheduled tasks that target
 * it.
 *
 * Both services are optional and both are read defensively — a profile without
 * `dsh-subagent` / `dsh-schedule` reports the service as unavailable instead of
 * failing the delete. Child sessions are deleted through the same core path as
 * the parent (passed in as `deleteChild`), so their logs, projection rows,
 * workspace accounting and residue go away exactly like the parent's; the
 * caller's visited set stops the recursion from ever looping.
 *
 * Neither function swallows a failure: the result is a structured report
 * (`found` / `deleted` / `failed` / `skipped`), because "attempted" is not
 * "deleted" and the parent must be able to say that it only partly succeeded.
 */

/** Fresh cascade report shape, so every caller renders the same fields. */
function emptyCascadeReport() {
  return { available: false, found: 0, deleted: 0, failed: [], skipped: [] }
}

/** Delete every scheduled task that names this session (it would fire into nothing). */
async function cleanupSchedules(ctx, sessionId) {
  const report = emptyCascadeReport()
  const schedule = ctx.get('schedule')
  if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') return report
  report.available = true

  let tasks
  try {
    tasks = await schedule.catalog()
  } catch (error) {
    report.failed.push({ id: null, stage: 'catalog', error: errorCode(error) })
    return report
  }

  const variants = sessionIdVariants(sessionId)
  const seen = new Set()
  for (const task of tasks || []) {
    if (!task || typeof task.id !== 'string' || task.id === '') continue
    if (seen.has(task.id)) {
      report.skipped.push({ id: task.id, reason: 'duplicate' })
      continue
    }
    seen.add(task.id)
    const named = [
      task.target && typeof task.target.sessionId === 'string' ? task.target.sessionId : null,
      ...(Array.isArray(task.involvedSessionIds) ? task.involvedSessionIds : []),
    ].filter((value) => typeof value === 'string')
    if (!named.some((value) => variants.includes(value))) continue
    report.found += 1
    try {
      const result = await schedule.edit({ id: task.id, action: 'delete' })
      // 0.3 answers a non-mutating miss with `{ code: 'schedule_not_found' }`
      // instead of throwing, and a successful removal with `{ deleted: true }`.
      // Neither is assumed: an answer that confirms nothing is reported as a
      // failure, so "attempted" never counts as "deleted".
      if (result === undefined || result === null || (typeof result === 'object' && result.deleted === true)) {
        report.deleted += 1
      } else if (typeof result === 'object' && result.code === 'schedule_not_found') {
        report.skipped.push({ id: task.id, reason: 'not-found' })
      } else {
        report.failed.push({
          id: task.id,
          stage: 'delete',
          error: typeof result === 'object' && typeof result.code === 'string' ? result.code : 'delete-unconfirmed',
        })
      }
    } catch (error) {
      report.failed.push({ id: task.id, stage: 'delete', error: errorCode(error) })
    }
  }
  return report
}

/**
 * Delete this session's subagent subtree.
 *
 * @returns `{ available, found, deleted, failed, skipped }` — descendants found,
 *   child sessions actually removed, and one entry per item that could not be
 *   removed or was deliberately skipped (duplicate, not-a-session).
 */
async function cleanupSubagents(ctx, sessionId, deleteChild) {
  const report = emptyCascadeReport()
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function') return report
  report.available = true

  let descendants
  try {
    descendants = await subagents.listDescendants(sessionId)
  } catch (error) {
    report.failed.push({ id: null, stage: 'list-descendants', error: errorCode(error) })
    return report
  }

  const children = []
  const seen = new Set()
  for (const entry of descendants || []) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '') continue
    // Diagnostics are not sessions; they carry no log of their own.
    if (entry.kind === 'diagnostic') {
      report.skipped.push({ id: entry.id, reason: 'diagnostic' })
      continue
    }
    if (seen.has(entry.id)) {
      report.skipped.push({ id: entry.id, reason: 'duplicate' })
      continue
    }
    seen.add(entry.id)
    children.push(entry.id)
  }
  report.found = children.length

  for (const id of children) {
    if (typeof subagents.interrupt === 'function') {
      try { subagents.interrupt(id, { kind: 'user' }) } catch { /* already settled */ }
    }
  }

  if (typeof deleteChild !== 'function') return report
  for (const id of children) {
    try {
      const result = await deleteChild(id)
      if (result && result.ok === false) {
        report.failed.push({ id, stage: 'delete', error: (result.error && errorCode(result.error)) || 'not-deleted' })
      } else if (result && result.duplicate) {
        report.skipped.push({ id, reason: 'duplicate' })
      } else {
        report.deleted += 1
      }
    } catch (error) {
      report.failed.push({ id, stage: 'delete', error: errorCode(error) })
    }
  }
  return report
}

// ============================================================================
// 6. Delete chain, session list and residue sweep
// ============================================================================

/**
 * The delete chain, the session list and the residue sweep.
 *
 * Two invariants drive the order below:
 *
 *   1. Nothing irreversible happens until the live work is provably stopped.
 *      A cancel request, a settled `whenIdle()`, a released runtime scope and a
 *      released session/writer lease are recorded separately; a timeout in any
 *      of them aborts BEFORE any directory, projection row or accounting entry
 *      is touched (a timeout is "unknown", never "done").
 *   2. The log is the authority. It is deleted and then VERIFIED gone before the
 *      workspace accounting is cleared, so a half-deleted session cannot fall
 *      out of its group into "Ungrouped".
 *
 * Steps:
 *   a. probe: prove the session exists and that the sessions root is readable —
 *      an unreadable root is "unknown", and an unknown scan deletes nothing;
 *   b. stop live work: kill owned background jobs (`ctx.jobs`), cancel the live
 *      agent (`ctx.agents`), await quiescence (time-boxed, never "assumed"),
 *      dispose its runtime scope when it exposes one;
 *   c. cascade: delete the subagent subtree and the scheduled tasks that target
 *      the session, collecting a structured per-item report;
 *   d. flush the session, then release its runtime/persistence/store owners:
 *      detach it from `ctx.sessions` (which fires `session/disposed`, closing
 *      the persistence write handle and releasing `SessionWriteLease`), and
 *      confirm the registry no longer holds it;
 *   e. read the session's attachment references while its log still exists;
 *   f. remove the persisted log directory, drop the projection-cache row and
 *      remove the log again (a mid-flight dispose can recreate it);
 *   g. verify the log is really gone — otherwise fail here, BEFORE touching the
 *      workspace accounting;
 *   h. clear the workspace accounting (ownership, pin, archive);
 *   i. residue: spill dirs, attachments only this session referenced, empty dirs.
 *
 * Any failure inside steps c–g is reported item by item; the result carries
 * `complete: false` and the caller must not present it as full success.
 *
 * Failure policy (deliberate):
 *   - a stop failure (step b) or a release failure (step d) aborts BEFORE any
 *     deletion, because the session only becomes deletable once its writer is
 *     provably gone;
 *   - a cascade failure (step c) never blocks the parent: a child session's log
 *     and a scheduled task are independent of the parent's own log, so the
 *     parent is still deleted and the report says `complete: false`;
 *   - a log failure (steps f–g) aborts before the workspace accounting, so the
 *     session keeps its group and can be retried.
 */

/** Time-boxed quiescence: a stuck driver must never block the deletion forever. */
const DEFAULT_STOP_TIMEOUT_MS = 15000
/** Time-boxed scope disposal, for the same reason. */
const DEFAULT_DISPOSE_TIMEOUT_MS = 5000
/** Safety cap on one cascade run, so a pathological graph cannot fan out forever. */
const MAX_CASCADE_SESSIONS = 200
/** Rounds of "remove the log, wait a tick, check again" before giving up. */
const LOG_VERIFY_ROUNDS = 3

/**
 * One delete per session at a time: a second request must not race the first
 * into the same directory, and a timed-out wait must never have a background
 * continuation still deleting when the caller retries.
 */
const inFlight = new Map()

const deletionKey = (sessionId) => (sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId)

function claimDeletion(sessionId) {
  const key = deletionKey(sessionId)
  if (inFlight.has(key)) {
    throw new DeleteError(`a deletion of session ${sessionId} is already running`, 409, 'delete-in-progress')
  }
  inFlight.set(key, true)
}

function releaseDeletion(sessionId) {
  inFlight.delete(deletionKey(sessionId))
}

/** Kill any active background jobs owned by `sessionId` via `ctx.jobs`. */
function stopSessionJobs(ctx, sessionId) {
  const report = { killed: 0, failed: [] }
  const jobs = ctx.get('jobs')
  if (!jobs || typeof jobs.list !== 'function' || typeof jobs.kill !== 'function') return report
  for (const variant of sessionIdVariants(sessionId)) {
    let listed = []
    try {
      listed = jobs.list(variant) || []
    } catch (error) {
      report.failed.push({ id: variant, error: errorCode(error) })
      continue
    }
    for (const job of listed) {
      if (!job || job.owner !== variant) continue
      if (job.status !== 'running' && job.status !== 'stopping') continue
      try {
        if (jobs.kill(job.id, variant, 'session deleted') === 'requested') report.killed += 1
      } catch (error) {
        report.failed.push({ id: job.id, error: errorCode(error) })
      }
    }
  }
  return report
}

/**
 * The runtime-scope disposer an agent exposes, when its owner provides one.
 *
 * DSH 0.3's `Agent` surface exposes no scope: the supported teardown is the
 * creator-owned `AgentHandle.dispose()`, which a third party never holds. "No
 * disposer" is therefore a normal answer, not a failure — the release check that
 * follows (the session left the store) is what proves the writer is gone. The
 * agent's Cordis fiber is deliberately NOT used as a fallback: disposing it is
 * not an agent teardown, so it would let the report claim a stop nobody verified.
 */
function pickScopeDisposer(agent) {
  try {
    const scope = agent.scope
    if (scope && typeof scope.dispose === 'function') return { kind: 'scope', run: () => scope.dispose() }
  } catch {
    /* property getter rejected */
  }
  return null
}

/**
 * Stop the session's live work and report exactly which confirmations were
 * obtained. `blocked` is set when a destructive continuation must not happen.
 */
async function stopLiveWork(ctx, sessionId, limits) {
  const jobs = stopSessionJobs(ctx, sessionId)
  const agent = {
    matched: false,
    sessionId: null,
    cancelRequested: false,
    cancelError: null,
    idle: 'absent',
    idleError: null,
    scope: 'absent',
    scopeKind: null,
    scopeError: null,
  }
  const warnings = []
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return { blocked: null, agent, jobs, warnings }

  let live = null
  let matchedId = null
  for (const variant of sessionIdVariants(sessionId)) {
    try { live = agents.get(variant) } catch { live = null }
    if (live) {
      matchedId = variant
      break
    }
  }
  if (!live) return { blocked: null, agent, jobs, warnings }

  agent.matched = true
  agent.sessionId = matchedId

  if (typeof live.cancel === 'function') {
    try {
      live.cancel({ kind: 'user' })
      agent.cancelRequested = true
    } catch (error) {
      agent.cancelError = errorCode(error)
    }
  }

  if (typeof live.whenIdle === 'function') {
    const settled = await settleWithin(() => live.whenIdle(), limits.stopTimeoutMs)
    if (settled.ok) {
      agent.idle = 'confirmed'
    } else if (settled.timedOut) {
      agent.idle = 'timeout'
      agent.idleError = `still active after ${limits.stopTimeoutMs}ms`
    } else {
      agent.idle = 'error'
      agent.idleError = errorCode(settled.error)
    }
  } else {
    agent.idle = 'unavailable'
    warnings.push('whenIdle-unavailable')
  }
  if (agent.idle === 'timeout' || agent.idle === 'error') {
    return { blocked: agent.idle === 'timeout' ? 'agent-idle-timeout' : 'agent-idle-error', agent, jobs, warnings }
  }

  const disposer = pickScopeDisposer(live)
  if (!disposer) {
    agent.scope = 'not-exposed'
  } else {
    agent.scopeKind = disposer.kind
    const settled = await settleWithin(disposer.run, limits.disposeTimeoutMs)
    if (settled.ok) {
      agent.scope = 'confirmed'
    } else if (settled.timedOut) {
      agent.scope = 'timeout'
      agent.scopeError = `not disposed after ${limits.disposeTimeoutMs}ms`
    } else {
      agent.scope = 'error'
      agent.scopeError = errorCode(settled.error)
    }
  }
  if (agent.scope === 'timeout' || agent.scope === 'error') {
    return { blocked: agent.scope === 'timeout' ? 'agent-scope-timeout' : 'agent-scope-error', agent, jobs, warnings }
  }
  return { blocked: null, agent, jobs, warnings }
}

/** Drain pending writes while the session is still alive. */
async function flushSessionIfLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') return false
  let flushed = false
  for (const variant of sessionIdVariants(sessionId)) {
    let session
    try { session = sessions.get(variant) } catch { session = undefined }
    if (!session) continue
    if (typeof sessions.flush === 'function') {
      try {
        await sessions.flush(session)
        flushed = true
      } catch {
        /* the log removal below still applies */
      }
    }
  }
  return flushed
}

/**
 * Remove the session from the in-memory store so host lists stop returning it and
 * `session/disposed` fires (closing any open persistence write handle & lease).
 *
 * The store entry carries the only detach capability: `entry.detach()` is the
 * `enter()` closure that removes the entry AND emits the paired disposal. A raw
 * `store.delete()` is never used as a fallback — it would drop the entry without
 * the event, leaving the write handle open so a later flush recreates the log.
 * When a live session cannot be detached at all, the delete aborts here, before
 * any byte is removed.
 */
function detachLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions) return false
  const store = sessions.store
  if (!store || typeof store.get !== 'function') return false
  const detachEntered = typeof sessions.detachEntered === 'function' ? (entry) => sessions.detachEntered(entry) : null
  let detached = false
  for (const variant of sessionIdVariants(sessionId)) {
    let entry
    try { entry = store.get(variant) } catch { entry = undefined }
    if (entry === undefined) continue
    let failure = null
    if (typeof entry.detach === 'function') {
      try {
        entry.detach()
        detached = true
        continue
      } catch (error) {
        failure = errorCode(error)
      }
    }
    if (detachEntered) {
      try {
        detachEntered(entry)
        detached = true
        continue
      } catch (error) {
        failure = errorCode(error)
      }
    }
    throw new DeleteError(
      failure === null
        ? `session ${sessionId} is live but this DSH store exposes no detach capability; nothing was deleted`
        : `session ${sessionId} could not be detached from the live store (${failure}); nothing was deleted`,
      409,
      'detach-unsupported',
      { stage: 'release', session: { present: true, detached: false, lease: 'unconfirmed' }, error: failure },
    )
  }
  return detached
}

/**
 * Re-read the session registry to prove the live session (and with it the writer
 * handle / `SessionWriteLease`) is really released.
 */
async function verifySessionRelease(ctx, sessionId, detached) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') {
    return { present: false, detached, lease: 'not-applicable' }
  }
  let present = false
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      if (sessions.get(variant) !== undefined) present = true
    } catch (error) {
      return { present: null, detached, lease: 'unknown', error: errorCode(error) }
    }
  }
  return { present, detached, lease: present ? 'unconfirmed' : 'released' }
}

/**
 * Facts about the target before anything is deleted. `exists: null` means it
 * could not be proven either way; `dirs.complete: false` means the sessions root
 * could not be fully read, which must abort the delete.
 */
async function probeSession(ctx, sessionId) {
  const dirs = findSessionDirsDetailed(sessionId)

  let live = false
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.get === 'function') {
    for (const variant of sessionIdVariants(sessionId)) {
      try {
        if (sessions.get(variant) !== undefined) {
          live = true
          break
        }
      } catch {
        live = null
        break
      }
    }
  }

  const projection = await projectionRowExists(ctx, sessionId)

  let exists
  if (dirs.found.length > 0 || live === true || projection === true) exists = true
  else if (live === null || projection === null) exists = null
  else exists = false
  return { dirs, live, projection, exists }
}

function resolveLimits(options) {
  const asMs = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Number(value) : fallback)
  return {
    stopTimeoutMs: asMs(options.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS),
    disposeTimeoutMs: asMs(options.disposeTimeoutMs, DEFAULT_DISPOSE_TIMEOUT_MS),
  }
}

function emptyCascade() {
  return {
    childSessions: 0,
    deletedChildIds: [],
    failedChildIds: [],
    subagents: emptyCascadeReport(),
    schedules: emptyCascadeReport(),
  }
}

function duplicateResult(sessionId) {
  return {
    ok: true,
    complete: true,
    partial: false,
    duplicate: true,
    sessionId,
    agent: { matched: false, sessionId: null, cancelRequested: false, idle: 'absent', scope: 'absent' },
    jobs: { killed: 0, failed: [] },
    session: { present: false, detached: false, lease: 'not-applicable' },
    flushed: false,
    detached: false,
    cascade: emptyCascade(),
    storage: { logRemoved: false, logVerified: false, projRemoved: false, workspaceRemoved: false },
    residue: { spillRemoved: 0, attachments: null, emptyDirsRemoved: 0 },
    failures: [],
    skipped: [],
  }
}

/**
 * Delete one session end to end.
 *
 * @param {object} ctx        plugin context
 * @param {string} rawId      session id, bare or `session-` prefixed
 * @param {object} [options]  `visited` (cascade guard), `cascade` (false for a
 *   child), `stopTimeoutMs` / `disposeTimeoutMs` (bounds for the stop phase)
 * @throws {DeleteError} 400 invalid id, 404 not found, 409 not stopped /
 *   already running / still held, 500 unreadable scan or log not removed.
 *   A thrown error never means "fully deleted": `details` says what happened.
 */
async function deleteSessionCore(ctx, rawId, options = {}) {
  const sessionId = normalizeSessionId(rawId)
  if (sessionId === null) {
    throw new DeleteError(`invalid session id: ${String(rawId).slice(0, 80)}`, 400, 'invalid-id')
  }
  const visited = options.visited instanceof Set ? options.visited : new Set()
  if (visited.has(sessionId)) return duplicateResult(sessionId)

  claimDeletion(sessionId)
  visited.add(sessionId)
  try {
    return await runDeletion(ctx, sessionId, {
      visited,
      cascade: options.cascade !== false,
      limits: resolveLimits(options),
    })
  } finally {
    releaseDeletion(sessionId)
  }
}

async function runDeletion(ctx, sessionId, { visited, cascade: cascadeEnabled, limits }) {
  const failures = []
  const skipped = []
  const warnings = []

  // (a) Prove existence and that the scan below the sessions root can be trusted.
  const probe = await probeSession(ctx, sessionId)
  if (!probe.dirs.complete) {
    throw new DeleteError(
      `cannot verify session ${sessionId}: the session directory scan is incomplete`,
      500,
      'scan-incomplete',
      { stage: 'probe', failed: probe.dirs.failed },
    )
  }
  if (probe.exists === false) throw new DeleteError(`session not found: ${sessionId}`, 404, 'not-found')

  // (b) Stop live work. A timeout here means "not stopped", so stop before any
  // deletion: the user can retry, and nothing has been lost meanwhile.
  const live = await stopLiveWork(ctx, sessionId, limits)
  warnings.push(...live.warnings)
  if (live.blocked !== null) {
    throw new DeleteError(
      `session ${sessionId} was not stopped cleanly (${live.blocked}); nothing was deleted`,
      409,
      live.blocked,
      { stage: 'stop', agent: live.agent, jobs: live.jobs },
    )
  }

  // (c) Cascade: children and scheduled tasks belong to this session.
  const cascade = emptyCascade()
  if (cascadeEnabled && visited.size < MAX_CASCADE_SESSIONS) {
    const childResults = []
    cascade.subagents = await cleanupSubagents(ctx, sessionId, async (childId) => {
      const child = await deleteSessionCore(ctx, childId, { visited, cascade: false, limits })
      childResults.push(child)
      if (child && child.sessionId && !child.duplicate) cascade.deletedChildIds.push(child.sessionId)
      return child
    })
    cascade.childSessions = cascade.subagents.deleted
    for (const failure of cascade.subagents.failed) {
      failures.push({ stage: 'subagent', id: failure.id, error: failure.error })
    }
    for (const entry of cascade.subagents.skipped) {
      skipped.push({ stage: 'subagent', id: entry.id, reason: entry.reason })
    }
    cascade.failedChildIds = cascade.subagents.failed.map((entry) => entry.id).filter((id) => typeof id === 'string')
    // A child that reports its own partial failure makes this parent partial too.
    for (const child of childResults) {
      if (!child || !Array.isArray(child.failures)) continue
      for (const failure of child.failures) {
        failures.push({ stage: `child ${failure.stage}`, id: child.sessionId, error: failure.error })
      }
    }
  } else if (cascadeEnabled) {
    skipped.push({ stage: 'cascade', id: sessionId, reason: 'cascade-limit' })
  }
  cascade.schedules = await cleanupSchedules(ctx, sessionId)
  for (const failure of cascade.schedules.failed) {
    failures.push({ stage: 'schedule', id: failure.id, error: failure.error })
  }
  for (const entry of cascade.schedules.skipped) {
    skipped.push({ stage: 'schedule', id: entry.id, reason: entry.reason })
  }
  if (!cascade.subagents.available) warnings.push('subagent-service-unavailable')
  if (!cascade.schedules.available) warnings.push('schedule-service-unavailable')

  // (d) Flush, detach, and verify the live session (and its write handle) is gone.
  const flushed = await flushSessionIfLive(ctx, sessionId)
  const detached = detachLiveSession(ctx, sessionId)
  if (detached || live.agent.matched) await tickImmediate()
  const session = await verifySessionRelease(ctx, sessionId, detached)
  // 'not-applicable' means there is no session registry at all; everything else
  // has to be a confirmed release, or the log may still be recreated by a writer.
  if (session.lease !== 'released' && session.lease !== 'not-applicable') {
    throw new DeleteError(
      `session ${sessionId} is still held by a live writer (${session.lease}); its log was not deleted`,
      409,
      'session-release-unconfirmed',
      { stage: 'release', session, agent: live.agent, cascade },
    )
  }

  // (e) Attachment references, read while the log still exists. `null` means
  // "unknown", which skips the GC instead of guessing.
  let attachmentHashes = null
  try {
    attachmentHashes = sessionAttachmentHashes(sessionId)
  } catch {
    attachmentHashes = null
  }

  // (f) Remove the log directory, then the projection-cache row, then the log
  // again: a mid-flight dispose may recreate the directory.
  let removal = removeSessionDirs(sessionId)
  const projRemoved = await removeProjectionRows(ctx, sessionId)
  let verification = findSessionDirsDetailed(sessionId)
  for (let round = 1; round <= LOG_VERIFY_ROUNDS; round += 1) {
    if (verification.complete && verification.found.length === 0) break
    await tickImmediate()
    const retry = removeSessionDirs(sessionId)
    removal = {
      attempted: removal.attempted + retry.attempted,
      removed: removal.removed + retry.removed,
      failed: [...removal.failed, ...retry.failed],
      complete: removal.complete && retry.complete,
    }
    verification = findSessionDirsDetailed(sessionId)
  }

  // (g) Verify BEFORE touching the grouping authority.
  const logVerified = verification.complete && verification.found.length === 0
  if (!logVerified) {
    throw new DeleteError(
      verification.complete
        ? `session files could not be fully removed: ${verification.found.join(', ')}`
        : 'the session log directory could not be verified as removed',
      500,
      verification.complete ? 'log-removal-failed' : 'log-verify-failed',
      {
        stage: 'log',
        remaining: verification.found,
        failed: [...removal.failed, ...verification.failed],
        logRemoved: removal.removed > 0,
        projRemoved,
        session,
        agent: live.agent,
        cascade,
      },
    )
  }

  // (h) Workspace accounting, only now that the log is really gone.
  const workspaceRemoved = await cleanupWorkspaceAccounting(ctx, sessionId)

  const dirRemoved = removal.removed > 0
  const deletedSomething = dirRemoved
    || projRemoved
    || workspaceRemoved
    || detached
    || live.agent.matched
    || cascade.childSessions > 0
    || cascade.schedules.deleted > 0
  if (!deletedSomething) throw new DeleteError(`session not found: ${sessionId}`, 404, 'not-found')

  // (i) Secondary copies: best-effort, the session is already gone.
  const residue = { spillRemoved: 0, attachments: null, emptyDirsRemoved: 0 }
  try {
    residue.spillRemoved = removeSpillDirs(ctx, sessionId)
  } catch {
    warnings.push('spill-cleanup-failed')
  }
  try {
    residue.attachments = gcSessionAttachments(sessionId, attachmentHashes)
  } catch {
    warnings.push('attachment-cleanup-failed')
  }
  try {
    residue.emptyDirsRemoved = removeEmptyProjectDirs()
  } catch {
    warnings.push('empty-dir-cleanup-failed')
  }
  for (const failure of live.jobs.failed) failures.push({ stage: 'job', id: failure.id, error: failure.error })
  if (residue.attachments && residue.attachments.skipped) warnings.push('attachment-gc-skipped')

  const complete = failures.length === 0
  return {
    ok: true,
    complete,
    partial: !complete,
    sessionId,
    agent: live.agent,
    jobs: live.jobs,
    session,
    flushed,
    detached,
    cascade,
    storage: { logRemoved: dirRemoved, logVerified, projRemoved, workspaceRemoved },
    residue,
    failures,
    skipped,
    warnings,
  }
}

/** Lightweight `{sessionId, title, running}` list from the projection cache. */
async function listSessions(ctx) {
  const sessions = []
  const agents = ctx.get('agents')
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return sessions
  let table
  try {
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return sessions
    table = domain.table('sessions')
  } catch {
    return sessions
  }
  if (!table || typeof table.entries !== 'function') return sessions
  try {
    for (const [id, record] of table.entries()) {
      if (!record || typeof record !== 'object') continue
      const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
      const title = rows.title && rows.title.val
      let running = false
      try {
        running = Boolean(agents && typeof agents.get === 'function' && agents.get(id))
      } catch {
        running = false
      }
      sessions.push({
        sessionId: id,
        title: typeof title === 'string' ? title : null,
        createdAt: record.identity && record.identity.createdAt ? record.identity.createdAt : null,
        running,
      })
    }
  } catch {
    /* a broken projection table reports what it could read */
  }
  return sessions
}

/** Whether a session id still exists on disk (encoded path segment, either spelling). */
function existsOnDisk(storedNames, id) {
  return sessionIdVariants(id).some((variant) => {
    try {
      return storedNames.has(encodeSegment(variant))
    } catch {
      return false
    }
  })
}

/**
 * Clean residue of half-deleted sessions: ghost ids in the workspace accounting,
 * projection rows without a log, empty directories, and (opt-in) orphaned
 * attachments. Defaults to a dry run.
 *
 * The sweep is only an authority when it could READ everything it judges:
 *  - a sessions-root scan that failed (permissions, wrong DSH_HOME, a file where
 *    a directory belongs) marks the sweep `incomplete` and deletes nothing;
 *  - an empty but readable sessions root is reported as skipped, never as
 *    "every projection row is an orphan";
 *  - candidates, actual removals, skips and failures are reported separately, so
 *    "attempted" can never be read as "deleted".
 */
async function sweepOrphans(ctx, { dryRun = true, attachments = false } = {}) {
  const scan = sessionLogScan()
  const report = {
    dryRun,
    applied: false,
    skipped: false,
    incomplete: false,
    reason: null,
    scan: { root: scan.root, sessionDirs: scan.dirs.length, failed: scan.failed },
    candidates: { checked: 0, projRows: [], accounting: [], emptyDirs: [], attachments: null },
    removed: { projRows: 0, accounting: 0, emptyDirs: 0, attachments: null },
    failures: [],
    // Flat counters kept for older callers.
    checked: 0,
    accountingRemoved: 0,
    projRowsRemoved: 0,
    emptyDirsRemoved: 0,
    attachments: null,
  }

  if (!scan.complete) {
    report.skipped = true
    report.incomplete = true
    report.reason = 'the sessions root could not be fully read, so nothing was swept'
    return report
  }
  if (scan.dirs.length === 0) {
    report.skipped = true
    report.reason = 'the sessions root holds no session directory'
    return report
  }

  const stored = new Set(scan.dirs.map((entry) => entry.name))

  // Projection rows without a log. A missing table means no rows, not unknown.
  const table = projectionTable(ctx)
  if (table && typeof table.entries === 'function') {
    let rows
    try {
      rows = Array.from(table.entries())
    } catch (error) {
      rows = null
      report.incomplete = true
      report.failures.push({ part: 'projcache', id: null, error: errorCode(error) })
    }
    for (const [id] of rows || []) {
      report.candidates.checked += 1
      report.checked += 1
      if (existsOnDisk(stored, id)) continue
      report.candidates.projRows.push(id)
      if (dryRun) continue
      try {
        await table.delete(id)
      } catch (error) {
        report.failures.push({ part: 'projcache', id, error: errorCode(error) })
        continue
      }
      const stillThere = typeof table.get === 'function' ? table.get(id) !== undefined : false
      if (stillThere) {
        report.failures.push({ part: 'projcache', id, error: 'row-still-present' })
        continue
      }
      report.removed.projRows += 1
      report.projRowsRemoved += 1
    }
  }

  // Ghost ids in the workspace accounting, through the registry when present.
  const registry = ctx.get('workspaceRegistry')
  if (registry) {
    let pinned = []
    let archived = []
    let workspaces = []
    let readsOk = true
    try { pinned = asStrings(registry.pinnedSessionIds) } catch { readsOk = false }
    try { archived = asStrings(registry.archivedSessionIds) } catch { readsOk = false }
    try { workspaces = typeof registry.list === 'function' ? registry.list() || [] : [] } catch { readsOk = false }
    if (!readsOk) {
      report.incomplete = true
      report.failures.push({ part: 'accounting', id: null, error: 'registry-read-failed' })
    } else {
      const members = []
      for (const workspace of workspaces) {
        let ids = []
        try { ids = asStrings(workspace && workspace.sessionIds) } catch { continue }
        for (const id of ids) members.push({ workspace, id })
      }

      const accountingCandidates = [
        ...pinned.map((id) => ({ kind: 'pin', id })),
        ...archived.map((id) => ({ kind: 'archive', id })),
        ...members.map(({ id }) => ({ kind: 'workspace', id })),
      ].filter((entry) => !existsOnDisk(stored, entry.id))

      for (const entry of accountingCandidates) {
        report.candidates.accounting.push(entry)
        report.candidates.checked += 1
        report.checked += 1
      }

      if (!dryRun) {
        for (const entry of accountingCandidates) {
          const changed = await applyAccountingRemoval(registry, entry)
          if (changed === true) {
            report.removed.accounting += 1
            report.accountingRemoved += 1
          } else if (changed !== false) {
            report.failures.push({ part: 'accounting', id: entry.id, error: changed })
          }
        }
      }
    }
  }

  const emptyDirs = emptyProjectDirs()
  report.candidates.emptyDirs = emptyDirs
  if (!dryRun) {
    for (const dir of emptyDirs) {
      try {
        fs.rmdirSync(dir)
        report.removed.emptyDirs += 1
        report.emptyDirsRemoved += 1
      } catch (error) {
        report.failures.push({ part: 'empty-dir', id: dir, error: errorCode(error) })
      }
    }
  }

  if (attachments) {
    try {
      const result = gcOrphanAttachments({ dryRun })
      report.candidates.attachments = result
      if (!dryRun) report.removed.attachments = result
      report.attachments = result
      if (result.skipped) {
        report.incomplete = true
        if (!report.reason) report.reason = result.reason || 'attachment reference scan incomplete'
      }
    } catch (error) {
      report.failures.push({ part: 'attachments', id: null, error: errorCode(error) })
      report.incomplete = true
    }
  }

  report.applied = !dryRun && (
    report.removed.projRows > 0
    || report.removed.accounting > 0
    || report.removed.emptyDirs > 0
    || Boolean(report.removed.attachments && report.removed.attachments.removed > 0)
  )
  return report
}

/**
 * Remove one accounting entry and verify it against the registry's own state.
 *
 * @returns `true` when the entry is gone, `false` when there was nothing to
 *   remove, or an error code string when the removal could not be confirmed.
 */
async function applyAccountingRemoval(registry, { kind, id }) {
  try {
    if (kind === 'pin') {
      if (typeof registry.unpinSession !== 'function') return 'unpin-unavailable'
      if (!asStrings(registry.pinnedSessionIds).includes(id)) return false
      await registry.unpinSession(id)
      return asStrings(registry.pinnedSessionIds).includes(id) ? 'pin-still-present' : true
    }
    if (kind === 'archive') {
      if (typeof registry.unarchiveSession !== 'function') return 'unarchive-unavailable'
      if (!asStrings(registry.archivedSessionIds).includes(id)) return false
      await registry.unarchiveSession(id)
      return asStrings(registry.archivedSessionIds).includes(id) ? 'archive-still-present' : true
    }
    let listed = false
    for (const workspace of typeof registry.list === 'function' ? registry.list() || [] : []) {
      let ids = []
      try { ids = asStrings(workspace && workspace.sessionIds) } catch { continue }
      if (!ids.includes(id)) continue
      listed = true
      if (typeof workspace.detachSession === 'function') await workspace.detachSession(id)
    }
    if (!listed) return false
    for (const workspace of typeof registry.list === 'function' ? registry.list() || [] : []) {
      let ids = []
      try { ids = asStrings(workspace && workspace.sessionIds) } catch { continue }
      if (ids.includes(id)) return 'workspace-still-lists-session'
    }
    return true
  } catch (error) {
    return errorCode(error)
  }
}

// ============================================================================
// 7. Plugin entry: routes, tools and start probe
// ============================================================================

/**
 * Plugin entry (host half).
 *
 * Registers
 *   GET/HEAD /api/chameleon.session.list   — session list for the client's title→id
 *                                            resolution and its stale-state sweep
 *   POST     /api/chameleon.session.delete — the delete the dialog calls
 * and two model tools:
 *   workbench_session_delete               — delete one session (with cascade)
 *   workbench_session_gc                   — clean residue, dry run by default
 * plus one read-only residue probe per start.
 *
 * The routes go through `connection.fetch`, which serves exact routes under
 * `/api/` with the host's own admission checks (origin fence + cookie/token, and
 * owner-only). A profile without the connection carrier simply has no HTTP
 * surface: the tools keep working.
 *
 * Nothing destructive runs on its own: the start-time probe only reports what a
 * user-initiated `workbench_session_gc` would clean, keeping the dry-run → apply
 * two-step flow in human hands.
 */

/**
 * Tool definitions are registered as plain `ToolDefinition` objects.
 *
 * DSH 0.3 resolves a plugin's bare `@deepseek-ai/*` imports from the plugin's
 * own module path, and a `link:` install has no such path — that made an
 * `import { defineTool } from '@deepseek-ai/dsh-tools'` fail the whole host half
 * with ERR_MODULE_NOT_FOUND. `defineTool` only converts a parameter spec into
 * JSON Schema and rejects invalid arguments, so both are done here instead: the
 * plugin stays dependency-free and loads from any install layout.
 */
function defineModelTool({ name, description, parameters, execute }) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters || {})) {
    properties[key] = { type: spec.type, description: spec.description }
    if (spec.required === true) required.push(key)
  }
  // Same shape DSH's own `defineTool` compiles a parameter spec into: an
  // object-rooted schema with no extra required keys when nothing is required.
  const schema = { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
  return {
    name,
    description,
    parameters: schema,
    output: {
      schema: { type: 'string' },
      render: (args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const value = await execute(args || {})
      return typeof value === 'string' ? value : String(value)
    },
  }
}

/** The argument violations the host would have rejected, in one plain sentence. */
function invalidArgs(name, violations) {
  return `${name} rejected its arguments: ${violations.join('; ')}`
}

const name = 'chameleon-session-delete'
const inject = ['tools']

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

const statusOf = (error) => (error instanceof DeleteError && typeof error.status === 'number' ? error.status : 500)

const messageOf = (error) => (error && error.message ? error.message : String(error))

/** Reject an oversized body before it is buffered. */
function bodyTooLarge(request) {
  const header = request.headers.get('content-length')
  if (header === null) return false
  const length = Number(header)
  return Number.isFinite(length) && length > MAX_REQUEST_BYTES
}

/** `{ ok:false, error, code, details }` so a caller can tell why and how far it got. */
function errorBody(error) {
  const body = { ok: false, error: messageOf(error) }
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') body.code = error.code
    if (error.details !== null && error.details !== undefined) body.details = error.details
  }
  return body
}

function formatAttachments(report) {
  if (!report) return 'not-scanned'
  const base = `removed=${report.removed}, keptReferenced=${report.keptReferenced}, keptFresh=${report.keptFresh}`
  return report.skipped ? `${base}, skipped=incomplete-scan` : base
}

function formatSide(label, report) {
  const parts = [`${label}=${report.deleted}/${report.found}`]
  if (report.failed.length > 0) parts.push(`failed=${report.failed.length}`)
  if (report.skipped.length > 0) parts.push(`skipped=${report.skipped.length}`)
  if (!report.available) parts.push('service-unavailable')
  return parts.join(',')
}

/** Human summary: complete vs partial first, then each stage, then every failure. */
function formatDeleteReport(result) {
  const status = result.complete ? 'complete' : `PARTIAL — ${result.failures.length} item(s) failed`
  const lines = [
    `Deleted ${result.sessionId}: ${status}.`,
    `Agent: matched=${result.agent.matched}, cancel=${result.agent.cancelRequested}, idle=${result.agent.idle}, scope=${result.agent.scope}${result.agent.idleError ? ` (${result.agent.idleError})` : ''}${result.agent.scopeError ? ` (${result.agent.scopeError})` : ''}`,
    `Session: flushed=${result.flushed}, detached=${result.detached}, lease=${result.session.lease}`,
    `Cascade: ${formatSide('subagents', result.cascade.subagents)}; ${formatSide('schedules', result.cascade.schedules)}; childSessions=${result.cascade.childSessions}`,
    `Storage: log=${result.storage.logRemoved ? 'removed' : 'absent'}${result.storage.logVerified ? '+verified' : ' (unverified)'}, projcache=${result.storage.projRemoved ? 'removed' : 'absent'}, workspace=${result.storage.workspaceRemoved ? 'cleared' : 'unchanged'}`,
    `Residue: spill=${result.residue.spillRemoved}, attachments=${formatAttachments(result.residue.attachments)}, emptyDirs=${result.residue.emptyDirsRemoved}`,
  ]
  if (result.jobs.killed > 0 || result.jobs.failed.length > 0) {
    lines.push(`Jobs: killed=${result.jobs.killed}, failed=${result.jobs.failed.length}`)
  }
  if (result.warnings.length > 0) lines.push(`Warnings: ${result.warnings.join(', ')}`)
  if (result.skipped.length > 0) {
    lines.push(`Skipped: ${result.skipped.map((entry) => `${entry.stage}${entry.id ? `(${entry.id})` : ''}=${entry.reason}`).join(', ')}`)
  }
  if (result.failures.length > 0) {
    lines.push('Failures (rerun the delete to retry them; data already removed cannot be restored):')
    for (const failure of result.failures) {
      lines.push(`- ${failure.stage}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
    }
  }
  return lines.join('\n')
}

/** A thrown delete never means "fully deleted": say where it stopped. */
function formatDeleteFailure(error) {
  const lines = [`Delete failed: ${messageOf(error)}`]
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') lines.push(`Code: ${error.code}`)
    const details = error.details
    if (details && typeof details === 'object') {
      if (details.stage) lines.push(`Stopped at: ${details.stage} — no later step ran.`)
      if (details.agent) lines.push(`Agent: matched=${details.agent.matched}, idle=${details.agent.idle}, scope=${details.agent.scope}`)
      if (details.session && details.session.lease) lines.push(`Session lease: ${details.session.lease}`)
      if (details.cascade) {
        lines.push(`Cascade before the failure: childSessions=${details.cascade.childSessions}, schedules=${details.cascade.schedules ? details.cascade.schedules.deleted : 0}`)
      }
      if (Array.isArray(details.remaining) && details.remaining.length > 0) {
        lines.push(`Still on disk: ${details.remaining.join(', ')}`)
      }
      if (Array.isArray(details.failed) && details.failed.length > 0) {
        lines.push(`File errors: ${details.failed.map((entry) => `${entry.path || entry.id || '?'} (${entry.error})`).join(', ')}`)
      }
    }
  }
  return lines.join('\n')
}

function formatGcReport(result, dryRun) {
  if (result.skipped) return `Skipped: ${result.reason || 'nothing to sweep'}`
  const candidateProj = result.candidates.projRows.length
  const candidateAccounting = result.candidates.accounting.length
  const candidateDirs = result.candidates.emptyDirs.length
  const lines = [
    `${dryRun ? 'Dry run' : 'Applied'}: sessionDirs=${result.scan.sessionDirs}, checked=${result.candidates.checked}`,
    `Candidates: projRows=${candidateProj}, accounting=${candidateAccounting}, emptyDirs=${candidateDirs}`,
    `${dryRun ? 'Would remove' : 'Removed'}: projRows=${dryRun ? candidateProj : result.removed.projRows}, accounting=${dryRun ? candidateAccounting : result.removed.accounting}, emptyDirs=${dryRun ? candidateDirs : result.removed.emptyDirs}`,
  ]
  const attachments = result.candidates.attachments
  if (attachments) {
    const label = dryRun ? 'Attachment candidates' : 'Attachments'
    lines.push(`${label}: blobs=${attachments.blobs}, ${dryRun ? 'candidates' : 'removed'}=${dryRun ? attachments.candidates : attachments.removed}, keptFresh=${attachments.keptFresh}, emptyDirs=${attachments.emptyDirs}${attachments.skipped ? `, skipped=incomplete-scan (${attachments.reason || 'unknown'})` : ''}`)
  }
  if (result.incomplete) lines.push(`Incomplete: ${result.reason || 'part of the scan could not be verified; affected parts were skipped'}`)
  if (result.failures.length > 0) {
    lines.push('Failures:')
    for (const failure of result.failures) lines.push(`- ${failure.part}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
  }
  if (dryRun) lines.push('Run again with dryRun:false to apply.')
  return lines.join('\n')
}

function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    scope.connection.fetch.register({
      path: '/api/chameleon.session.list',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return json({ ok: true, sessions: await listSessions(ctx) })
        } catch (error) {
          return json(errorBody(error), 500)
        }
      },
    })

    scope.connection.fetch.register({
      path: '/api/chameleon.session.delete',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (bodyTooLarge(request)) return json({ ok: false, error: 'request body too large' }, 413)
        let sessionId
        try {
          const body = await request.json()
          sessionId = body && body.sessionId
        } catch {
          return json({ ok: false, error: 'invalid JSON body' }, 400)
        }
        if (typeof sessionId !== 'string' || sessionId === '') {
          return json({ ok: false, error: 'sessionId required' }, 400)
        }
        try {
          return json(await deleteSessionCore(ctx, sessionId))
        } catch (error) {
          return json(errorBody(error), statusOf(error))
        }
      },
    })
  })

  ctx.tools.register(defineModelTool({
    name: 'workbench_session_delete',
    description: 'Permanently delete one session: stops its agent (aborting if it cannot be proven idle), deletes its subagent sessions, removes scheduled tasks that target it, and clears the session log, projection cache and workspace accounting, plus spill files and attachments only that session referenced. Returns complete or PARTIAL with per-item failures; there is no undo.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target session ID (bare or session- prefixed).' },
    },
    async execute({ sessionId }) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        return invalidArgs('workbench_session_delete', ['sessionId must be a non-empty string'])
      }
      try {
        return formatDeleteReport(await deleteSessionCore(ctx, sessionId))
      } catch (error) {
        return formatDeleteFailure(error)
      }
    },
  }))

  ctx.tools.register(defineModelTool({
    name: 'workbench_session_gc',
    description: 'Clean residue of half-deleted sessions: ghost ids in the workspace accounting, projection rows without a log, empty project directories, and (attachments=true) attachment blobs no session log references any more. Reports candidates, actual removals and failures separately; skipped entirely when the sessions root cannot be read. Dry run unless dryRun:false.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Report only (default true).' },
      attachments: { type: 'boolean', description: 'Also sweep orphaned attachment blobs (slower; default false).' },
    },
    async execute({ dryRun = true, attachments = false }) {
      if (typeof dryRun !== 'boolean' || typeof attachments !== 'boolean') {
        return invalidArgs('workbench_session_gc', ['dryRun and attachments must be booleans'])
      }
      try {
        return formatGcReport(await sweepOrphans(ctx, { dryRun, attachments }), dryRun)
      } catch (error) {
        return `GC failed: ${messageOf(error)}`
      }
    },
  }))

  // One read-only probe per start: residue from older versions or manual cleanup
  // is invisible to the user until something lists it. It never applies changes —
  // cleanup stays a user-initiated, dry-run-first tool call.
  ctx.inject(['storageDomain', 'workspaceRegistry'], (scope) => {
    scope.effect(() => {
      const timer = setTimeout(() => {
        sweepOrphans(scope, { dryRun: true })
          .then((report) => {
            if (report.skipped || report.incomplete) return
            const total = report.candidates.projRows.length
              + report.candidates.accounting.length
              + report.candidates.emptyDirs.length
            if (total === 0) return
            try {
              scope.logger.info(`chameleon-session-delete: ${total} residue item(s) found; run workbench_session_gc (dry run first, then dryRun:false) to clean them`)
            } catch {
              /* logging is optional */
            }
          })
          .catch(() => { /* a probe never fails the plugin */ })
      }, 10000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    })
  })
}

// Internal exports exist for the local regression harness; the plugin loader
// only reads name / inject / apply.
export { name, inject, apply, deleteSessionCore, listSessions, sweepOrphans, encodeSegment }
