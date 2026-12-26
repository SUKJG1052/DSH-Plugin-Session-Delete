#!/usr/bin/env node
/**
 * Headless smoke test for the host delete chain.
 *
 * Runs against throwaway DSH homes inside the repo (`.tmp-test/<scenario>`), with
 * fake `storageDomain` / `workspaceRegistry` / `agents` / `sessions` / `jobs` /
 * `subagents` / `schedule` services, and exercises the paths that are easy to get
 * wrong and impossible to see from a UI:
 *
 *   - the real zstd multi-frame log format is decoded, so attachment references
 *     are found; an exclusive blob is removed, a shared one is kept;
 *   - an incomplete scan is "unknown": the sweep deletes nothing, and a delete
 *     aborts before touching anything;
 *   - an agent that does not settle (idle or scope) aborts the delete with a
 *     distinct code and leaves log, projection row and accounting intact;
 *   - a log that cannot be removed fails the delete BEFORE the workspace
 *     accounting is cleared, and a retry afterwards succeeds;
 *   - cascade failures and duplicates are reported item by item and the parent
 *     result says `complete: false`;
 *   - a missing schedule service is reported, not silently treated as clean;
 *   - two concurrent deletes of one session cannot race (409), and unknown ids
 *     answer 404 while unsafe ids answer 400;
 *   - the residue sweep is a dry run unless asked to apply, and reports
 *     candidates, actual removals and failures separately.
 *
 *   node test/smoke-host.mjs
 */
import fs, { existsSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const TMP = join(ROOT, '.tmp-test')
const PROJECT = '--C-Users-test-project--'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })

const { deleteSessionCore } = await import('../src/host/delete-session.js')
const { listSessions, sweepOrphans } = await import('../src/host/sessions.js')
const { encodeSegment } = await import('../src/host/core.js')

// --- fixtures ----------------------------------------------------------------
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

function newHome(name) {
  const home = join(TMP, name)
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  process.env.DSH_HOME = home
  return home
}

function writeSession(home, id, lines = [{ type: 'message' }], project = PROJECT) {
  const dir = join(home, 'sessions', project, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, encodeLog(lines))
  utimesSync(file, OLD, OLD)
  return dir
}

function writeBlob(home, hash) {
  const dir = join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, hash)
  writeFileSync(file, 'blob')
  utimesSync(file, OLD, OLD)
  return file
}

/** One Ctrl-C-safe way to fail a specific directory removal. */
let removalBlockMarker = null
const realRmSync = fs.rmSync
function installRemovalBlock(marker) {
  removalBlockMarker = marker
  fs.rmSync = (target, options) => {
    if (removalBlockMarker !== null && String(target).includes(removalBlockMarker)) {
      const error = new Error(`EBUSY: resource busy or locked, rm '${target}'`)
      error.code = 'EBUSY'
      throw error
    }
    return realRmSync(target, options)
  }
}
function clearRemovalBlock() {
  removalBlockMarker = null
  fs.rmSync = realRmSync
}

