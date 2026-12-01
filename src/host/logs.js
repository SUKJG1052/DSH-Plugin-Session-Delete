/**
 * Persistent session logs: locate, read (decompress), delete.
 *
 * The JSONL backend compresses every write as its own zstd frame, so a log file
 * is a CONCATENATED zstd stream and `zstdDecompressSync` only returns the first
 * frame. The frames are walked one by one here; a frame that cannot be decoded
 * marks the read `complete: false`, which callers must treat as "unknown", never
 * as "references nothing" — otherwise the attachment GC would delete a blob that
 * only this session still used.
 */
import fs from 'node:fs'
import zlib from 'node:zlib'
import path from 'node:path'
import { MAX_LOG_BYTES, encodeSegment, readDirSafe, sessionsRoot, sessionIdVariants } from './util.js'

/** zstd frame magic: 28 B5 2F FD. The backend may also write plain JSONL. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const LOG_FILE_RE = /\.jsonl(\.zstd)?$/

/** Every persisted session directory, as `{name, dir}`. */
export function sessionLogDirs() {
  const root = sessionsRoot()
  const dirs = []
  for (const project of readDirSafe(root)) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    for (const session of readDirSafe(projectDir)) {
      if (session.isDirectory()) dirs.push({ name: session.name, dir: path.join(projectDir, session.name) })
    }
  }
  return dirs
}

/** Log directories belonging to one session (either id spelling). */
export function findSessionDirs(sessionId) {
  const root = sessionsRoot()
  const wanted = new Set(sessionIdVariants(sessionId).map((variant) => encodeSegment(variant)))
  const found = []
  for (const project of readDirSafe(root)) {
    if (!project.isDirectory()) continue
    for (const name of wanted) {
      const candidate = path.join(root, project.name, name)
      try {
        if (fs.statSync(candidate).isDirectory()) found.push(candidate)
      } catch {
        /* absent */
      }
    }
  }
  return found
}

/** Remove every log directory of one session; returns whether anything was removed. */
export function removeSessionDirs(sessionId) {
  let removed = false
  for (const dir of findSessionDirs(sessionId)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      removed = true
    } catch {
      /* reported by the caller's post-check */
    }
  }
  return removed
}

/**
 * Decode one persisted log generation.
 *
 * Each frame starts with the magic bytes; a frame is decoded from its magic to
 * the next one, and a failed decode is retried against the next candidate magic
 * (a compressed payload can contain the magic by accident, and the real boundary
 * then decodes cleanly).
 */
export function decodeSessionLog(buffer) {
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
export function readLogTextFromDir(dir) {
  const chunks = []
  let complete = true
  let sawLog = false
  for (const entry of readDirSafe(dir)) {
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

/** The attachment references (`sha256:<64 hex>`) carried by a session's own log. */
export function sessionAttachmentHashes(sessionId) {
  const hashes = new Set()
  for (const dir of findSessionDirs(sessionId)) {
    const log = readLogTextFromDir(dir)
    if (!log) continue
    for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) hashes.add(match[1])
  }
  return hashes
}

/**
 * Hashes still referenced by any OTHER persisted session log. Returns `null` when
 * the scan could not complete (timeout / undecodable log): nothing may be deleted
 * then, because "absent from a partial scan" does not prove "unreferenced".
 */
export function referencedAttachmentHashes(excludeNames, budgetMs) {
  const referenced = new Set()
  const deadline = Date.now() + budgetMs
  const exclude = new Set(excludeNames)
  for (const entry of sessionLogDirs()) {
    if (Date.now() > deadline) return null
    if (exclude.has(entry.name)) continue
    const log = readLogTextFromDir(entry.dir)
    if (!log) continue
    if (!log.complete) return null
    for (const match of log.text.matchAll(/sha256:([0-9a-f]{64})/g)) referenced.add(match[1])
  }
  return referenced
}
