/**
 * Session logs: complete directory scans, frame-by-frame decoding and removal.
 * Scan results distinguish an absent path from an unreadable one.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { encodeSegment, errorCode, readDirDetailed, removePathSafe, sessionIdVariants, sessionsRoot } from './core.js'

/** Compressed-log ceiling: a huge log skips the scan instead of risking a giant decode. */
const MAX_LOG_BYTES = 64 * 1024 * 1024
/** Decompressed-log ceiling: stops a small zstd bomb from exhausting memory. */
const MAX_DECODED_LOG_BYTES = 128 * 1024 * 1024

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
 * Infix of a renamed JSONL session directory awaiting asynchronous removal
 * (`@deepseek-ai/dsh-session-persistence-jsonl/src/deletion.ts`). No encoded
 * session id contains this infix because `encodeSegment` only emits `~` before
 * four uppercase hexadecimal digits.
 */
const DELETION_RESIDUE_INFIX = '~deleting-'

function isDeletionResidue(name) {
  return typeof name === 'string' && name.includes(DELETION_RESIDUE_INFIX)
}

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
      if (!session.isDirectory() || isDeletionResidue(session.name)) continue
      scan.dirs.push({ name: session.name, dir: path.join(projectDir, session.name) })
    }
  }
  return scan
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
        if (fs.lstatSync(candidate).isDirectory()) result.found.push(candidate)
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
    const outcome = removePathSafe(dir, { root: scan.root, recursive: true })
    if (outcome.removed) result.removed += 1
    else if (!outcome.missing) result.failed.push({ path: dir, error: outcome.error })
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
function decodeSessionLog(buffer, { expectZstd = false, maxDecodedBytes = MAX_DECODED_LOG_BYTES } = {}) {
  if (buffer.length === 0) return { text: '', complete: true, decodedBytes: 0 }
  if (buffer.length < 4 || !buffer.subarray(0, 4).equals(ZSTD_MAGIC)) {
    if (expectZstd) return { text: '', complete: false, decodedBytes: 0 }
    if (buffer.length > maxDecodedBytes) return { text: '', complete: false, decodedBytes: 0 }
    return { text: buffer.toString('utf8'), complete: true, decodedBytes: buffer.length }
  }
  // Node builds without the zstd API (older runtimes) cannot prove what the log
  // references: report an incomplete read so no attachment is deleted on a guess.
  if (typeof zlib.zstdDecompressSync !== 'function') return { text: '', complete: false, decodedBytes: 0 }
  const positions = [0]
  for (let at = buffer.indexOf(ZSTD_MAGIC, 1); at >= 0; at = buffer.indexOf(ZSTD_MAGIC, at + 1)) {
    positions.push(at)
  }
  const parts = []
  let totalDecoded = 0
  let index = 0
  while (index < positions.length) {
    const remaining = maxDecodedBytes - totalDecoded
    if (remaining <= 0) return { text: '', complete: false, decodedBytes: 0 }
    let next = index + 1
    let decoded = null
    while (next <= positions.length) {
      const end = next < positions.length ? positions[next] : buffer.length
      try {
        decoded = zlib.zstdDecompressSync(buffer.subarray(positions[index], end), { maxOutputLength: remaining })
        break
      } catch (error) {
        if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
          return { text: '', complete: false, decodedBytes: 0 }
        }
        next += 1
        if (next - index > 64) break
      }
    }
    if (decoded === null) return { text: '', complete: false, decodedBytes: 0 }
    totalDecoded += decoded.length
    parts.push(decoded)
    index = next
  }
  return { text: Buffer.concat(parts).toString('utf8'), complete: true, decodedBytes: totalDecoded }
}

/**
 * Read every log generation in one session directory.
 *
 * @returns `{ text, complete, sawLog, error }`. `complete: false` means the
 *   read cannot be trusted as a complete reference set: the directory itself
 *   could not be listed, or a log generation was unreadable, above
 *   MAX_LOG_BYTES, or could not be decoded in full. Only `complete: true` with
 *   `sawLog: false` proves that the directory holds no log at all.
 */