// --- fake services -----------------------------------------------------------
function createHarness(options = {}) {
  const state = {
    projRows: new Map(options.projRows || []),
    workspaces: new Map((options.workspaces || []).map(([id, record]) => [id, { ...record }])),
    pinned: new Set(options.pinned || []),
    archived: new Set(options.archived || []),
    agents: new Map(),
    jobs: [],
    jobsKilled: [],
    descendants: new Map(),
    interrupted: [],
    scheduleTasks: [],
    scheduleFails: new Set(),
    scheduleMissing: new Set(),
    deletedTasks: [],
    scheduleAvailable: options.scheduleAvailable !== false,
    subagentsAvailable: options.subagentsAvailable !== false,
    sessions: new Map(),
    sessionsAvailable: options.sessionsAvailable !== false,
    persistenceAvailable: options.persistenceAvailable !== false,
    persistenceContended: new Set(options.persistenceContended || []),
    persistenceMissingArtifact: new Set(options.persistenceMissingArtifact || []),
    persistenceError: options.persistenceError || null,
    persistenceCloseError: options.persistenceCloseError || null,
    persistenceOpens: [],
    persistenceCloses: [],
    // How the live store exposes its detach capability: the service method
    // (0.2-era), the entry closure (0.3's real shape), or nothing at all.
    detachMode: options.detachMode || 'service',
    flushes: 0,
  }

  const projTable = {
    entries: () => Array.from(state.projRows.entries()),
    get: (id) => state.projRows.get(id),
    delete: (id) => { state.projRows.delete(id) },
  }

  const workspaceTable = {
    entries: () => Array.from(state.workspaces.entries()),
    put: (id, record) => { state.workspaces.set(id, record) },
  }

  const globalHandle = {
    get: () => ({
      archivedSessionIds: [...state.archived],
      pinnedSessionIds: [...state.pinned],
      workspaceIds: [...state.workspaces.keys()],
      initialized: true,
    }),
    set: (next) => {
      if (Array.isArray(next.archivedSessionIds)) state.archived = new Set(next.archivedSessionIds)
      if (Array.isArray(next.pinnedSessionIds)) state.pinned = new Set(next.pinnedSessionIds)
    },
  }

  const registry = {
    get pinnedSessionIds() { return [...state.pinned] },
    get archivedSessionIds() { return [...state.archived] },
    list: () => [...state.workspaces.entries()].map(([workspaceId, record]) => ({
      workspaceId,
      sessionIds: [...record.sessionIds],
      detachSession(sessionId) {
        record.sessionIds = record.sessionIds.filter((id) => id !== sessionId)
        return Promise.resolve()
      },
    })),
    unpinSession: (id) => { state.pinned.delete(id); return Promise.resolve() },
    unarchiveSession: (id) => { state.archived.delete(id); return Promise.resolve() },
  }

  const detachEntry = (entry) => {
    for (const [key, value] of state.sessions) {
      if (value === entry) state.sessions.delete(key)
    }
  }

  const sessions = {
    get: (id) => {
      const entry = state.sessions.get(id)
      return entry ? entry.session : undefined
    },
    flush: async () => { state.flushes += 1; return true },
    store: {
      get: (id) => {
        const entry = state.sessions.get(id)
        if (!entry) return undefined
        if (state.detachMode === 'entry') return { ...entry, detach: () => detachEntry(entry) }
        return entry
      },
      delete: (id) => { state.sessions.delete(id) },
    },
  }
  if (state.detachMode === 'service') sessions.detachEntered = detachEntry

  const agents = { get: (id) => state.agents.get(id) }

  const jobs = {
    list: (owner) => state.jobs.filter((job) => job.owner === owner),
    kill: (id) => {
      const job = state.jobs.find((entry) => entry.id === id)
      if (!job) return 'missing'
      job.status = 'stopping'
      state.jobsKilled.push(id)
      return 'requested'
    },
  }

  const subagents = {
    listDescendants: async (root) => {
      for (const variant of [root, String(root).replace(/^session-/, ''), `session-${String(root).replace(/^session-/, '')}`]) {
        if (state.descendants.has(variant)) return state.descendants.get(variant)
      }
      return []
    },
    interrupt: (id) => { state.interrupted.push(id) },
  }

  const schedule = {
    catalog: async () => state.scheduleTasks,
    edit: async ({ id, action }) => {
      if (action !== 'delete') return
      if (state.scheduleFails.has(id)) throw new Error('schedule edit refused')
      if (state.scheduleMissing.has(id)) return { id, code: 'schedule_not_found' }
      state.deletedTasks.push(id)
      return { id, deleted: true }
    },
  }

  // Public SessionPersistence contract: while the detached writer is still
  // closing, open(id, 'write') rejects with SessionAlreadyOwnedError; a
  // successful open hands back a handle whose close releases the probe lease.
  const namedError = (name, message) => {
    const error = new Error(message)
    error.name = name
    return error
  }
  const sessionPersistence = {
    open: async (id, access) => {
      state.persistenceOpens.push({ id, access })
      if (state.persistenceContended.has(id)) {
        throw namedError('SessionAlreadyOwnedError', `session "${id}" is already owned by an active write handle`)
      }
      if (state.persistenceMissingArtifact.has(id)) {
        throw namedError('SessionPersistenceNotFoundError', `session "${id}" not found`)
      }
      if (state.persistenceError) throw state.persistenceError
      return {
        close: async () => {
          state.persistenceCloses.push(id)
          if (state.persistenceCloseError) throw state.persistenceCloseError
        },
      }
    },
  }

  const ctx = {
    get(service) {
      if (service === 'storageDomain') {
        return {
          get(domain) {
            if (domain === 'session_projcache') return { table: () => projTable }
            if (domain === 'workspace') return { table: () => workspaceTable, global: globalHandle }
            return null
          },
        }
      }
      if (service === 'workspaceRegistry') return registry
      if (service === 'subagents') return state.subagentsAvailable ? subagents : undefined
      if (service === 'schedule') return state.scheduleAvailable ? schedule : undefined
      if (service === 'agents') return agents
      if (service === 'sessions') return state.sessionsAvailable ? sessions : undefined
      if (service === 'sessionPersistence') return state.persistenceAvailable ? sessionPersistence : undefined
      if (service === 'jobs') return jobs
      return undefined
    },
  }

  return { ctx, state }
}

