import assert from 'node:assert/strict'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { describe, test } from 'node:test'

import { encodeSegment } from '../src/host/core.js'
import { deleteSessionCore } from '../src/host/delete-session.js'
import { formatDeleteFailure, formatDeleteReport, formatGcReport } from '../src/host/presentation.js'
import { projectionRowExists, removeProjectionRows } from '../src/host/storage.js'
import { sweepOrphans } from '../src/host/sessions.js'

const CLIENT_PATH = fileURLToPath(new URL('../src/client.js', import.meta.url))
const PROJECT = '--C-Users-regressions-project--'
const OLD = new Date(Date.now() - 40 * 60 * 1000)

async function withTemporaryHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-delete-regressions-'))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

function encodeLog(lines) {
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
  const half = Math.max(1, Math.floor(text.length / 2))
  const parts = [text.slice(0, half), text.slice(half)].filter(Boolean)
  return Buffer.concat(parts.map((part) => zlib.zstdCompressSync(Buffer.from(part, 'utf8'))))
}

function writeSession(home, id, lines = [{ type: 'message' }]) {
  const dir = join(home, 'sessions', PROJECT, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeLog(lines))
  return dir
}

function writeBlob(home, hash, { mtime = OLD } = {}) {
  const dir = join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, hash)
  writeFileSync(file, 'blob')
  if (mtime !== null) utimesSync(file, mtime, mtime)
  return file
}

function createProjectionTable(rows, behavior) {
  return {
    entries: () => Array.from(rows.entries()),
    get: (id) => rows.get(id),
    delete: (id) => behavior(id, rows),
  }
}

function projectionContext(table, extra = {}) {
  return {
    get(name) {
      if (Object.hasOwn(extra, name)) return extra[name]
      if (name === 'storageDomain') {
        return { get: (domain) => (domain === 'session_projcache' ? { table: () => table } : null) }
      }
      return undefined
    },
  }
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
  return registration.factory((id) => (id === 'react' ? React : {
    Modal() {},
    MenuItemButton() {},
    IconTrashOutlineRegular() {},
  }))
}

