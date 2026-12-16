import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import vm from 'node:vm'

import { encodeSegment } from '../src/host/core.js'
import { deleteSessionCore } from '../src/host/delete-session.js'
import { listSessions, sweepOrphans } from '../src/host/sessions.js'

const CLIENT_PATH = fileURLToPath(new URL('../src/client.js', import.meta.url))

function withTemporaryHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-delete-'))
  process.env.DSH_HOME = home
  return Promise.resolve()
    .then(() => run(home))
    .finally(() => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    })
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

function loadClient(storage = createMemoryStorage()) {
  let registration = null
  const window = {
    __ModuleLoader__: { load(value) { registration = value } },
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const context = vm.createContext({
    window,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    setTimeout() { return 0 },
    clearTimeout() {},
    fetch: async () => ({ ok: false, json: async () => ({}) }),
  })
  vm.runInContext(readFileSync(CLIENT_PATH, 'utf8'), context, { filename: 'src/client.js' })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } } },
    useState() {},
    useEffect() {},
    useCallback(fn) { return fn },
  }
  const exported = registration.factory((id) => (id === 'react' ? React : {
    Modal() {},
    MenuItemButton() {},
    IconTrashOutlineRegular() {},
  }))
  return { exported, storage }
}

describe('host boundaries', { concurrency: false }, () => {
  test('encodeSegment keeps only safe path characters and special-cases dot segments', () => {
    assert.equal(encodeSegment('aZ09._-'), 'aZ09._-')
    assert.equal(encodeSegment('.'), '~002E')
    assert.equal(encodeSegment('..'), '~002E~002E')
    assert.equal(encodeSegment('a~b'), 'a~007Eb')
    assert.equal(encodeSegment('会话'), '~4F1A~8BDD')
    assert.throws(() => encodeSegment(''), /cannot encode empty path segment/)
  })

  test('deleteSessionCore rejects unsafe or non-string ids before touching services', async () => {
    const unreadableCtx = { get() { throw new Error('services must not be touched') } }
    for (const value of ['', '   ', '../etc', 'a/b', 'a\\b', 'a*b', 'a\u0001b', 'name.', 'name. ', 'x'.repeat(201), 42, null]) {
      await assert.rejects(
        deleteSessionCore(unreadableCtx, value),
        (error) => error.name === 'DeleteError'
          && error.status === 400
          && error.code === 'invalid-id'
          && error.details === null,
        `expected invalid-id rejection for ${JSON.stringify(value)}`,
      )
    }
  })

  test('deleteSessionCore returns the idempotent duplicate shape for an already visited id', async () => {
    const duplicate = await deleteSessionCore({}, 'session-visited', { visited: new Set(['session-visited']) })
    assert.equal(duplicate.ok, true)
    assert.equal(duplicate.complete, true)
    assert.equal(duplicate.partial, false)
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.sessionId, 'session-visited')
    assert.deepEqual(duplicate.failures, [])
    assert.deepEqual(duplicate.cascade.deletedChildIds, [])
    assert.equal(duplicate.storage.logRemoved, false)
    assert.equal(duplicate.storage.workspaceRemoved, false)
  })

  test('a readable empty or missing sessions root is not proof that residue can be swept', async () => {
    await withTemporaryHome(async (home) => {
      const missing = await sweepOrphans({ get() { throw new Error('must not be read when skipped') } })
      assert.equal(missing.skipped, true)
      assert.equal(missing.incomplete, false)
      assert.match(missing.reason, /holds no session directory/)

      mkdirSync(join(home, 'sessions'), { recursive: true })
      const empty = await sweepOrphans({})
      assert.equal(empty.skipped, true)
      assert.equal(empty.incomplete, false)
      assert.equal(empty.candidates.checked, 0)
      assert.equal(empty.applied, false)
    })
  })

  test('a sessions path that cannot be read marks the sweep incomplete and performs no writes', async () => {
    await withTemporaryHome(async (home) => {
      writeFileSync(join(home, 'sessions'), 'not a directory')
      let writes = 0
      const ctx = {
        get(name) {
          if (name === 'storageDomain') return { get() { writes += 1; return null } }
          return null
        },
      }
      const report = await sweepOrphans(ctx, { dryRun: false, attachments: true })
      assert.equal(report.skipped, true)
      assert.equal(report.incomplete, true)
      assert.equal(report.applied, false)
      assert.equal(report.removed.projRows, 0)
      assert.equal(report.removed.accounting, 0)
      assert.equal(report.removed.emptyDirs, 0)
      assert.equal(report.removed.attachments, null)
      assert.equal(writes, 0)
    })
  })

  test('a broken projection listing is reported as incomplete without hiding other safe work', async () => {
    await withTemporaryHome(async (home) => {
      mkdirSync(join(home, 'sessions', 'project', 'ordinary'), { recursive: true })
      const table = {
        entries() {
          const error = new Error('access denied')
          error.code = 'EACCES'
          throw error
        },
        delete() { throw new Error('must not delete after an unreadable listing') },
      }
      const ctx = {
        get(name) {
          if (name === 'storageDomain') {
            return { get: () => ({ table: () => table }) }
          }
          return null
        },
      }
      const report = await sweepOrphans(ctx, { dryRun: false })
      assert.equal(report.skipped, false)
      assert.equal(report.incomplete, true)
      assert.equal(report.failures.length, 1)
      assert.deepEqual(
        { part: report.failures[0].part, id: report.failures[0].id, error: report.failures[0].error },
        { part: 'projcache', id: null, error: 'EACCES' },
      )
      assert.equal(report.removed.projRows, 0)
      assert.equal(report.applied, false)
    })
  })

  test('sweepOrphans defaults to a dry run and only removes projection orphans when applied', async () => {
    await withTemporaryHome(async (home) => {
      mkdirSync(join(home, 'sessions', 'project', 'still-present'), { recursive: true })
      const rows = new Map([
        ['ghost-session', { rows: {} }],
        ['still-present', { rows: {} }],
      ])
      const deleted = []
      const table = {
        entries: () => Array.from(rows.entries()),
        get: (id) => rows.get(id),
        // KvTable.delete returns whether the row existed at its slot; repeat
        // verification slots are silent no-ops once it is absent.
        delete: (id) => {
          const existed = rows.delete(id)
          if (existed) deleted.push(id)
          return existed
        },
      }
      const ctx = {
        get(name) {
          if (name === 'storageDomain') return { get: () => ({ table: () => table }) }
          return null
        },
      }

      const preview = await sweepOrphans(ctx)
      assert.equal(preview.dryRun, true)
      assert.equal(preview.applied, false)
      assert.deepEqual(Array.from(preview.candidates.projRows), ['ghost-session'])
      assert.deepEqual(deleted, [])
      assert.equal(rows.has('ghost-session'), true)

      const applied = await sweepOrphans(ctx, { dryRun: false })
      assert.equal(applied.dryRun, false)
      assert.equal(applied.applied, true)
      assert.equal(applied.removed.projRows, 1)
      assert.equal(applied.failures.length, 0)
      assert.deepEqual(deleted, ['ghost-session'])
      assert.equal(rows.has('still-present'), true)
    })
  })

  test('listSessions tolerates missing services, broken reads and malformed rows', async () => {
    assert.deepEqual(await listSessions({ get: () => null }), [])
    assert.deepEqual(await listSessions({ get: () => ({ get() { throw new Error('not started') } }) }), [])

    const records = [
      ['alpha', { rows: { title: { val: 'Alpha title' } }, identity: { createdAt: 123 } }],
      ['beta', { rows: { title: { val: 42 } } }],
      ['gamma', null],
      ['delta', { rows: null, identity: {} }],
    ]
    const ctx = {
      get(name) {
        if (name === 'storageDomain') {
          return { get: () => ({ table: () => ({ entries: () => records }) }) }
        }
        if (name === 'agents') {
          return { get(id) { if (id === 'alpha') throw new Error('transitional'); return id === 'beta' } }
        }
        return null
      },
    }
    const list = JSON.parse(JSON.stringify(await listSessions(ctx)))
    assert.deepEqual(list, [
      { sessionId: 'alpha', title: 'Alpha title', createdAt: 123, running: false },
      { sessionId: 'beta', title: null, createdAt: null, running: true },
      { sessionId: 'delta', title: null, createdAt: null, running: false },
    ])
  })
})

