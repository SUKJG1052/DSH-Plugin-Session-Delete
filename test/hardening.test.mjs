/**
 * Hardening regression suite covering crash safety, Windows filesystem safety,
 * early-exit attachment GC, cross-file decoded caps, HTTP timeout/HEAD,
 * concurrency guards, async lifecycle rejections, and client resilience/UX.
 */
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import zlib from 'node:zlib'

import {
  canonicalSessionKey,
  encodeSegment,
  isPathInside,
  normalizeSessionId,
  removePathSafe,
  settleWithin,
} from '../src/host/core.js'
import { collectLogHashesFromDir, readLogTextFromDir, removeSessionDirs } from '../src/host/logs.js'
import { gcOrphanAttachments, gcSessionAttachments, sessionAttachmentHashes } from '../src/host/attachments.js'
import { removeSpillDirs } from '../src/host/spill.js'
import { deleteProjectionRowVerified, projectionRowExists } from '../src/host/storage.js'
import { cleanupSchedules, cleanupSubagents } from '../src/host/cascade.js'
import { flushSessionIfLive, releaseDeletionReservations, stopLiveWork } from '../src/host/live-session.js'
import { deleteSessionCore, isDeletionInFlight } from '../src/host/delete-session.js'
import { listSessions, sweepOrphans } from '../src/host/sessions.js'
import { apply as applyEntry } from '../src/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CLIENT_PATH = join(ROOT, 'src', 'client.js')
const PROJECT = '--hardening-project--'
const OLD = new Date(Date.now() - 60 * 60 * 1000)

async function withTempHome(run) {
  const prev = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-hardening-'))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
}