/** An agent stub with a controllable settle/dispose behavior. */
function makeAgent({ idle = 'resolve', scope = null } = {}) {
  const agent = {
    canceled: false,
    cancel() { this.canceled = true },
    whenIdle() {
      if (idle === 'timeout') return new Promise(() => {})
      if (idle === 'reject') return Promise.reject(new Error('idle rejected'))
      return Promise.resolve()
    },
  }
  // `scope` models an owner that still exposes a runtime scope; 0.3's Agent
  // surface exposes none, which is the default here.
  if (scope !== null) {
    agent.scope = {
      dispose() {
        if (scope === 'timeout') return new Promise(() => {})
        if (scope === 'reject') return Promise.reject(new Error('dispose rejected'))
        return Promise.resolve()
      },
    }
  }
  return agent
}

const expectReject = async (promise) => {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}

console.log('host delete chain')

// =============================================================================
// 1. Happy path: full cascade, storage, accounting, attachments.
// =============================================================================
{
  console.log('\n1) complete scan + cascade + attachments')
  const home = newHome('happy')
  const TARGET = 'aaaaaaaa-1111-2222-3333-444444444444'
  const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444'
  const CHILD = 'ffffffff-1111-2222-3333-444444444444'
  const SHARED = 'cccccccc-1111-2222-3333-444444444444'

  const targetDir = writeSession(home, TARGET, [{ type: 'message', attachments: [`sha256:${HASH_A}`] }])
  const otherDir = writeSession(home, OTHER, [{ type: 'message', attachments: [`sha256:${HASH_B}`] }])
  const childDir = writeSession(home, CHILD, [{ type: 'message', note: 'child of the target' }])
  const blobA = writeBlob(home, HASH_A)
  const blobB = writeBlob(home, HASH_B)

  const harness = createHarness({
    projRows: [
      [TARGET, { rows: { title: { val: 'Target session' } }, identity: { createdAt: '2026-01-01T00:00:00Z' } }],
      [SHARED, { rows: { title: { val: 'Ghost session' } }, identity: {} }],
    ],
    workspaces: [['w1', { sessionIds: [TARGET, 'keep-me'] }]],
    pinned: [TARGET],
    archived: [TARGET],
  })
  const { ctx, state } = harness
  state.sessions.set(TARGET, { session: { id: TARGET } })
  state.descendants.set(TARGET, [
    { kind: 'child', id: CHILD, depth: 1 },
    { kind: 'diagnostic', id: 'diag-unsupported', depth: 1, reason: 'unsupported' },
  ])
  state.scheduleTasks = [
    { id: 'task-target', target: { kind: 'session', sessionId: TARGET } },
    { id: 'task-other', target: { kind: 'session', sessionId: OTHER } },
    { id: 'task-child', involvedSessionIds: [CHILD] },
  ]
  state.jobs = [{ id: 'job-1', owner: TARGET, status: 'running' }]

  const listed = await listSessions(ctx)
  check('lists projection rows', listed.length === 2, JSON.stringify(listed.map((row) => row.sessionId)))
  check('carries the title', listed.some((row) => row.title === 'Target session'))

  const result = await deleteSessionCore(ctx, `session-${TARGET}`)
  check('reports ok and complete', result.ok === true && result.complete === true, JSON.stringify(result.failures))
  check('removes the log directory', !existsSync(targetDir))
  check('verifies the log removal', result.storage.logVerified === true)
  check('keeps the other session log', existsSync(otherDir))
  check('removes the projection row', !state.projRows.has(TARGET))
  check('clears the pin', !state.pinned.has(TARGET))
  check('clears the archive flag', !state.archived.has(TARGET))
  check('clears workspace ownership', !state.workspaces.get('w1').sessionIds.includes(TARGET))
  check('keeps unrelated workspace members', state.workspaces.get('w1').sessionIds.includes('keep-me'))
  check('reports workspaceRemoved', result.storage.workspaceRemoved === true)
  check('detaches the live session', result.detached === true && !state.sessions.has(TARGET))
  check('confirms the writer lease is released', result.session.lease === 'released', JSON.stringify(result.session))
  check('flushes the live session first', state.flushes === 1)
  check('kills the running job', result.jobs.killed === 1 && state.jobsKilled.includes('job-1'))
  check('removes the exclusive attachment blob', !existsSync(blobA))
  check('keeps the still-referenced blob', existsSync(blobB))
  check('attachment report counts the removal', result.residue.attachments?.removed === 1, JSON.stringify(result.residue.attachments))
  check('attachment GC was not skipped', result.residue.attachments?.skipped === false)
  check('interrupts the live subagent', state.interrupted.includes(CHILD))
  check('deletes the child session log', !existsSync(childDir))
  check('removes tasks naming the session', state.deletedTasks.includes('task-target') && state.deletedTasks.includes('task-child'), JSON.stringify(state.deletedTasks))
  check('keeps tasks of other sessions', !state.deletedTasks.includes('task-other'))
  check('cascade report matches', result.cascade.subagents.deleted === 1 && result.cascade.schedules.deleted === 1 && result.cascade.childSessions === 1, JSON.stringify(result.cascade))
  check('skips the unsupported diagnostic descendant', result.cascade.subagents.skipped.some((entry) => entry.id === 'diag-unsupported' && entry.reason === 'diagnostic-unsupported'), JSON.stringify(result.cascade.subagents))

  const again = await expectReject(deleteSessionCore(ctx, TARGET))
  check('second delete answers 404', again?.status === 404 && again?.code === 'not-found', `status=${again?.status} code=${again?.code}`)
  const unsafe = await expectReject(deleteSessionCore(ctx, '../etc'))
  check('unsafe id answers 400', unsafe?.status === 400 && unsafe?.code === 'invalid-id', `status=${unsafe?.status}`)
}

