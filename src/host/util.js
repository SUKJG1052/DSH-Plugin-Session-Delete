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

/** Carries an HTTP status so the route can answer 400/404/500 instead of a flat 500. */
export class DeleteError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'DeleteError'
    this.status = status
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

export function readDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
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