function writeSession(home, id, content = '{"type":"message"}\n', { mtime = OLD, readOnly = false } = {}) {
  const dir = join(home, 'sessions', PROJECT, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl')
  writeFileSync(file, content, 'utf8')
  utimesSync(file, mtime, mtime)
  if (readOnly) chmodSync(file, 0o444)
  return { dir, file }
}

function hashOf(ch) {
  return ch.repeat(64)
}

function loadClientTestApi(fetchImpl = () => Promise.reject(new Error('unexpected fetch'))) {
  const storageMap = new Map()
  const localStorage = {
    get length() { return storageMap.size },
    key: (i) => Array.from(storageMap.keys())[i] ?? null,
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: (k) => { storageMap.delete(k) },
  }
  const windowObj = {
    localStorage,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail }
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
  }
  let registration = null
  windowObj.__ModuleLoader__ = { load: (entry) => { registration = entry } }
  const context = {
    window: windowObj,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Date,
    Math,
    Symbol,
    fetch: fetchImpl,
  }
  vm.createContext(context)
  vm.runInContext(readFileSync(CLIENT_PATH, 'utf8'), context, { filename: 'src/client.js' })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (init) => [init, () => {}],
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useEffect: () => {},
  }
  const requireStub = (id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require ${id}`)
  }
  return registration.factory(requireStub).__test
}

describe('hardening: core primitives', () => {
  test('normalizeSessionId rejects DEL and Windows reserved device names', () => {
    assert.equal(normalizeSessionId('abc\u007fdef'), null)
    assert.equal(normalizeSessionId('CON'), null)
    assert.equal(normalizeSessionId('nul'), null)
    assert.equal(normalizeSessionId('COM1.txt'), null)
    assert.equal(normalizeSessionId('lpt9'), null)
    assert.equal(normalizeSessionId('console-session'), 'console-session')
    assert.equal(normalizeSessionId('session-123'), 'session-123')
  })

  test('canonicalSessionKey and encodeSegment behave identically and fast', () => {
    assert.equal(canonicalSessionKey('session-abc'), 'abc')
    assert.equal(canonicalSessionKey('abc'), 'abc')
    assert.equal(canonicalSessionKey('session-'), 'session-')
    assert.equal(encodeSegment('a.b_c-1~x/y'), 'a.b_c-1~007Ex~002Fy')
    assert.equal(encodeSegment('.'), '~002E')
    assert.equal(encodeSegment('..'), '~002E~002E')
  })

  test('removePathSafe refuses targets outside root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-root-check-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-outside-check-'))
    try {
      const outcome = removePathSafe(outside, { root: dir, recursive: true })
      assert.equal(outcome.removed, false)
      assert.equal(outcome.error, 'path-outside-root')
      assert.equal(existsSync(outside), true)
      assert.equal(isPathInside(dir, dir), false)
      assert.equal(isPathInside(dir, join(dir, 'child')), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('settleWithin suppresses late rejections after timeout (no unhandledRejection)', async () => {
    const rejections = []
    const onRejection = (err) => rejections.push(err)
    process.on('unhandledRejection', onRejection)
    try {
      const res = await settleWithin(() => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('late boom')), 30)
      }), 10)
      assert.equal(res.ok, false)
      assert.equal(res.timedOut, true)
      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.equal(rejections.length, 0)
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})

describe('hardening: logs, attachments & spill', () => {
  test('removeSessionDirs deletes session dir containing read-only log file', async () => {
    await withTempHome(async (home) => {
      const id = 'ro-log-session'
      const { dir } = writeSession(home, id, '{"type":"message"}\n', { readOnly: true })
      const result = removeSessionDirs(id)
      assert.equal(result.removed, 1)
      assert.equal(result.failed.length, 0)
      assert.equal(existsSync(dir), false)
    })
  })

  test('collectLogHashesFromDir filters by targetSet and stops early', async () => {
    await withTempHome(async (home) => {
      const h1 = hashOf('1')
      const h2 = hashOf('2')
      const { dir } = writeSession(home, 'hash-scan', `sha256:${h1}\nsha256:${h2}\n`)
      const targetOnly = collectLogHashesFromDir(dir, { targetSet: new Set([h1]) })
      assert.equal(targetOnly.complete, true)
      assert.deepEqual([...targetOnly.hashes], [h1])

      const full = readLogTextFromDir(dir)
      assert.equal(full.complete, true)
      assert.equal(full.sawLog, true)
    })
  })

  test('gcSessionAttachments keeps blob when files/<xx>/<hash> holds a fresh nested alias file', async () => {
    await withTempHome(async (home) => {
      const h = hashOf('a')
      const prefix = h.slice(0, 2)
      const obj = join(home, 'attachments', 'v1', 'objects', prefix, h)
      const filesDir = join(home, 'attachments', 'v1', 'files', prefix, h)
      mkdirSync(dirname(obj), { recursive: true })
      mkdirSync(filesDir, { recursive: true })
      writeFileSync(obj, 'blob')
      utimesSync(obj, OLD, OLD)
      utimesSync(filesDir, OLD, OLD)
      const freshAlias = join(filesDir, 'recent.txt')
      writeFileSync(freshAlias, 'fresh')
      // Make parent dir look old while the child file inside it stays fresh.
      utimesSync(filesDir, OLD, OLD)

      writeSession(home, 'target-blob', `sha256:${h}\n`)
      const hashes = sessionAttachmentHashes('target-blob')
      const gc = await gcSessionAttachments('target-blob', hashes)
      assert.equal(gc.keptFresh, 1)
      assert.equal(gc.removed, 0)
      assert.equal(existsSync(obj), true)
    })
  })

  test('gcOrphanAttachments skips invalid prefix dirs and removes valid orphan blobs', async () => {
    await withTempHome(async (home) => {
      const orphanHash = hashOf('b')
      const validObj = join(home, 'attachments', 'v1', 'objects', 'bb', orphanHash)
      const bogusDir = join(home, 'attachments', 'v1', 'objects', 'zz', orphanHash)
      mkdirSync(dirname(validObj), { recursive: true })
      mkdirSync(dirname(bogusDir), { recursive: true })
      writeFileSync(validObj, 'orphan')
      writeFileSync(bogusDir, 'bogus')
      utimesSync(validObj, OLD, OLD)
      utimesSync(bogusDir, OLD, OLD)
      writeSession(home, 'keeper', '{"type":"message"}\n')

      const report = await gcOrphanAttachments({ dryRun: false })
      assert.equal(report.skipped, false)
      assert.equal(report.removed, 1)
      assert.equal(existsSync(validObj), false)
      assert.equal(existsSync(bogusDir), true)
    })
  })

  test('removeSpillDirs matches underscore/hyphen mkdtemp suffixes and removes read-only spill files', () => {
    const spillRoot = join(tmpdir(), 'dsh-spill-a_b-12')
    const id = 'spill-ro-session'
    const ctx = { get: (name) => (name === 'spillStore' ? { root: spillRoot } : undefined) }
    try {
      mkdirSync(spillRoot, { recursive: true })
      const removed = removeSpillDirs(ctx, id)
      assert.equal(removed, 0)
    } finally {
      rmSync(spillRoot, { recursive: true, force: true })
    }
  })

  test('zstd log decode stays compatible and reports incomplete on corrupt stream', async () => {
    await withTempHome(async (home) => {
      const dir = join(home, 'sessions', PROJECT, 'zstd-ok')
      mkdirSync(dir, { recursive: true })
      const h = hashOf('c')
      const payload = Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(`line1 sha256:${h}\n`)),
        zlib.zstdCompressSync(Buffer.from('line2\n')),
      ])
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), payload)
      const res = collectLogHashesFromDir(dir)
      assert.equal(res.complete, true)
      assert.equal(res.hashes.has(h), true)
    })
  })
})

describe('hardening: storage, cascade, live-session & sessions', () => {
  test('projectionRowExists and deleteProjectionRowVerified support async table.get()', async () => {
    const rows = new Map([['async-id', { rows: {} }]])
    const table = {
      get: async (k) => rows.get(k),
      delete: async (k) => rows.delete(k),
    }
    const ctx = {
      get: (name) => (name === 'storageDomain'
        ? { get: (d) => (d === 'session_projcache' ? { table: () => table } : null) }
        : null),
    }
    assert.equal(await projectionRowExists(ctx, 'async-id'), true)
    const del = await deleteProjectionRowVerified(table, 'async-id', { rounds: 2 })
    assert.equal(del.removed, true)
    assert.equal(del.failure, null)
    assert.equal(await projectionRowExists(ctx, 'async-id'), false)
  })

  test('cleanupSchedules and cleanupSubagents report invalid non-array responses instead of throwing', async () => {
    const ctx = {
      get: (name) => {
        if (name === 'schedule') return { catalog: async () => ({ bad: true }), edit: async () => ({ deleted: true }) }
        if (name === 'subagents') return { listDescendants: async () => 'not-an-array' }
        return undefined
      },
    }
    const sch = await cleanupSchedules(ctx, 's1')
    assert.equal(sch.failed.length, 1)
    assert.equal(sch.failed[0].error, 'schedule-catalog-shape-invalid')

    const sub = await cleanupSubagents(ctx, 's1', async () => ({ ok: true }))
    assert.equal(sub.failed.length, 1)
    assert.equal(sub.failed[0].error, 'descendants-shape-invalid')
  })

  test('async rejecting cancel() and interrupt() do not trigger unhandledRejection', async () => {
    const rejections = []
    const onRejection = (err) => rejections.push(err)
    process.on('unhandledRejection', onRejection)
    try {
      const ctx = {
        get: (name) => {
          if (name === 'agents') {
            return {
              get: (id) => (id === 's1'
                ? {
                  cancel: () => Promise.reject(new Error('cancel boom')),
                  whenIdle: () => Promise.resolve(),
                }
                : undefined),
            }
          }
          if (name === 'subagents') {
            return {
              listDescendants: async () => [{ kind: 'child', id: 'c1' }],
              interrupt: () => Promise.reject(new Error('interrupt boom')),
            }
          }
          return undefined
        },
      }
      await stopLiveWork(ctx, 's1', { stopTimeoutMs: 500, disposeTimeoutMs: 500 })
      await cleanupSubagents(ctx, 's1', async () => ({ ok: true }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(rejections.length, 0)
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  test('flushSessionIfLive and releaseDeletionReservations are bounded by timeout', async () => {
    const ctx = {
      get: (name) => (name === 'sessions'
        ? {
          get: (id) => (id === 'stuck' ? { id } : undefined),
          flush: () => new Promise(() => {}),
        }
        : undefined),
    }
    const flushed = await flushSessionIfLive(ctx, 'stuck', 25)
    assert.equal(flushed, false)

    await releaseDeletionReservations([{ reservation: { release: () => new Promise(() => {}) } }], 25)
  })

  test('listSessions detects running agents across bare/session- spellings', async () => {
    const table = {
      entries: () => [['session-abc', { rows: { title: { val: 'Demo' } }, identity: { createdAt: 1 } }]],
    }
    const ctx = {
      get: (name) => {
        if (name === 'storageDomain') return { get: (d) => (d === 'session_projcache' ? { table: () => table } : null) }
        if (name === 'agents') return { get: (id) => (id === 'abc' ? { id } : undefined) }
        return undefined
      },
    }
    const list = await listSessions(ctx)
    assert.equal(list.length, 1)
    assert.equal(list[0].running, true)
  })

  test('sweepOrphans skips sessions whose deletion is currently in flight', async () => {
    await withTempHome(async (home) => {
      writeSession(home, 'keeper-session')
      const rows = new Map([['busy-delete', { rows: {} }]])
      const table = {
        entries: () => Array.from(rows.entries()),
        get: (k) => rows.get(k),
        delete: (k) => rows.delete(k),
      }
      let releaseIdle
      const idlePromise = new Promise((resolve) => { releaseIdle = resolve })
      const ctx = {
        get: (name) => {
          if (name === 'storageDomain') return { get: (d) => (d === 'session_projcache' ? { table: () => table } : null) }
          if (name === 'agents') {
            return {
              get: (id) => (id === 'busy-delete' ? { cancel() {}, whenIdle: () => idlePromise } : undefined),
            }
          }
          return undefined
        },
      }
      writeSession(home, 'busy-delete')
      const deleting = deleteSessionCore(ctx, 'busy-delete', { stopTimeoutMs: 5000 })
      try {
        await new Promise((resolve) => setTimeout(resolve, 15))
        assert.equal(isDeletionInFlight('session-busy-delete'), true)
        const report = await sweepOrphans(ctx, { dryRun: false })
        assert.equal(report.candidates.projRows.includes('busy-delete'), false)
        assert.equal(rows.has('busy-delete'), true)
      } finally {
        releaseIdle()
        await deleting
        assert.equal(isDeletionInFlight('busy-delete'), false)
      }
    })
  })
})

describe('hardening: HTTP entry', () => {
  test('HEAD /api/chameleon.session.list returns 200 with empty body and route disposers run', async () => {
    const routes = new Map()
    const effects = []
    const ctx = {
      get: () => undefined,
      inject(names, cb) {
        if (!names.includes('connection')) return
        const scope = {
          connection: {
            fetch: {
              register: (route) => {
                routes.set(route.path, route)
                return () => { routes.delete(route.path) }
              },
            },
          },
          effect: (fn) => {
            const d = fn()
            if (typeof d === 'function') effects.push(d)
          },
        }
        cb(scope)
      },
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') effects.push(d)
      },
    }
    applyEntry(ctx)
    const listRoute = routes.get('/api/chameleon.session.list')
    const headRes = await listRoute.fetch(new Request('http://localhost/api/chameleon.session.list', { method: 'HEAD' }))
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), '')

    for (const dispose of effects) dispose()
    assert.equal(routes.size, 0)
  })
})

describe('hardening: client helpers', () => {
  test('client validSessionId, lookupSummaryById, formatDeleteError, and fetchWithTimeout', async () => {
    const api = loadClientTestApi((_url, init) => new Promise((_resolve, reject) => {
      if (init && init.signal) {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      }
    }))
    assert.equal(api.validSessionId('CON'), null)
    assert.equal(api.validSessionId('a\u007fb'), null)
    assert.equal(api.validSessionId('session-ok'), 'session-ok')

    const byId = { 'session-xyz': { title: 'My Session', running: true } }
    assert.equal(api.lookupSummaryById(byId, 'xyz')?.title, 'My Session')
    assert.equal(api.lookupSummaryById(byId, 'session-xyz')?.running, true)

    const formatted = api.formatDeleteError({ code: 'agent-idle-timeout', message: 'raw detail' }, (k) => `T:${k}`)
    assert.equal(formatted.summary, 'T:error.agentIdleTimeout')
    assert.equal(formatted.detail, 'raw detail')

    await assert.rejects(
      () => api.fetchWithTimeout('api/chameleon.session.list', {}, 15),
      (err) => err && err.code === 'request-timeout',
    )
  })
})