function readLogTextFromDir(dir) {
  const listing = readDirDetailed(dir)
  if (!listing.ok) {
    return { text: '', complete: false, sawLog: false, error: listing.error }
  }
  const chunks = []
  let complete = true
  let sawLog = false
  let remainingDecoded = MAX_DECODED_LOG_BYTES
  for (const entry of listing.entries) {
    if (!entry.isFile() || !LOG_FILE_RE.test(entry.name)) continue
    sawLog = true
    const filePath = path.join(dir, entry.name)
    let stat
    try {
      stat = fs.lstatSync(filePath)
    } catch {
      complete = false
      continue
    }
    if (!stat.isFile() || stat.size > MAX_LOG_BYTES) {
      complete = false
      continue
    }
    let buffer
    try {
      buffer = fs.readFileSync(filePath)
    } catch {
      complete = false
      continue
    }
    if (buffer.length > MAX_LOG_BYTES) {
      complete = false
      continue
    }
    if (remainingDecoded <= 0) {
      complete = false
      continue
    }
    const decoded = decodeSessionLog(buffer, {
      expectZstd: entry.name.endsWith('.zstd') && typeof zlib.zstdDecompressSync === 'function',
      maxDecodedBytes: remainingDecoded,
    })
    if (!decoded.complete) {
      complete = false
      continue
    }
    remainingDecoded -= decoded.decodedBytes
    chunks.push(decoded.text)
  }
  return { text: chunks.join('\n'), complete, sawLog, error: null }
}

const SHA256_REF_RE = /sha256:([0-9a-f]{64})/g

/**
 * Extract `sha256:<64 hex>` attachment references from one session directory
 * file-by-file, sharing a single decoded-byte budget and releasing each file's
 * decoded text before moving to the next.
 *
 * When `targetSet` is provided, only hashes in `targetSet` are recorded and
 * scanning stops early once every target hash has been seen.
 */
function collectLogHashesFromDir(dir, { targetSet = null } = {}) {
  const listing = readDirDetailed(dir)
  if (!listing.ok) {
    return { hashes: new Set(), complete: false, sawLog: false, error: listing.error }
  }
  const hashes = new Set()
  const filterByTarget = targetSet instanceof Set
  let complete = true
  let sawLog = false
  let remainingDecoded = MAX_DECODED_LOG_BYTES
  for (const entry of listing.entries) {
    if (!entry.isFile() || !LOG_FILE_RE.test(entry.name)) continue
    sawLog = true
    const filePath = path.join(dir, entry.name)
    let stat
    try {
      stat = fs.lstatSync(filePath)
    } catch {
      complete = false
      continue
    }
    if (!stat.isFile() || stat.size > MAX_LOG_BYTES) {
      complete = false
      continue
    }
    let buffer
    try {
      buffer = fs.readFileSync(filePath)
    } catch {
      complete = false
      continue
    }
    if (buffer.length > MAX_LOG_BYTES) {
      complete = false
      continue
    }
    if (remainingDecoded <= 0) {
      complete = false
      continue
    }
    const decoded = decodeSessionLog(buffer, {
      expectZstd: entry.name.endsWith('.zstd') && typeof zlib.zstdDecompressSync === 'function',
      maxDecodedBytes: remainingDecoded,
    })
    if (!decoded.complete) {
      complete = false
      continue
    }
    remainingDecoded -= decoded.decodedBytes
    const text = decoded.text
    if (text.includes('sha256:')) {
      SHA256_REF_RE.lastIndex = 0
      for (const match of text.matchAll(SHA256_REF_RE)) {
        const hash = match[1]
        if (!filterByTarget || targetSet.has(hash)) {
          hashes.add(hash)
          if (filterByTarget && hashes.size === targetSet.size) {
            return { hashes, complete: true, sawLog: true, error: null }
          }
        }
      }
    }
  }
  return { hashes, complete, sawLog, error: null }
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

export { DELETION_RESIDUE_INFIX }
export { isDeletionResidue }
export { sessionLogScan }
export { findSessionDirsDetailed }
export { removeSessionDirs }
export { readLogTextFromDir }
export { collectLogHashesFromDir }
export { emptyProjectDirs }
export { removeEmptyProjectDirs }