// =============================================================================
// 2. A complete scan: dry run reports, apply removes only proven orphans.
// =============================================================================
{
  console.log('\n2) dry run writes nothing; apply removes only orphans')
  const home = newHome('dry-run')
  writeSession(home, 'real-1')
  mkdirSync(join(home, 'sessions', '--empty-project--'), { recursive: true })
  const harness = createHarness({
    projRows: [['real-1', {}], ['ghost-proj', {}]],
    workspaces: [['w1', { sessionIds: ['ghost-member'] }]],
    pinned: ['ghost-pin'],
    archived: ['ghost-archive'],
  })
  const { ctx, state } = harness

  const dry = await sweepOrphans(ctx, { dryRun: true })
  check('dry run is not skipped', dry.skipped === false && dry.incomplete === false, JSON.stringify(dry.reason))
  check('dry run lists the projection candidate', dry.candidates.projRows.includes('ghost-proj'), JSON.stringify(dry.candidates.projRows))
  check('dry run lists accounting candidates', dry.candidates.accounting.length === 3, JSON.stringify(dry.candidates.accounting))
  check('dry run lists the empty project dir', dry.candidates.emptyDirs.length === 1, JSON.stringify(dry.candidates.emptyDirs))
  check('dry run reports no removals', dry.removed.projRows === 0 && dry.removed.accounting === 0 && dry.applied === false)
  check('dry run keeps the projection row', state.projRows.has('ghost-proj'))
  check('dry run keeps the ghost pin', state.pinned.has('ghost-pin'))
  check('dry run keeps the workspace member', state.workspaces.get('w1').sessionIds.includes('ghost-member'))
  check('dry run keeps the empty project dir', existsSync(join(home, 'sessions', '--empty-project--')))

  const dryAttachments = await sweepOrphans(ctx, { dryRun: true, attachments: true })
  check('attachment dry run reports candidates without deleting', dryAttachments.candidates.attachments !== null && dryAttachments.removed.attachments === null, JSON.stringify(dryAttachments.candidates.attachments))

  const applied = await sweepOrphans(ctx, { dryRun: false })
  check('apply removes the projection row', !state.projRows.has('ghost-proj'), JSON.stringify(applied.failures))
  check('apply removes the ghost accounting', !state.pinned.has('ghost-pin') && !state.archived.has('ghost-archive') && !state.workspaces.get('w1').sessionIds.includes('ghost-member'))
  check('apply counts what it removed', applied.removed.projRows === 1 && applied.removed.accounting === 3, JSON.stringify(applied.removed))
  check('apply removes the empty project dir', !existsSync(join(home, 'sessions', '--empty-project--')))
  check('apply keeps real sessions', state.projRows.has('real-1') && existsSync(join(home, 'sessions', PROJECT, 'real-1')))
}

