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

/** One short printable message for a thrown value. */
const messageOf = (error) => (error && error.message ? error.message : String(error))

export { DeleteError }
export { errorCode }
export { messageOf }
export { encodeSegment }
export { normalizeSessionId }
export { sessionIdVariants }
export { readDirDetailed }
export { readDirSafe }
export { sessionsRoot }
export { attachmentsRoot }
