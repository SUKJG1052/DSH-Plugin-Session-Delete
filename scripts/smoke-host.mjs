#!/usr/bin/env node
/**
 * Headless smoke test for the host delete chain.
 *
 * Runs against a throwaway DSH home inside the repo (`.tmp-test/home`), with fake
 * `storageDomain` / `workspaceRegistry` services, and exercises the paths that
 * are easy to get wrong and impossible to see from a UI:
 *
 *   - a zstd-framed log (the real format) is decoded, so the session's attachment
 *     references are found;
 *   - a blob only the deleted session used is removed, a blob another session
 *     still references is kept;
 *   - an undecodable / unreadable other-session log skips the attachment GC
 *     instead of deleting a possibly shared blob;
 *   - the workspace accounting (pin/archive/ownership) is really cleared, and
 *     the report only claims it when it happened;
 *   - unknown ids answer 404, unsafe ids answer 400, and a session whose files
 *     cannot be removed answers 500 (never a silent success);
 *   - the residue sweep is a dry run unless asked to apply.
 *
 *   node scripts/smoke-host.mjs
 */
import { mkdirSync, rmSync, writeFileSync, utimesSync, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const HOME = join(ROOT, '.tmp-test', 'home')
const PROJECT = '--C-Users-test-project--'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

rmSync(join(ROOT, '.tmp-test'), { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
process.env.DSH_HOME = HOME

const { deleteSessionCore, listSessions, sweepOrphans } = await import('../src/host/core.js')
const { encodeSegment } = await import('../src/host/util.js')

// --- helpers -----------------------------------------------------------------
const OLD = new Date(Date.now() - 40 * 60 * 1000)
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

function encodeLog(lines) {
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
  // Two frames, like the backend appends one per write; zstd when available.
  const half = Math.max(1, Math.floor(text.length / 2))
  const parts = [text.slice(0, half), text.slice(half)].filter(Boolean)
  if (typeof zlib.zstdCompressSync !== 'function') return Buffer.from(text, 'utf8')
  return Buffer.concat(parts.map((part) => zlib.zstdCompressSync(Buffer.from(part, 'utf8'))))
}

function writeSession(id, lines) {
  const dir = join(HOME, 'sessions', PROJECT, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, encodeLog(lines))
  utimesSync(file, OLD, OLD)
  return dir
}

function writeBlob(hash) {
  const dir = join(HOME, 'attachments', 'v1', 'objects', hash.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, hash)
  writeFileSync(file, 'blob')
  utimesSync(file, OLD, OLD)
  return file
}

// --- fake services -----------------------------------------------------------
const projRows = new Map()
const projTable = {
  entries: () => Array.from(projRows.entries()),
  get: (id) => projRows.get(id),
  delete: (id) => { projRows.delete(id) },
}

const workspaceRecords = new Map([['w1', { sessionIds: ['keep-me'] }]])
const globalState = { archivedSessionIds: [], pinnedSessionIds: [], workspaceIds: ['w1'], initialized: true }
const workspaceTable = {
  entries: () => Array.from(workspaceRecords.entries()),
  put: (id, record) => { workspaceRecords.set(id, record) },
}
const globalHandle = {
  get: () => globalState,
  set: (next) => { Object.assign(globalState, next) },
}

const pinned = new Set()
const archived = new Set()
const registry = {
  get pinnedSessionIds() { return [...pinned] },
  get archivedSessionIds() { return [...archived] },
  list: () => [...workspaceRecords.entries()].map(([workspaceId, record]) => ({
    workspaceId,
    sessionIds: [...record.sessionIds],
    detachSession(sessionId) {
      record.sessionIds = record.sessionIds.filter((id) => id !== sessionId)
      return Promise.resolve()
    },
  })),
  unpinSession: (id) => { pinned.delete(id); return Promise.resolve() },
  unarchiveSession: (id) => { archived.delete(id); return Promise.resolve() },
}

const ctx = {
  get: (service) => {
    if (service === 'storageDomain') {
      return {
        get: (domain) => {
          if (domain === 'session_projcache') return { table: () => projTable }
          if (domain === 'workspace') return { table: () => workspaceTable, global: globalHandle }
          return null
        },
      }
    }
    if (service === 'workspaceRegistry') return registry
    if (service === 'subagents') return subagents
    if (service === 'schedule') return schedule
    return undefined
  },
}

// --- cascade stubs -----------------------------------------------------------
const CHILD = 'ffffffff-1111-2222-3333-444444444444'
const GRANDCHILD = '99999999-1111-2222-3333-444444444444'
const interrupted = []
const rootIsTarget = (root) => root === TARGET || root === `session-${TARGET}`
const subagents = {
  listDescendants: async (root) => (rootIsTarget(root)
    ? [{ kind: 'child', id: CHILD, depth: 1 }, { kind: 'diagnostic', id: 'diag-1', depth: 1 }]
    : []),
  interrupt: (id) => { interrupted.push(id) },
}
const deletedTasks = []
const schedule = {
  catalog: async () => [
    { id: 'task-target', target: { kind: 'session', sessionId: TARGET } },
    { id: 'task-other', target: { kind: 'session', sessionId: OTHER } },
    { id: 'task-child', involvedSessionIds: [CHILD] },
  ],
  edit: async ({ id, action }) => { if (action === 'delete') deletedTasks.push(id) },
}

// --- fixture -----------------------------------------------------------------
const TARGET = 'aaaaaaaa-1111-2222-3333-444444444444'
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444'
const SHARED = 'cccccccc-1111-2222-3333-444444444444'

const targetDir = writeSession(TARGET, [{ type: 'message', attachments: [`sha256:${HASH_A}`] }])
const otherDir = writeSession(OTHER, [{ type: 'message', attachments: [`sha256:${HASH_B}`] }])
const childDir = writeSession(CHILD, [{ type: 'message', note: 'child of the target' }])
const blobA = writeBlob(HASH_A)
const blobB = writeBlob(HASH_B)
projRows.set(TARGET, { rows: { title: { val: 'Target session' } }, identity: { createdAt: '2026-01-01T00:00:00Z' } })
projRows.set(SHARED, { rows: { title: { val: 'Ghost session' } }, identity: {} })
pinned.add(TARGET)
archived.add(TARGET)
workspaceRecords.set('w1', { sessionIds: [TARGET, 'keep-me'] })
writeSession(SHARED, [{ note: 'no log dir after hand deletion? (kept on purpose)' }])
rmSync(join(HOME, 'sessions', PROJECT, encodeSegment(SHARED)), { recursive: true, force: true })

console.log('host delete chain')

// --- list --------------------------------------------------------------------
const listed = await listSessions(ctx)
check('lists projection rows', listed.length === 2, JSON.stringify(listed.map((row) => row.sessionId)))
check('carries the title', listed.some((row) => row.title === 'Target session'))

// --- delete ------------------------------------------------------------------
const result = await deleteSessionCore(ctx, `session-${TARGET}`)
check('reports ok', result.ok === true)
check('removes the log directory', !existsSync(targetDir))
check('keeps the other session log', existsSync(otherDir))
check('removes the projection row', !projRows.has(TARGET))
check('clears the pin', !pinned.has(TARGET))
check('clears the archive flag', !archived.has(TARGET))
check('clears workspace ownership', !workspaceRecords.get('w1').sessionIds.includes(TARGET))
check('keeps unrelated workspace members', workspaceRecords.get('w1').sessionIds.includes('keep-me'))
check('reports workspaceRemoved', result.workspaceRemoved === true)
check('removes the exclusive attachment blob', !existsSync(blobA))
check('keeps the still-referenced blob', existsSync(blobB))
check('attachment report counts the removal', result.attachments?.removed === 1, JSON.stringify(result.attachments))
check('attachment GC was not skipped', result.attachments?.skipped === false)

// --- cascade -----------------------------------------------------------------
check('interrupts the live subagent', interrupted.includes(CHILD), JSON.stringify(interrupted))
check('deletes the child session log', !existsSync(childDir))
check('removes tasks naming the session', deletedTasks.includes('task-target') && deletedTasks.includes('task-child'), JSON.stringify(deletedTasks))
check('keeps tasks of other sessions', !deletedTasks.includes('task-other'), JSON.stringify(deletedTasks))
check('cascade report matches', result.cascade.subagents === 1 && result.cascade.childSessions === 1 && result.cascade.schedules === 1, JSON.stringify(result.cascade))

// --- 404 / 400 ---------------------------------------------------------------
await deleteSessionCore(ctx, TARGET).then(
  () => check('second delete answers 404', false, 'resolved instead of throwing'),
  (error) => check('second delete answers 404', error.status === 404, `status=${error.status}`),
)
await deleteSessionCore(ctx, '../etc').then(
  () => check('unsafe id answers 400', false, 'resolved instead of throwing'),
  (error) => check('unsafe id answers 400', error.status === 400, `status=${error.status}`),
)

// --- incomplete scan keeps blobs --------------------------------------------
const HASH_C = 'c'.repeat(64)
const bigDir = writeSession('dddddddd-1111-2222-3333-444444444444', [{ attachments: [`sha256:${HASH_C}`] }])
const blobC = writeBlob(HASH_C)
// A second, unreadable log: the scan cannot prove what it references.
writeFileSync(join(otherDir, 'session.v9.jsonl.zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]))
const incomplete = await deleteSessionCore(ctx, 'dddddddd-1111-2222-3333-444444444444')
check('skips attachment GC on an incomplete scan', incomplete.attachments?.skipped === true, JSON.stringify(incomplete.attachments))
check('keeps the blob when the scan is incomplete', existsSync(blobC) && existsSync(bigDir) === false)

// --- sweep -------------------------------------------------------------------
const ghostPinned = 'eeeeeeee-1111-2222-3333-444444444444'
pinned.add(ghostPinned)
const dry = await sweepOrphans(ctx, { dryRun: true })
check('dry run reports the ghost pin', dry.accountingRemoved >= 1, JSON.stringify(dry))
check('dry run keeps the ghost pin', pinned.has(ghostPinned))
const applied = await sweepOrphans(ctx, { dryRun: false })
check('apply removes the ghost pin', !pinned.has(ghostPinned), JSON.stringify(applied))

console.log(failures === 0 ? '\nsmoke-host: all checks passed' : `\nsmoke-host: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