// =============================================================================
// 3. An unreadable scan is "unknown": nothing is deleted.
// =============================================================================
{
  console.log('\n3) incomplete scan deletes nothing')
  const home = newHome('incomplete')
  // A file where the sessions root belongs: readdir fails with ENOTDIR.
  writeFileSync(join(home, 'sessions'), 'not a directory')
  const harness = createHarness({
    projRows: [['ghost-proj', {}]],
    workspaces: [['w1', { sessionIds: ['ghost-member'] }]],
    pinned: ['ghost-pin'],
  })
  const { ctx, state } = harness

  const swept = await sweepOrphans(ctx, { dryRun: false })
  check('sweep is skipped', swept.skipped === true)
  check('sweep is marked incomplete', swept.incomplete === true && typeof swept.reason === 'string', JSON.stringify(swept.reason))
  check('sweep keeps the projection row', state.projRows.has('ghost-proj'))
  check('sweep keeps the ghost pin', state.pinned.has('ghost-pin'))
  check('sweep keeps the workspace member', state.workspaces.get('w1').sessionIds.includes('ghost-member'))

  const denied = await expectReject(deleteSessionCore(ctx, 'ghost-proj'))
  check('delete aborts on an incomplete scan', denied?.status === 500 && denied?.code === 'scan-incomplete', `status=${denied?.status} code=${denied?.code}`)
  check('abort keeps the projection row', state.projRows.has('ghost-proj'))
  check('abort keeps the ghost pin', state.pinned.has('ghost-pin'))
}