describe('client helper boundaries', { concurrency: false }, () => {
  test('validSessionId matches the host path-segment rule', () => {
    const { exported } = loadClient()
    const { validSessionId } = exported.__test
    assert.equal(validSessionId('  session-ok  '), 'session-ok')
    for (const value of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a*b', 'x\u0001y', 'trailing.', 'trailing. ', 'x'.repeat(201), null, 1]) {
      assert.equal(validSessionId(value), null, `expected rejection for ${JSON.stringify(value)}`)
    }
  })

  test('title matching keeps exact, fork-base and partial buckets distinct and strictly prioritised', () => {
    const { exported } = loadClient()
    const { titleCandidates, pickCandidates } = exported.__test
    const byId = {
      'exact-id': { title: '  Release   notes ' },
      'base-id': { title: 'Release notes (1)' },
      'partial-id': { title: 'Old Release notes draft' },
      unrelated: { title: 'Something else' },
    }
    const raw = titleCandidates(byId, 'Release notes')
    const buckets = JSON.parse(JSON.stringify(raw))
    assert.deepEqual(buckets.exact.map((entry) => entry.sessionId), ['exact-id'])
    assert.deepEqual(buckets.base.map((entry) => entry.sessionId), ['base-id'])
    assert.deepEqual(buckets.partial.map((entry) => entry.sessionId), ['partial-id'])
    assert.equal(JSON.parse(JSON.stringify(pickCandidates(raw)))[0].sessionId, 'exact-id')

    delete byId['exact-id']
    const baseWins = titleCandidates(byId, 'Release notes')
    assert.equal(JSON.parse(JSON.stringify(pickCandidates(baseWins)))[0].sessionId, 'base-id')
    delete byId['base-id']
    const partialWins = titleCandidates(byId, 'Release notes')
    assert.equal(JSON.parse(JSON.stringify(pickCandidates(partialWins)))[0].sessionId, 'partial-id')
    assert.deepEqual(JSON.parse(JSON.stringify(titleCandidates(byId, '   '))), { exact: [], base: [], partial: [] })
  })

  test('main-session detection prefers retainedBy facts over current/workspace fallbacks', () => {
    const { exported } = loadClient()
    const { isMainSession } = exported.__test
    assert.equal(isMainSession('a', { byId: { a: { retainedBy: { mainView: 2 } }, b: {} }, current: 'b' }), true)
    assert.equal(isMainSession('b', { byId: { a: { retainedBy: { mainView: 2 } }, b: {} }, current: 'b' }), false)
    assert.equal(isMainSession('b', { byId: { b: { retainedBy: { mainView: 0 } } }, current: 'b' }), false)
    assert.equal(isMainSession('a', { byId: {} }, { mainReference: { sessionId: 'a' } }), true)
    assert.equal(isMainSession('', { current: '' }), false)
    assert.equal(isMainSession('a', null), false)
  })

  test('next-session selection skips deleted spellings, archived entries and subagents', () => {
    const { exported } = loadClient()
    const { pickNextSessionId } = exported.__test
    const snapshot = {
      ids: ['session-old', 'session-archived', 'session-child', 'session-normal', 'session-later'],
      byId: {
        'session-archived': {},
        'session-child': { origin: 'subagent' },
        'session-normal': { origin: 'main' },
      },
    }
    assert.equal(pickNextSessionId('old', snapshot, ['session-archived']), 'session-normal')
    assert.equal(pickNextSessionId('old', snapshot, ['session-archived', 'session-normal', 'session-later']), null)
    assert.equal(pickNextSessionId('old', null, []), null)
    assert.equal(pickNextSessionId('old', { ids: 'not-an-array' }, []), null)
  })

  test('empty or missing live lists cannot trigger a stale-state sweep', () => {
    const storage = createMemoryStorage({
      'dsh.conversation.session-stale': '{"draft":true}',
      'dsh.genui.interaction': '{not-json',
    })
    const { exported } = loadClient(storage)
    assert.equal(exported.__test.sweepStaleClientState([]), 0)
    assert.equal(exported.__test.sweepStaleClientState(null), 0)
    assert.deepEqual(storage.keys(), ['dsh.conversation.session-stale', 'dsh.genui.interaction'])
    assert.equal(storage.getItem('dsh.genui.interaction'), '{not-json')
  })

  test('targeted cleanup keeps malformed foreign values and ignores empty ids', () => {
    const malformed = '{not-json'
    const storage = createMemoryStorage({
      'dsh.conversation.session-dead': 'draft',
      'dsh.conversation.session-dead-extra': 'foreign',
      'dsh.genui.interaction': malformed,
      'dsh.sessions.current': malformed,
      unrelated: 'keep',
    })
    const { exported } = loadClient(storage)
    assert.equal(exported.__test.clearClientSessionState(''), 0)
    assert.equal(exported.__test.clearClientSessionState('dead'), 1)
    assert.deepEqual(storage.keys(), [
      'dsh.conversation.session-dead-extra',
      'dsh.genui.interaction',
      'dsh.sessions.current',
      'unrelated',
    ])
    assert.equal(storage.getItem('dsh.genui.interaction'), malformed)
    assert.equal(storage.getItem('dsh.sessions.current'), malformed)
  })
})
