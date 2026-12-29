/**
 * Host safety primitives: error shape, path and identity rules, directory reads.
 * No business logic and no imports from other plugin modules.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
    const isSafe = (code >= 0x41 && code <= 0x5a) // A-Z
      || (code >= 0x61 && code <= 0x7a) // a-z
      || (code >= 0x30 && code <= 0x39) // 0-9
      || code === 0x2e // .
      || code === 0x5f // _
      || code === 0x2d // -
    if (isSafe) out += raw[index]
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return path.resolve(configured || path.join(os.homedir(), '.dsh'))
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
const UNSAFE_SESSION_ID_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function normalizeSessionId(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > MAX_SESSION_ID_LENGTH) return null
  if (id === '.' || id === '..') return null
  if (UNSAFE_SESSION_ID_CHARS.test(id)) return null
  if (id.endsWith('.') || id.endsWith(' ')) return null
  if (WINDOWS_RESERVED_NAME_RE.test(id)) return null
  return id
}

/**
 * Canonical deduplication key for a session id: strips a single leading
 * `session-` prefix when non-empty remainder follows.
 */
function canonicalSessionKey(sessionId) {
  if (typeof sessionId !== 'string') return ''
  return sessionId.startsWith('session-') && sessionId.length > 'session-'.length
    ? sessionId.slice('session-'.length)
    : sessionId
}

/** Whether `targetPath` strictly resides inside `parentDir`. */
function isPathInside(parentDir, targetPath) {
  const base = path.resolve(parentDir)
  const target = path.resolve(targetPath)
  const rel = path.relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Clear read-only attributes before deleting. Never follows symlinks and guards
 * recursion depth against pathological directory trees.
 */
function makeDeletable(target, isDir = false, maxDepth = 32) {
  if (maxDepth < 0) return
  try {
    fs.chmodSync(target, isDir ? 0o700 : 0o600)
  } catch {
    /* absent or already writable */
  }
  if (!isDir) return
  for (const entry of readDirSafe(target)) {
    if (entry.isSymbolicLink()) continue
    makeDeletable(path.join(target, entry.name), entry.isDirectory(), maxDepth - 1)
  }
}

/**
 * Safely remove one file or directory, optionally enforcing containment inside
 * `root` and clearing Windows read-only attributes without following symlinks.
 */
function removePathSafe(target, { root = null, recursive = false } = {}) {
  if (root !== null && !isPathInside(root, target)) {
    return { removed: false, error: 'path-outside-root', missing: false }
  }
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    const code = errorCode(error)
    return { removed: false, error: code, missing: code === 'ENOENT' || code === 'ENOTDIR' }
  }
  const isDir = stat.isDirectory()
  const isLink = stat.isSymbolicLink()
  if (isDir && !recursive) {
    return { removed: false, error: 'unexpected-directory', missing: false }
  }
  if (!isLink && (isDir || (stat.mode & 0o200) === 0)) {
    makeDeletable(target, isDir)
  }
  const rmOptions = isDir ? { recursive: true, force: true } : { force: true }
  try {
    fs.rmSync(target, rmOptions)
    return { removed: true, error: null, missing: false }
  } catch (error) {
    const code = errorCode(error)
    if (!isLink && (code === 'EPERM' || code === 'EACCES')) {
      makeDeletable(target, isDir)
      try {
        fs.rmSync(target, rmOptions)
        return { removed: true, error: null, missing: false }
      } catch (retryError) {
        const retryCode = errorCode(retryError)
        return { removed: false, error: retryCode, missing: retryCode === 'ENOENT' || retryCode === 'ENOTDIR' }
      }
    }
    return { removed: false, error: code, missing: code === 'ENOENT' || code === 'ENOTDIR' }
  }
}

const SETTLE_TIMEOUT = Symbol('settle-timeout')

/**
 * Await one operation for at most `ms`, reporting a timeout instead of letting it
 * look like success. Attaches a `.catch(() => {})` on timeout so a late
 * rejection can never trigger an unhandledRejection crash.
 */
async function settleWithin(start, ms) {
  let timer = null
  let pending = null
  try {
    pending = Promise.resolve(typeof start === 'function' ? start() : start)
    const budget = Number.isFinite(ms) ? Math.max(0, ms) : 0
    const value = await Promise.race([
      pending,
      new Promise((resolve) => {
        // Never unref: the wait itself must keep the loop alive long enough to
        // time out, otherwise an awaited call would never settle.
        timer = setTimeout(() => resolve(SETTLE_TIMEOUT), budget)
      }),
    ])
    if (value === SETTLE_TIMEOUT) {
      pending.catch(() => {})
      return { ok: false, timedOut: true, error: null, value: undefined }
    }
    return { ok: true, timedOut: false, error: null, value }
  } catch (error) {
    return { ok: false, timedOut: false, error, value: undefined }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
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

/** One short printable message for a thrown value. */
const messageOf = (error) => (error && error.message ? error.message : String(error))

export { DeleteError }
export { errorCode }
export { messageOf }
export { encodeSegment }
export { normalizeSessionId }
export { canonicalSessionKey }
export { sessionIdVariants }
export { isPathInside }
export { makeDeletable }
export { removePathSafe }
export { SETTLE_TIMEOUT }
export { settleWithin }
export { readDirDetailed }
export { readDirSafe }
export { sessionsRoot }
export { attachmentsRoot }