// =============================================================================
// 4. An agent that never settles aborts before any deletion.
// =============================================================================
{
  console.log('\n4) idle timeout aborts the delete')
  const home = newHome('idle-timeout')
  const TARGET = '11111111-1111-2222-3333-444444444444'
  const dir = writeSession(home, TARGET)
  const harness = createHarness({
    projRows: [[TARGET, {}]],
    workspaces: [['w1', { sessionIds: [TARGET] }]],
    pinned: [TARGET],
    archived: [TARGET],
  })
  const { ctx, state } = harness
  const agent = makeAgent({ idle: 'timeout' })
  state.agents.set(TARGET, agent)
  state.sessions.set(TARGET, { session: { id: TARGET } })

  const error = await expectReject(deleteSessionCore(ctx, TARGET, { stopTimeoutMs: 60 }))
  check('answers 409 / agent-idle-timeout', error?.status === 409 && error?.code === 'agent-idle-timeout', `status=${error?.status} code=${error?.code}`)
  check('confirms nothing was deleted', /nothing was deleted/.test(error?.message || ''), error?.message)
  check('requests the cancel', agent.canceled === true)
  check('keeps the log directory', existsSync(dir))
  check('keeps the projection row', state.projRows.has(TARGET))
  check('keeps the pin', state.pinned.has(TARGET))
  check('keeps the archive flag', state.archived.has(TARGET))
  check('keeps workspace ownership', state.workspaces.get('w1').sessionIds.includes(TARGET))
  check('keeps the live session registered', state.sessions.has(TARGET))
}

// =============================================================================
// 5. A scope disposal timeout aborts the delete too.
// =============================================================================
{
  console.log('\n5) dispose timeout aborts the delete')
  const home = newHome('dispose-timeout')
  const TARGET = '22222222-1111-2222-3333-444444444444'
  const dir = writeSession(home, TARGET)
  const harness = createHarness({ projRows: [[TARGET, {}]], pinned: [TARGET] })
  const { ctx, state } = harness
  const agent = makeAgent({ idle: 'resolve', scope: 'timeout' })
  state.agents.set(TARGET, agent)

  const error = await expectReject(deleteSessionCore(ctx, TARGET, { stopTimeoutMs: 200, disposeTimeoutMs: 60 }))
  check('answers 409 / agent-scope-timeout', error?.status === 409 && error?.code === 'agent-scope-timeout', `status=${error?.status} code=${error?.code}`)
  check('keeps the log directory', existsSync(dir))
  check('keeps the projection row', state.projRows.has(TARGET))
  check('keeps the pin', state.pinned.has(TARGET))
}

// =============================================================================
// 6. A log that cannot be removed keeps the workspace accounting, then retries.
// =============================================================================
{
  console.log('\n6) log removal failure keeps accounting; retry succeeds')
  const home = newHome('log-failure')
  const TARGET = 'blocked-rm-target-3333-4444'
  const dir = writeSession(home, TARGET)
  const harness = createHarness({
    projRows: [[TARGET, {}]],
    workspaces: [['w1', { sessionIds: [TARGET] }]],
    pinned: [TARGET],
    archived: [TARGET],
  })
  const { ctx, state } = harness

  installRemovalBlock(TARGET)
  let error = null
  try {
    error = await expectReject(deleteSessionCore(ctx, TARGET))
  } finally {
    clearRemovalBlock()
  }
  check('answers 500 / log-removal-failed', error?.status === 500 && error?.code === 'log-removal-failed', `status=${error?.status} code=${error?.code}`)
  check('keeps the log directory', existsSync(dir))
  check('keeps the pin (accounting not cleared)', state.pinned.has(TARGET))
  check('keeps the archive flag', state.archived.has(TARGET))
  check('keeps workspace ownership', state.workspaces.get('w1').sessionIds.includes(TARGET))

  const retried = await deleteSessionCore(ctx, TARGET)
  check('retry succeeds after the block is gone', retried.ok === true && retried.complete === true, JSON.stringify(retried.failures))
  check('retry removes the log', !existsSync(dir))
  check('retry clears the pin', !state.pinned.has(TARGET))
  check('retry clears workspace ownership', !state.workspaces.get('w1').sessionIds.includes(TARGET))
}

