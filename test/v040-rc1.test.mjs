/**
 * DSH 0.4.0-rc.1 compatibility tests.
 *
 * Covers:
 *   - SessionPersistence.capabilities() / reserveDeletion() lifecycle and fail-closed guards
 *   - Cross-process lock acquisition for both live and cold sessions, retry, rollback, late release
 *   - JSONL `~deleting-*` residue directory filtering in scans, GC and orphan sweeps
 *   - WorkspaceRegistry in-memory `headers` eviction after detachSession
 *   - Client localStorage 0.4.0-rc.1 keys and `dsh.conversation.contentWidth` preservation
 *   - `package.json` `engines.dsh` range admission for 0.4.0-rc.1
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import vm from 'node:vm'

import { encodeSegment, DeleteError } from '../src/host/core.js'
import { deleteSessionCore } from '../src/host/delete-session.js'
import { gcOrphanAttachments, gcSessionAttachments } from '../src/host/attachments.js'
import { DELETION_RESIDUE_INFIX, isDeletionResidue, sessionLogScan } from '../src/host/logs.js'
import { sweepOrphans } from '../src/host/sessions.js'
import { cleanupWorkspaceAccounting } from '../src/host/storage.js'

const PROJECT = '--C-Users-v040-rc1-project--'
const CLIENT_PATH = fileURLToPath(new URL('../src/client.js', import.meta.url))
const PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url))
const LIMITS = { stopTimeoutMs: 200, disposeTimeoutMs: 200, releaseTimeoutMs: 120 }

async function withTemporaryHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-delete-v040-rc1-'))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function namedError(name, message, code) {
  const error = new Error(message)
  error.name = name
  if (code !== undefined) error.code = code
  return error
}

function createSessionFixture(home, sessionId, lines = [{ type: 'meta', id: sessionId }]) {
  const dir = join(home, 'sessions', PROJECT, encodeSegment(sessionId))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'log.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  return dir
}

function createMemoryTable(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    get(key) { return map.get(key) },
    set(key, value) { map.set(key, value) },
    has(key) { return map.has(key) },
    entries() { return map.entries() },
    async put(key, value) { map.set(key, value) },
    async delete(key) {
      if (!map.has(key)) return false
      map.delete(key)
      return true
    },
  }
}

function createFakeWorkspaceRegistry({ sessionIds = [], pinned = [], archived = [], headers = {} } = {}) {
  const members = [...sessionIds]
  const pinSet = [...pinned]
  const archiveSet = [...archived]
  const headerMap = new Map(Object.entries(headers))
  const calls = []
  const workspace = {
    workspaceId: 'ws-1',
    get sessionIds() { return [...members] },
    async detachSession(id) {
      calls.push(['detachSession', id, headerMap.has(id)])
      const index = members.indexOf(id)
      if (index >= 0) members.splice(index, 1)
    },
  }
  return {
    calls,
    headers: headerMap,
    get pinnedSessionIds() { return [...pinSet] },
    get archivedSessionIds() { return [...archiveSet] },
    list() { return [workspace] },
    async unpinSession(id) {
      calls.push(['unpinSession', id])
      const index = pinSet.indexOf(id)
      if (index >= 0) pinSet.splice(index, 1)
    },
    async unarchiveSession(id) {
      calls.push(['unarchiveSession', id])
      const index = archiveSet.indexOf(id)
      if (index >= 0) archiveSet.splice(index, 1)
    },
  }
}

function createFakeContext({ projTable, registry, sessions, agents, jobs, persistence } = {}) {
  const storageDomain = {
    get(domain) {
      if (domain === 'session_projcache') {
        return { table(name) { return name === 'sessions' ? projTable : null } }
      }
      return null
    },
  }
  return {
    get(name) {
      if (name === 'storageDomain') return storageDomain
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return sessions
      if (name === 'agents') return agents
      if (name === 'jobs') return jobs
      if (name === 'sessionPersistence') return persistence
      return undefined
    },
  }
}

function createLiveSessionHarness(sessionId) {
  const store = new Map()
  const events = []
  const entry = {
    id: sessionId,
    detach() {
      events.push('detach')
      store.delete(sessionId)
    },
  }
  store.set(sessionId, entry)
  const sessions = {
    store,
    get(id) { return store.has(id) ? { id } : undefined },
    async flush() { events.push('flush') },
  }
  const agents = {
    get(id) {
      if (id !== sessionId) return undefined
      return {
        cancel() { events.push('agent-cancel') },
        async whenIdle() { events.push('agent-idle') },
      }
    },
  }
  return { store, sessions, agents, events }
}

function createMemoryStorage(initial = {}) {
  const entries = new Map(Object.entries(initial))
  return {
    get length() { return entries.size },
    key(index) { return Array.from(entries.keys())[index] ?? null },
    getItem(key) { return entries.has(key) ? entries.get(key) : null },
    setItem(key, value) { entries.set(key, String(value)) },
    removeItem(key) { entries.delete(key) },
    keys() { return Array.from(entries.keys()) },
  }
}

function loadClient(storage) {
  let registration = null
  const window = {
    __ModuleLoader__: { load(value) { registration = value } },
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const require = (specifier) => {
    if (specifier === 'react') {
      return {
        createElement: () => null,
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useCallback: (fn) => fn,
        useRef: (init) => ({ current: init }),
      }
    }
    throw new Error(`unexpected require: ${specifier}`)
  }
  vm.runInNewContext(readFileSync(CLIENT_PATH, 'utf8'), { window, console, setTimeout, clearTimeout }, { filename: CLIENT_PATH })
  assert.ok(registration)
  return registration.factory(require).__test
}

/** Minimal SemVer comparator supporting `^major.minor.patch(-pre)` with `includePrerelease: true`. */
function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim())
  assert.ok(match, `invalid semver: ${version}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [],
  }
}

function cmpSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const left = a.pre[i]
    const right = b.pre[i]
    if (left === right) continue
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'number') return -1
    if (typeof right === 'number') return 1
    return left < right ? -1 : 1
  }
  return 0
}

function satisfiesRangeWithPrerelease(runtimeVersion, range) {
  const v = parseSemver(runtimeVersion)
  return range.split('||').some((part) => {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    assert.ok(tokens.length > 0, `empty range branch in ${range}`)
    return tokens.every((token) => {
      if (token.startsWith('^')) {
        const lower = parseSemver(token.slice(1))
        const upper = { major: lower.major === 0 ? 0 : lower.major + 1, minor: lower.major === 0 ? lower.minor + 1 : 0, patch: 0, pre: [0] }
        return cmpSemver(v, lower) >= 0 && cmpSemver(v, upper) < 0
      }
      if (token.startsWith('>=')) {
        return cmpSemver(v, parseSemver(token.slice(2))) >= 0
      }
      if (token.startsWith('<')) {
        return cmpSemver(v, parseSemver(token.slice(1))) < 0
      }
      assert.fail(`unsupported comparator token: ${token}`)
    })
  })
}

describe('DSH 0.4.0-rc.1: SessionPersistence capabilities & reserveDeletion', () => {
  test('1) capabilities().delete === false (SQLite) aborts at probe before stopping agent or touching state', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-sqlite-1'
      const dir = createSessionFixture(home, id)
      const live = createLiveSessionHarness(id)
      const projTable = createMemoryTable({ [id]: { rows: { title: { val: 'SQLite' } } } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id], pinned: [id], headers: { [id]: { id } } })
      let reserveCalled = false
      const persistence = {
        capabilities: () => ({ delete: false }),
        async reserveDeletion() {
          reserveCalled = true
          throw namedError('HarnessError', 'unsupported', 'SESSION_DELETE_UNSUPPORTED')
        },
      }
      const ctx = createFakeContext({ projTable, registry, sessions: live.sessions, agents: live.agents, persistence })

      await assert.rejects(
        () => deleteSessionCore(ctx, id, LIMITS),
        (error) => {
          assert.ok(error instanceof DeleteError)
          assert.equal(error.status, 409)
          assert.equal(error.code, 'persistence-delete-unsupported')
          assert.equal(error.details.stage, 'probe')
          return true
        },
      )
      assert.equal(reserveCalled, false)
      assert.deepEqual(live.events, [])
      assert.equal(existsSync(dir), true)
      assert.ok(projTable.has(id))
      assert.deepEqual(registry.list()[0].sessionIds, [id])
    })
  })

  test('2) capabilities() throwing or returning invalid shape aborts fail-closed at probe', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-cap-err'
      const dir = createSessionFixture(home, id)
      const projTable = createMemoryTable({ [id]: { rows: {} } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id] })

      for (const persistence of [
        { capabilities() { throw new Error('boom') } },
        { capabilities: () => ({ delete: 'yes' }) },
        { capabilities: () => null },
      ]) {
        const ctx = createFakeContext({ projTable, registry, persistence })
        await assert.rejects(
          () => deleteSessionCore(ctx, id, LIMITS),
          (error) => {
            assert.ok(error instanceof DeleteError)
            assert.equal(error.status, 500)
            assert.equal(error.code, 'persistence-capabilities-unknown')
            assert.equal(error.details.stage, 'probe')
            return true
          },
        )
      }
      assert.equal(existsSync(dir), true)
    })
  })

  test('3) reserveDeletion on a live session retries SessionAlreadyOwnedError, holds lock across attachment scan, deletes and verifies', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-live-rc1'
      const dir = createSessionFixture(home, id, [{ type: 'msg', text: 'hello' }])
      const live = createLiveSessionHarness(id)
      const projTable = createMemoryTable({ [id]: { rows: { title: { val: 'Live RC1' } } } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id], pinned: [id], headers: { [id]: { id } } })
      const trace = []
      const owned = new Set([id])
      let reserveCalls = 0
      const stored = new Set([id])

      const persistence = {
        capabilities: () => ({ delete: true }),
        async stat(target) {
          return stored.has(target) ? { header: { id: target } } : undefined
        },
        async reserveDeletion(target) {
          if (target === id) {
            reserveCalls += 1
            if (reserveCalls < 3) throw namedError('SessionAlreadyOwnedError', 'still closing')
          }
          if (owned.has(target)) throw namedError('SessionAlreadyOwnedError', 'busy')
          owned.add(target)
          trace.push(`reserve:${target}`)
          let state = 'held'
          return {
            async delete() {
              assert.equal(state, 'held')
              // The session directory belongs to `id`; the alternate spelling
              // (`live-rc1`) has no directory and must not interfere with it.
              if (target === id) assert.equal(existsSync(dir), true)
              trace.push(`delete:${target}`)
              if (target === id) {
                rmSync(dir, { recursive: true, force: true })
                stored.delete(target)
              }
              state = 'deleted'
              owned.delete(target)
            },
            async release() {
              trace.push(`release:${target}:${state}`)
              if (state !== 'held') return
              state = 'released'
              owned.delete(target)
            },
          }
        },
      }
      // Simulate asynchronous writer close after detach.
      const originalDetach = live.store.get(id).detach
      live.store.get(id).detach = () => {
        originalDetach()
        setTimeout(() => owned.delete(id), 10)
      }

      const ctx = createFakeContext({ projTable, registry, sessions: live.sessions, agents: live.agents, persistence })
      const result = await deleteSessionCore(ctx, id, LIMITS)

      assert.equal(result.ok, true)
      assert.equal(result.complete, true)
      assert.equal(result.session.lease, 'released')
      assert.equal(result.session.leaseEvidence, 'deletion-reservation')
      assert.equal('reservations' in result.session, false)
      assert.equal(result.storage.logRemoved, true)
      assert.equal(result.storage.logVerified, true)
      assert.equal(result.storage.projRemoved, true)
      assert.equal(result.storage.workspaceRemoved, true)
      assert.equal(existsSync(dir), false)
      assert.ok(reserveCalls >= 3)
      assert.ok(trace.includes(`delete:${id}`))
      assert.equal(registry.headers.has(id), false)
      assert.equal(owned.size, 0)
    })
  })

  test('4) reserveDeletion on a cold session respects cross-process write lock timeout and touches nothing', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-cold-locked'
      const dir = createSessionFixture(home, id)
      const projTable = createMemoryTable({ [id]: { rows: {} } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id], pinned: [id] })
      const persistence = {
        capabilities: () => ({ delete: true }),
        async reserveDeletion() {
          throw namedError('SessionAlreadyOwnedError', 'held by another process')
        },
      }
      const ctx = createFakeContext({ projTable, registry, persistence })

      await assert.rejects(
        () => deleteSessionCore(ctx, id, LIMITS),
        (error) => {
          assert.ok(error instanceof DeleteError)
          assert.equal(error.status, 409)
          assert.equal(error.code, 'session-release-unconfirmed')
          assert.equal(error.details.session.lease, 'unconfirmed')
          assert.equal(error.details.session.leaseEvidence, 'deletion-reservation')
          assert.equal('reservations' in error.details.session, false)
          return true
        },
      )
      assert.equal(existsSync(dir), true)
      assert.ok(projTable.has(id))
      assert.deepEqual(registry.list()[0].sessionIds, [id])
    })
  })

  test('5) timed-out reserveDeletion that resolves late releases its reservation automatically', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-late-reserve'
      const dir = createSessionFixture(home, id)
      const projTable = createMemoryTable({ [id]: { rows: {} } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id] })
      let lateReleased = false
      const persistence = {
        capabilities: () => ({ delete: true }),
        reserveDeletion() {
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve({
                async delete() { throw new Error('must never delete after timeout') },
                async release() { lateReleased = true },
              })
            }, 80)
          })
        },
      }
      const ctx = createFakeContext({ projTable, registry, persistence })

      await assert.rejects(
        () => deleteSessionCore(ctx, id, { stopTimeoutMs: 100, disposeTimeoutMs: 100, releaseTimeoutMs: 30 }),
        (error) => {
          assert.equal(error.status, 409)
          assert.equal(error.code, 'session-release-unconfirmed')
          assert.equal(error.details.session.error, 'reserve-deletion-timeout')
          return true
        },
      )
      await new Promise((resolve) => setTimeout(resolve, 110))
      assert.equal(lateReleased, true)
      assert.equal(existsSync(dir), true)
    })
  })

  test('6) reserveDeletion rolls back earlier reservations when second variant fails or session reappears', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-rollback'
      const bare = 'rollback'
      const dir = createSessionFixture(home, id)
      const projTable = createMemoryTable({ [id]: { rows: {} } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id] })
      const released = []

      // Case A: second variant rejects with SESSION_DELETE_UNSUPPORTED
      const persistenceA = {
        capabilities: () => ({ delete: true }),
        async reserveDeletion(target) {
          if (target === bare) {
            return {
              async delete() { throw new Error('should not delete') },
              async release() { released.push(`A:${target}`) },
            }
          }
          throw namedError('HarnessError', 'unsupported', 'SESSION_DELETE_UNSUPPORTED')
        },
      }
      await assert.rejects(
        () => deleteSessionCore(createFakeContext({ projTable, registry, persistence: persistenceA }), id, LIMITS),
        (error) => {
          assert.equal(error.status, 409)
          assert.equal(error.code, 'persistence-delete-unsupported')
          return true
        },
      )
      assert.deepEqual(released, [`A:${bare}`])

      // Case B: session reappears in ctx.sessions after reservation acquired
      let reserveCount = 0
      const sessionsB = {
        store: new Map(),
        get(target) {
          if (reserveCount >= 2 && target === id) return { id }
          return undefined
        },
      }
      const persistenceB = {
        capabilities: () => ({ delete: true }),
        async reserveDeletion(target) {
          reserveCount += 1
          return {
            async delete() { throw new Error('should not delete') },
            async release() { released.push(`B:${target}`) },
          }
        },
      }
      await assert.rejects(
        () => deleteSessionCore(createFakeContext({ projTable, registry, sessions: sessionsB, persistence: persistenceB }), id, LIMITS),
        (error) => {
          assert.equal(error.status, 409)
          assert.equal(error.code, 'session-release-unconfirmed')
          assert.equal(error.details.session.leaseEvidence, 'session-reappeared')
          return true
        },
      )
      assert.deepEqual(released, [`A:${bare}`, `B:${bare}`, `B:${id}`])
      assert.equal(existsSync(dir), true)
    })
  })

  test('7) reservation.delete() throwing aborts before workspace accounting and still releases lock', async () => {
    await withTemporaryHome(async (home) => {
      const id = 'session-delete-throw'
      const dir = createSessionFixture(home, id)
      const projTable = createMemoryTable({ [id]: { rows: {} } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id], pinned: [id] })
      const released = []
      const persistence = {
        capabilities: () => ({ delete: true }),
        async stat(target) { return target === id ? { header: { id } } : undefined },
        async reserveDeletion(target) {
          return {
            async delete() {
              if (target === id) throw new Error('rename failed')
            },
            async release() { released.push(target) },
          }
        },
      }
      const ctx = createFakeContext({ projTable, registry, persistence })

      await assert.rejects(
        () => deleteSessionCore(ctx, id, LIMITS),
        (error) => {
          assert.ok(error instanceof DeleteError)
          assert.equal(error.status, 500)
          assert.equal(error.code, 'log-removal-failed')
          assert.ok(error.details.failed.some((entry) => entry.path === id && entry.error === 'rename failed'))
          return true
        },
      )
      assert.ok(released.includes(id))
      assert.ok(released.includes('delete-throw'))
      assert.equal(existsSync(dir), true)
      assert.ok(projTable.has(id))
      assert.deepEqual(registry.list()[0].sessionIds, [id])
      assert.deepEqual(registry.pinnedSessionIds, [id])
    })
  })

  test('8) logless projection-only session with reserveDeletion removes projection and keeps logRemoved false', async () => {
    await withTemporaryHome(async () => {
      const id = 'session-logless-rc1'
      const projTable = createMemoryTable({ [id]: { rows: { title: { val: 'Ghost' } } } })
      const registry = createFakeWorkspaceRegistry({ sessionIds: [id] })
      const deleted = []
      const released = []
      const persistence = {
        capabilities: () => ({ delete: true }),
        async stat() { return undefined },
        async reserveDeletion(target) {
          return {
            async delete() { deleted.push(target) },
            async release() { released.push(target) },
          }
        },
      }
      const ctx = createFakeContext({ projTable, registry, persistence })
      const result = await deleteSessionCore(ctx, id, LIMITS)

      assert.equal(result.ok, true)
      assert.equal(result.complete, true)
      assert.equal(result.session.lease, 'released')
      assert.equal(result.session.leaseEvidence, 'deletion-reservation')
      assert.equal(result.storage.logRemoved, false)
      assert.equal(result.storage.logVerified, true)
      assert.equal(result.storage.projRemoved, true)
      assert.equal(result.storage.workspaceRemoved, true)
      assert.deepEqual(deleted.sort(), ['logless-rc1', id].sort())
      assert.deepEqual(released.sort(), ['logless-rc1', id].sort())
    })
  })
})

describe('DSH 0.4.0-rc.1: ~deleting-* residue filtering', () => {
  test('9) sessionLogScan, attachment GC, and sweepOrphans ignore ~deleting-* dirs even with corrupt logs', async () => {
    await withTemporaryHome(async (home) => {
      const hash = 'a'.repeat(64)
      const blobPath = join(home, 'attachments', 'v1', 'objects', 'aa', hash)
      mkdirSync(join(home, 'attachments', 'v1', 'objects', 'aa'), { recursive: true })
      writeFileSync(blobPath, 'blob-data')
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
      utimesSync(blobPath, old, old)

      const liveId = 'session-alive-rc1'
      createSessionFixture(home, liveId, [{ type: 'msg', text: 'no attachments' }])
      const deadId = 'session-dead-rc1'
      createSessionFixture(home, deadId, [{ type: 'msg', text: `sha256:${hash}` }])

      // Corrupt JSONL deletion residue referencing the same hash (must be ignored).
      const residueName = `${encodeSegment('session-old-rc1')}${DELETION_RESIDUE_INFIX}abcdef012345`
      const residueDir = join(home, 'sessions', PROJECT, residueName)
      mkdirSync(residueDir, { recursive: true })
      writeFileSync(join(residueDir, 'corrupt.jsonl.zstd'), Buffer.from('not-a-valid-zstd-frame'))
      assert.equal(isDeletionResidue(residueName), true)
      assert.equal(isDeletionResidue(encodeSegment(liveId)), false)

      const scan = sessionLogScan()
      assert.equal(scan.complete, true)
      assert.equal(scan.dirs.some((entry) => entry.name === residueName), false)
      assert.equal(scan.dirs.length, 2)

      // Targeted GC is not aborted or fooled by the corrupt residue directory.
      const gc = await gcSessionAttachments(deadId, new Set([hash]))
      assert.equal(gc.skipped, false)
      assert.equal(gc.removed, 1)
      assert.equal(existsSync(blobPath), false)

      // Orphan GC and sweepOrphans also ignore the corrupt residue directory.
      const orphanGc = await gcOrphanAttachments({ dryRun: true })
      assert.equal(orphanGc.skipped, false)

      const projTable = createMemoryTable({ [liveId]: { rows: {} } })
      const sweep = await sweepOrphans(createFakeContext({ projTable, registry: createFakeWorkspaceRegistry({ sessionIds: [liveId] }) }), { dryRun: true })
      assert.equal(sweep.incomplete, false)
      assert.equal(sweep.scan.sessionDirs, 2)
    })
  })
})

describe('DSH 0.4.0-rc.1: WorkspaceRegistry.headers eviction', () => {
  test('10) cleanupWorkspaceAccounting evicts deleted variants from registry.headers after detachSession', async () => {
    const id = 'session-hdr-clean'
    const other = 'session-hdr-other'
    const registry = createFakeWorkspaceRegistry({
      sessionIds: [id, other],
      headers: { [id]: { id }, 'hdr-clean': { id: 'hdr-clean' }, [other]: { id: other } },
    })
    const removed = await cleanupWorkspaceAccounting(createFakeContext({ registry }), id)
    assert.equal(removed, true)
    assert.deepEqual(registry.calls[0], ['detachSession', id, true])
    assert.equal(registry.headers.has(id), false)
    assert.equal(registry.headers.has('hdr-clean'), false)
    assert.equal(registry.headers.has(other), true)

    // Evicting only registry.headers when no durable accounting exists must not flip removed to true.
    const headersOnly = createFakeWorkspaceRegistry({ headers: { [id]: { id } } })
    const removedHeadersOnly = await cleanupWorkspaceAccounting(createFakeContext({ registry: headersOnly }), id)
    assert.equal(removedHeadersOnly, false)
    assert.equal(headersOnly.headers.has(id), false)
  })
})

describe('DSH 0.4.0-rc.1: client localStorage keys & contentWidth protection', () => {
  test('11) preserves dsh.conversation.contentWidth while clearing 0.4.0-rc.1 and legacy per-session keys', () => {
    const live = 'session-11111111-1111-1111-1111-111111111111'
    const dead = 'session-22222222-2222-2222-2222-222222222222'
    const sweepStorage = createMemoryStorage({
      'dsh.conversation.contentWidth': '780',
      [`dsh.conversation.${live}`]: 'live draft',
      [`dsh.conversation.${dead}`]: 'dead draft',
      [`dsh.schedule.task-tab.v1.${dead}`]: '{}',
      [`dsh.schedule.taskTabs.v1.${dead}`]: '{}',
      [`dsh.composer-draft-attachments-unloaded.${dead}`]: '1',
      [`dsh.terminal.binding.v1.${dead}`]: '"term-1"',
      [`dsh.schedule.task-tab.v1.${live}`]: '{}',
      [`dsh.composer-draft-attachments-unloaded.${live}`]: '1',
      [`dsh.terminal.binding.v1.${live}`]: '"term-2"',
    })
    const client = loadClient(sweepStorage)
    client.sweepStaleClientState([{ sessionId: live }])

    assert.equal(sweepStorage.getItem('dsh.conversation.contentWidth'), '780')
    assert.equal(sweepStorage.getItem(`dsh.conversation.${dead}`), null)
    assert.equal(sweepStorage.getItem(`dsh.schedule.task-tab.v1.${dead}`), null)
    assert.equal(sweepStorage.getItem(`dsh.schedule.taskTabs.v1.${dead}`), null)
    assert.equal(sweepStorage.getItem(`dsh.composer-draft-attachments-unloaded.${dead}`), null)
    assert.equal(sweepStorage.getItem(`dsh.terminal.binding.v1.${dead}`), null)
    assert.equal(sweepStorage.getItem(`dsh.conversation.${live}`), 'live draft')
    assert.equal(sweepStorage.getItem(`dsh.schedule.task-tab.v1.${live}`), '{}')
    assert.equal(sweepStorage.getItem(`dsh.composer-draft-attachments-unloaded.${live}`), '1')
    assert.equal(sweepStorage.getItem(`dsh.terminal.binding.v1.${live}`), '"term-2"')

    // Targeted clear also preserves contentWidth even for a hypothetical id named `contentWidth`.
    const clearStorage = createMemoryStorage({
      'dsh.conversation.contentWidth': '820',
      [`dsh.schedule.task-tab.v1.${live}`]: '{}',
      [`dsh.composer-draft-attachments-unloaded.${live}`]: '1',
      [`dsh.terminal.binding.v1.${live}`]: '"term-2"',
    })
    const clearClient = loadClient(clearStorage)
    clearClient.clearClientSessionState('contentWidth')
    assert.equal(clearStorage.getItem('dsh.conversation.contentWidth'), '820')

    clearClient.clearClientSessionState(live)
    assert.equal(clearStorage.getItem('dsh.conversation.contentWidth'), '820')
    assert.equal(clearStorage.getItem(`dsh.schedule.task-tab.v1.${live}`), null)
    assert.equal(clearStorage.getItem(`dsh.composer-draft-attachments-unloaded.${live}`), null)
    assert.equal(clearStorage.getItem(`dsh.terminal.binding.v1.${live}`), null)
  })
})

describe('DSH 0.4.0-rc.1 & EOL cap: engines.dsh compatibility gate', () => {
  test('12) package.json version is 2.7.2 and engines.dsh admits 0.3.0-rc.2 – 0.4.0 while rejecting 0.4.1-alpha+ and 0.5.0', () => {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'))
    assert.equal(pkg.version, '2.7.2')
    assert.equal(pkg.engines.dsh, '^0.3.0-rc.2 || >=0.4.0-alpha.1 <0.4.1-0')
    assert.equal(satisfiesRangeWithPrerelease('0.3.0-rc.1', pkg.engines.dsh), false)
    assert.equal(satisfiesRangeWithPrerelease('0.3.0-rc.2', pkg.engines.dsh), true)
    assert.equal(satisfiesRangeWithPrerelease('0.3.9', pkg.engines.dsh), true)
    assert.equal(satisfiesRangeWithPrerelease('0.4.0-alpha.1', pkg.engines.dsh), true)
    assert.equal(satisfiesRangeWithPrerelease('0.4.0-rc.1', pkg.engines.dsh), true)
    assert.equal(satisfiesRangeWithPrerelease('0.4.0', pkg.engines.dsh), true)
    assert.equal(satisfiesRangeWithPrerelease('0.4.1-alpha.1', pkg.engines.dsh), false)
    assert.equal(satisfiesRangeWithPrerelease('0.4.1-alpha.2', pkg.engines.dsh), false)
    assert.equal(satisfiesRangeWithPrerelease('0.4.1', pkg.engines.dsh), false)
    assert.equal(satisfiesRangeWithPrerelease('0.5.0', pkg.engines.dsh), false)
    assert.equal(satisfiesRangeWithPrerelease('0.5.0-alpha.1', pkg.engines.dsh), false)
  })
})