describe('v2.4.1 候选缺陷回归', { concurrency: false }, () => {
  test('重复结果具备完整形状，格式化时不会抛错也不会声称删掉了会话', async () => {
    const duplicate = await deleteSessionCore({}, 'session-visited', { visited: new Set(['session-visited']) })
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.ok, true)
    assert.deepEqual(Array.from(duplicate.warnings || []), [])
    for (const key of ['matched', 'sessionId', 'cancelRequested', 'cancelError', 'idle', 'idleError', 'scope', 'scopeKind', 'scopeError']) {
      assert.equal(Object.hasOwn(duplicate.agent, key), true, `duplicate.agent.${key}`)
    }
    assert.equal(duplicate.storage.projStatus, 'not-applicable')

    const text = formatDeleteReport(duplicate)
    assert.match(text, /Skipped/i)
    assert.match(text, /duplicate/i)
    assert.doesNotMatch(text, /^Deleted /m)
    assert.doesNotMatch(text, /projcache=/)
  })

  test('投影删除抛错或静默未生效时进入失败列表，格式化不再称 absent/removed', async () => {
    await withTemporaryHome(async (home) => {
      for (const behavior of ['throw', 'noop']) {
        const target = `projection-${behavior}`
        writeSession(home, target)
        const rows = new Map([[target, { rows: {} }]])
        let attempts = 0
        const table = createProjectionTable(rows, (id, currentRows) => {
          attempts += 1
          if (behavior === 'throw') {
            const error = new Error('access denied')
            error.code = 'EACCES'
            throw error
          }
          // Resolve without removing the row: only a post-delete re-read proves removal.
          void id
          void currentRows
        })

        const result = await deleteSessionCore(projectionContext(table), target)

        assert.equal(attempts, 1)
        assert.equal(result.ok, true, '日志主删除仍可完成')
        assert.equal(result.complete, false)
        assert.equal(result.partial, true)
        assert.equal(result.storage.projRemoved, false)
        assert.equal(result.storage.projStatus, behavior === 'throw' ? 'failed' : 'failed')
        const failure = result.failures.find((entry) => entry.stage === 'projcache')
        assert.ok(failure, JSON.stringify(result.failures))
        assert.equal(failure.id, target)
        assert.equal(failure.error, behavior === 'throw' ? 'EACCES' : 'row-still-present')
        assert.equal(rows.has(target), true)

        const text = formatDeleteReport(result)
        assert.match(text, /^Deleted .*: PARTIAL/m)
        assert.match(text, /projcache=failed/)
        assert.doesNotMatch(text, /projcache=(?:absent|removed)/)
        assert.match(text, /projcache/)
        assert.match(text, behavior === 'throw' ? /EACCES/ : /row-still-present/)
      }
    })
  })

  test('投影缓存读取错误是 unknown，不得伪装成没有行', async () => {
    const failedCtx = {
      get(name) {
        if (name === 'storageDomain') return { get() { throw new Error('storage offline') } }
        return undefined
      },
    }
    assert.equal(await projectionRowExists(failedCtx, 'target'), null)
    const removal = await removeProjectionRows(failedCtx, 'target')
    assert.equal(removal.removed, false)
    assert.equal(removal.status, 'unknown')
    assert.equal(removal.failures.length, 1)
    assert.match(removal.failures[0].error, /storage offline/)
  })

  test('孤儿附件删除失败进入 sweep failures 并标记 incomplete，不再静默当作未命中', async () => {
    await withTemporaryHome(async (home) => {
      writeSession(home, 'remaining-live')
      const hash = 'a'.repeat(64)
      const orphan = writeBlob(home, hash)
      const realRmSync = fs.rmSync
      fs.rmSync = (target, options) => {
        if (String(target).includes(hash)) {
          const error = new Error('attachment is read-only')
          error.code = 'EACCES'
          throw error
        }
        return realRmSync(target, options)
      }
      try {
        const report = await sweepOrphans({ get: () => undefined }, { dryRun: false, attachments: true })
        const attachments = report.candidates.attachments
        assert.equal(attachments.candidates, 1)
        assert.equal(attachments.removed, 0)
        assert.equal(attachments.failures.length, 1)
        assert.equal(attachments.failures[0].hash, hash)
        assert.equal(attachments.failures[0].error, 'EACCES')
        assert.equal(report.incomplete, true)
        assert.equal(report.applied, false)
        assert.ok(report.failures.some((entry) => entry.part === 'attachments' && entry.id === hash && entry.error === 'EACCES'))
        assert.equal(existsSync(orphan), true)
        const text = formatGcReport(report, false)
        assert.match(text, /Failures:/)
        assert.match(text, new RegExp(hash))
        assert.match(text, /EACCES/)
      } finally {
        fs.rmSync = realRmSync
      }
    })
  })

  test('目标会话独占附件删除失败进入结果 failures，complete 为 false', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'target-attachment-failure'
      const hash = 'b'.repeat(64)
      writeSession(home, target, [{ type: 'message', attachments: [`sha256:${hash}`] }])
      const blob = writeBlob(home, hash)
      const realRmSync = fs.rmSync
      fs.rmSync = (candidate, options) => {
        if (String(candidate).includes(hash)) {
          const error = new Error('attachment is busy')
          error.code = 'EBUSY'
          throw error
        }
        return realRmSync(candidate, options)
      }
      try {
        const result = await deleteSessionCore({ get: () => undefined }, target)
        assert.equal(result.ok, true)
        assert.equal(result.complete, false)
        assert.equal(result.partial, true)
        assert.equal(result.residue.attachments.removed, 0)
        assert.equal(result.residue.attachments.failures[0].hash, hash)
        assert.equal(result.residue.attachments.failures[0].error, 'EBUSY')
        assert.ok(result.failures.some((entry) => entry.stage === 'attachment' && entry.id === hash && entry.error === 'EBUSY'))
        assert.equal(existsSync(blob), true)
        const text = formatDeleteReport(result)
        assert.match(text, /PARTIAL/)
        assert.match(text, /EBUSY/)
      } finally {
        fs.rmSync = realRmSync
      }
    })
  })

  test('定时任务删除返回 undefined/null 时不算成功，父删除继续但报告 PARTIAL', async () => {
    await withTemporaryHome(async (home) => {
      for (const answer of [undefined, null]) {
        const target = `schedule-${answer === undefined ? 'undefined' : 'null'}`
        writeSession(home, target)
        const schedule = {
          catalog: async () => [{ id: 'task-1', target: { sessionId: target } }],
          edit: async () => answer,
        }
        const result = await deleteSessionCore({ get: (name) => (name === 'schedule' ? schedule : undefined) }, target)
        assert.equal(result.ok, true, '级联失败不阻断父日志删除')
        assert.equal(result.cascade.schedules.found, 1)
        assert.equal(result.cascade.schedules.deleted, 0)
        assert.equal(result.cascade.schedules.failed.length, 1)
        assert.deepEqual(JSON.parse(JSON.stringify(result.cascade.schedules.failed[0])), {
          id: 'task-1',
          stage: 'delete',
          error: 'delete-unconfirmed',
        })
        assert.equal(result.complete, false)
        assert.equal(result.partial, true)
        assert.ok(result.failures.some((entry) => entry.stage === 'schedule' && entry.id === 'task-1' && entry.error === 'delete-unconfirmed'))
      }
    })
  })

  test('级联已删除子会话与任务后释放失败：不再声称什么都没删，失败摘要列出已删子会话', async () => {
    await withTemporaryHome(async (home) => {
      const parent = 'parent-release-failure'
      const child = 'child-already-deleted'
      const parentLog = writeSession(home, parent)
      const childLog = writeSession(home, child)
      const tasks = new Map([['task-1', { id: 'task-1', target: { sessionId: parent } }]])
      const schedule = {
        catalog: async () => Array.from(tasks.values()),
        edit: async ({ id }) => {
          if (!tasks.delete(id)) return { code: 'schedule_not_found' }
          return { deleted: true }
        },
      }
      const entry = { id: parent }
      const store = new Map([[parent, entry]])
      const liveSession = { id: parent }
      const sessions = {
        get: (id) => (id === parent ? liveSession : undefined),
        flush: async () => undefined,
        store: { get: (id) => store.get(id) },
      }
      const ctx = {
        get(name) {
          if (name === 'schedule') return schedule
          if (name === 'sessions') return sessions
          if (name === 'subagents') {
            return { listDescendants: async () => [{ kind: 'child', id: child }] }
          }
          return undefined
        },
      }

      let error = null
      try {
        await deleteSessionCore(ctx, parent)
      } catch (caught) {
        error = caught
      }

      assert.ok(error)
      assert.equal(error.status, 409)
      assert.equal(error.code, 'detach-unsupported')
      assert.equal(existsSync(childLog), false, '子会话确实已经删除')
      assert.equal(tasks.size, 0, '定时任务确实已经删除')
      assert.equal(existsSync(parentLog), true, '父日志仍未删除')
      assert.doesNotMatch(error.message, /nothing was deleted/i)
      assert.match(error.message, /target log/i)
      assert.equal(error.details.cascade.childSessions, 1)
      assert.deepEqual(Array.from(error.details.cascade.deletedChildIds), [child])
      assert.equal(error.details.cascade.schedules.deleted, 1)

      const text = formatDeleteFailure(error)
      assert.match(text, /Stopped at: release/)
      assert.doesNotMatch(text, /no later step ran/)
      assert.match(text, /already removed/i)
      assert.ok(text.includes(child), text)
      assert.match(text, /schedules=1/)
    })
  })

  test('本地状态清扫遇到非空但全部无效的列表时不清任何键', () => {
    const storage = createMemoryStorage({
      'dsh.conversation.session-dead': 'draft',
      'dsh.genui.interaction': JSON.stringify({ order: ['f:session-dead:dom:1'], 'f:session-dead:dom:1': {} }),
      unrelated: 'keep',
    })
    const exported = loadClient(storage)
    const before = JSON.stringify(storage.keys().sort())

    assert.equal(exported.__test.sweepStaleClientState([null, {}, { sessionId: '' }]), 0)
    assert.equal(exported.__test.sweepStaleClientState([{ sessionId: 'live' }, { sessionId: '' }]), 0)
    assert.equal(JSON.stringify(storage.keys().sort()), before)
    assert.equal(storage.getItem('dsh.conversation.session-dead'), 'draft')
  })

  test('残留清扫读取投影缓存服务失败时标 incomplete，不把未知当作没有行', async () => {
    await withTemporaryHome(async (home) => {
      writeSession(home, 'some-log')
      const ctx = {
        get(name) {
          if (name === 'storageDomain') return { get() { throw new Error('projection service offline') } }
          return undefined
        },
      }
      const report = await sweepOrphans(ctx, { dryRun: false })
      assert.equal(report.incomplete, true)
      assert.equal(report.failures.length, 1)
      assert.deepEqual(
        { part: report.failures[0].part, id: report.failures[0].id, error: report.failures[0].error },
        { part: 'projcache', id: null, error: 'projection service offline' },
      )
      assert.deepEqual(Array.from(report.candidates.projRows), [])
      assert.equal(report.removed.projRows, 0)
      assert.equal(report.applied, false)
    })
  })
})