// =============================================================================
// 7. Cascade partial failures and duplicates are reported, not hidden.
// =============================================================================
{
  console.log('\n7) cascade partial failure reporting')
  const home = newHome('cascade-partial')
  const TARGET = '33333333-1111-2222-3333-444444444444'
  const CHILD = 'ffffffff-1111-2222-3333-444444444444'
  const targetDir = writeSession(home, TARGET)
  const childDir = writeSession(home, CHILD)
  const harness = createHarness({ projRows: [[TARGET, {}]] })
  const { ctx, state } = harness
  state.descendants.set(TARGET, [
    { kind: 'child', id: '../evil' },
    { kind: 'child', id: CHILD },
    { kind: 'child', id: CHILD },
  ])
  state.scheduleTasks = [
    { id: 'task-a', target: { kind: 'session', sessionId: TARGET } },
    { id: 'task-b', target: { kind: 'session', sessionId: TARGET } },
    { id: 'task-gone', target: { kind: 'session', sessionId: TARGET } },
  ]
  state.scheduleFails = new Set(['task-b'])
  state.scheduleMissing = new Set(['task-gone'])

  const result = await deleteSessionCore(ctx, TARGET)
  check('parent is still deleted', result.ok === true && !existsSync(targetDir))
  check('parent reports partial', result.complete === false && result.partial === true)
  check('child failure is itemised', result.failures.some((entry) => entry.stage === 'subagent' && entry.id === '../evil'), JSON.stringify(result.failures))
  check('schedule failure is itemised', result.failures.some((entry) => entry.stage === 'schedule' && entry.id === 'task-b'), JSON.stringify(result.failures))
  check('duplicate child is reported as skipped', result.cascade.subagents.skipped.some((entry) => entry.id === CHILD && entry.reason === 'duplicate'), JSON.stringify(result.cascade.subagents.skipped))
  check('one child was deleted', result.cascade.childSessions === 1 && !existsSync(childDir), JSON.stringify(result.cascade))
  check('failedChildIds names the failed child', result.cascade.failedChildIds.includes('../evil'), JSON.stringify(result.cascade.failedChildIds))
  check('the healthy task was deleted', state.deletedTasks.includes('task-a') && !state.deletedTasks.includes('task-b'))
  check('a vanished task is skipped, not counted as deleted',
    result.cascade.schedules.skipped.some((entry) => entry.id === 'task-gone' && entry.reason === 'not-found')
      && !state.deletedTasks.includes('task-gone'),
    JSON.stringify(result.cascade.schedules))
}

// =============================================================================
// 8. A missing schedule service is reported, not treated as clean.
// =============================================================================
{
  console.log('\n8) missing schedule service')
  const home = newHome('no-schedule')
  const TARGET = '44444444-1111-2222-3333-444444444444'
  writeSession(home, TARGET)
  const harness = createHarness({ projRows: [[TARGET, {}]], scheduleAvailable: false })
  const { ctx } = harness

  const result = await deleteSessionCore(ctx, TARGET)
  check('delete still succeeds', result.ok === true && result.complete === true)
  check('schedule service is reported as unavailable', result.cascade.schedules.available === false)
  check('a warning names the missing service', result.warnings.includes('schedule-service-unavailable'), JSON.stringify(result.warnings))
}

