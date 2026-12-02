/**
 * Path safety, identity and shared constants.
 *
 * A session id is only ever used as ONE path segment under
 * `~/.dsh/sessions/<project>/`, so the rule is path safety rather than a UUID
 * shape: reject separators, Windows-reserved characters, control characters,
 * `.` / `..`, and trailing dots or spaces (Windows strips those silently, so such
 * an id could never name a directory the scan would match).
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Carries an HTTP status plus a machine-readable `code` and optional structured
 * `details`, so the route can answer 400/404/409/500 instead of a flat 500 and
 * the caller can tell "nothing was deleted" from "partially deleted".
 */
export class DeleteError extends Error {
  constructor(message, status, code = null, details = null) {
    super(message)
    this.name = 'DeleteError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** One short, safe token for a thrown value (path errors carry a `code`). */
export function errorCode(error) {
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
export async function settleWithin(start, ms) {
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
export const MAX_LOG_BYTES = 64 * 1024 * 1024
/** A blob younger than this may belong to a turn that is still settling (or another live session). */
export const ATTACHMENT_MIN_AGE_MS = 30 * 60 * 1000
/** Overall budget for the cross-session reference scan; past it the GC is skipped. */
export const REFERENCE_SCAN_BUDGET_MS = 20000
/** Largest delete request body accepted (the payload is one session id). */
export const MAX_REQUEST_BYTES = 64 * 1024

/** Hex sha256 of a string (the spill backend names session dirs by its prefix). */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/**
 * Encode a string as one safe path segment — mirrors the JSONL persistence
 * backend: `[A-Za-z0-9._-]` survive, everything else becomes `~XXXX` (uppercase
 * hex), with `.` / `..` special-cased.
 */
export function encodeSegment(raw) {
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

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function sessionsRoot() {
  return path.join(dshHome(), 'sessions')
}

export function attachmentsRoot() {
  return path.join(dshHome(), 'attachments', 'v1')
}

/**
 * Read one directory while keeping "genuinely empty" and "could not be read"
 * apart — the distinction the destructive scans depend on. `ENOENT` counts as an
 * empty directory (nothing there yet); every other failure is `ok: false`.
 */
export function readDirDetailed(dir) {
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
export function readDirSafe(dir) {
  return readDirDetailed(dir).entries
}

const MAX_SESSION_ID_LENGTH = 200
const UNSAFE_SESSION_ID_CHARS = /[\\/:*?"<>|\u0000-\u001f]/

export function normalizeSessionId(value) {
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
export function sessionIdVariants(sessionId) {
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  return bare ? [bare, `session-${bare}`] : [sessionId]
}