// =============================================================================
// 9. Concurrent deletes of one session cannot race.
// =============================================================================
{
  console.log('\n9) concurrent delete protection')
  const home = newHome('concurrent')
  const TARGET = '55555555-1111-2222-3333-444444444444'
  const dir = writeSession(home, TARGET)
  const harness = createHarness({ projRows: [[TARGET, {}]] })
  const { ctx, state } = harness
  state.agents.set(TARGET, {
    canceled: false,
    cancel() { this.canceled = true },
    whenIdle: () => new Promise((resolve) => setTimeout(resolve, 80)),
    ctx: { fiber: { dispose: () => Promise.resolve() } },
  })

  const first = deleteSessionCore(ctx, TARGET)
  const second = await expectReject(deleteSessionCore(ctx, TARGET))
  check('second request answers 409 / delete-in-progress', second?.status === 409 && second?.code === 'delete-in-progress', `status=${second?.status} code=${second?.code}`)
  const finished = await first
  check('first request completes', finished.ok === true && !existsSync(dir))
}

// =============================================================================
// 10. An empty but readable sessions root never reads as "everything is orphan".
// =============================================================================
{
  console.log('\n10) empty sessions root is skipped')
  const home = newHome('empty-root')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const harness = createHarness({ projRows: [['ghost-proj', {}]], pinned: ['ghost-pin'] })
  const { ctx, state } = harness

  const swept = await sweepOrphans(ctx, { dryRun: false })
  check('sweep is skipped', swept.skipped === true)
  check('sweep is not called incomplete', swept.incomplete === false, JSON.stringify(swept.reason))
  check('sweep keeps the projection row', state.projRows.has('ghost-proj'))
  check('sweep keeps the ghost pin', state.pinned.has('ghost-pin'))
}

// =============================================================================
// 11. DSH 0.3 shape: no agent scope, the store entry carries the detach.
// =============================================================================
{
  console.log('\n11) 0.3 store detach without an agent scope')
  const home = newHome('entry-detach')
  const TARGET = '66666666-1111-2222-3333-444444444444'
  const dir = writeSession(home, TARGET)
  const harness = createHarness({ projRows: [[TARGET, {}]], pinned: [TARGET], detachMode: 'entry' })
  const { ctx, state } = harness
  // 0.3's Agent surface exposes cancel/whenIdle only; no `scope`, no fiber.
  state.agents.set(TARGET, makeAgent({ idle: 'resolve' }))
  state.sessions.set(TARGET, { session: { id: TARGET } })

  const result = await deleteSessionCore(ctx, TARGET)
  check('deletes without an agent scope', result.ok === true && result.complete === true, JSON.stringify(result.failures))
  check('reports the scope as not exposed', result.agent.matched === true && result.agent.scope === 'not-exposed', JSON.stringify(result.agent))
  check('detaches through the entry closure', result.detached === true && !state.sessions.has(TARGET), JSON.stringify(result.session))
  check('confirms the writer lease is released', result.session.lease === 'released', JSON.stringify(result.session))
  check('removes the log', !existsSync(dir))
}

// =============================================================================
// 12. A live session that cannot be detached aborts before any deletion.
// =============================================================================
{
  console.log('\n12) missing detach capability aborts the delete')
  const home = newHome('no-detach')
  const TARGET = '77777777-1111-2222-3333-444444444444'
  const dir = writeSession(home, TARGET)
  const harness = createHarness({ projRows: [[TARGET, {}]], pinned: [TARGET], detachMode: 'none' })
  const { ctx, state } = harness
  state.sessions.set(TARGET, { session: { id: TARGET } })

  const error = await expectReject(deleteSessionCore(ctx, TARGET))
  check('answers 409 / detach-unsupported', error?.status === 409 && error?.code === 'detach-unsupported', `status=${error?.status} code=${error?.code}`)
  check('says nothing was deleted', /nothing was deleted/.test(error?.message || ''), error?.message)
  check('keeps the log directory', existsSync(dir))
  check('keeps the projection row', state.projRows.has(TARGET))
  check('keeps the pin', state.pinned.has(TARGET))
  check('keeps the live session registered', state.sessions.has(TARGET))
}

rmSync(TMP, { recursive: true, force: true })
console.log(failures === 0 ? '\nsmoke-host: all checks passed' : `\nsmoke-host: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
