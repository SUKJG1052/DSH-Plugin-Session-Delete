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
import zlib from 'node:zlib'
import { describe, test } from 'node:test'

import { cleanupSubagents } from '../src/host/cascade.js'
import { encodeSegment } from '../src/host/core.js'
import { deleteSessionCore } from '../src/host/delete-session.js'
import { readLogTextFromDir } from '../src/host/logs.js'
import { stopLiveWork } from '../src/host/live-session.js'
import { sweepOrphans } from '../src/host/sessions.js'
import { cleanupWorkspaceAccounting } from '../src/host/storage.js'
import vm from 'node:vm'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROJECT = '--C-Users-review-fixes-project--'
const OLD = new Date(Date.now() - 40 * 60 * 1000)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function withTemporaryHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-delete-review-'))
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

function namedError(name, message) {
  const error = new Error(message)
  error.name = name
  return error
}

async function expectReject(promise) {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}

/** One live session with the DSH 0.3 store shape (rc.2 through rc.4) and a public persistence stub. */
function createLiveContext(home, target, options = {}) {
  const state = {
    sessions: new Map([[target, { session: { id: target } }]]),
    detached: 0,
    canceled: false,
    projRows: new Map(options.projRows || [[target, { rows: {} }]]),
    projDeleteCalls: 0,
  }
  const entry = {
    detach() {
      state.sessions.delete(target)
      state.detached += 1
      options.onDetach?.()
    },
  }
  const sessions = {
    get: (id) => state.sessions.get(id)?.session,
    flush: async () => true,
    store: {
      get: (id) => (id === target ? (state.sessions.has(id) ? entry : undefined) : undefined),
    },
  }
  const agent = options.agent === undefined
    ? { cancel() { state.canceled = true }, whenIdle: async () => {} }
    : options.agent
  const agents = { get: (id) => (id === target ? agent : undefined) }
  const projTable = options.projTable || {
    entries: () => Array.from(state.projRows.entries()),
    get: (id) => state.projRows.get(id),
    delete: (id) => {
      state.projDeleteCalls += 1
      return state.projRows.delete(id)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions
      if (name === 'agents') return agents
      if (name === 'sessionPersistence') return options.persistence
      if (name === 'storageDomain') {
        return { get: (domain) => (domain === 'session_projcache' ? { table: () => projTable } : null) }
      }
      return undefined
    },
  }
  return { ctx, state, agent, projTable }
}

describe('评审修复回归：投影缓存', { concurrency: false }, () => {
  test('detach 触发的异步 put 落地后，排队在其后的 delete 会真正删除并确认', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'projection-race-target'
      const dir = writeSession(home, target)
      const rows = new Map()
      let tail = Promise.resolve()
      const enqueue = (operation) => {
        const run = tail.then(operation)
        tail = run.then(() => {}, () => {})
        return run
      }
      const table = {
        entries: () => Array.from(rows.entries()),
        get: (id) => rows.get(id),
        // KvTable.put mutates memory only after the durable write resolves.
        put: (id, value) => enqueue(async () => {
          await sleep(25)
          rows.set(id, value)
        }),
        delete: (id) => enqueue(async () => {
          await sleep(5)
          return rows.delete(id)
        }),
      }
      const harness = createLiveContext(home, target, {
        projTable: table,
        onDetach() {
          // The projection cache's session/disposed listener: a detached
          // checkpoint put whose memory update cannot be visible to a
          // pre-delete table.get() yet.
          void table.put(target, { rows: { title: { val: 'late detach write' } } })
        },
      })

      const result = await deleteSessionCore(harness.ctx, target)
      await sleep(40)

      assert.equal(result.ok, true)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.storage.projRemoved, true)
      assert.equal(result.storage.projStatus, 'removed')
      assert.equal(rows.has(target), false, '删除归位后不得再冒出幽灵投影行')
      assert.equal(existsSync(dir), false)
    })
  })

  test('首次 delete 之后才排队的 put 会被后续验证槽位等待并删除', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'projection-late-put-target'
      writeSession(home, target)
      const rows = new Map([[target, { rows: { initial: true } }]])
      let tail = Promise.resolve()
      let deleteCalls = 0
      let putCalls = 0
      const enqueue = (operation) => {
        const run = tail.then(operation)
        tail = run.then(() => {}, () => {})
        return run
      }
      const table = {
        entries: () => Array.from(rows.entries()),
        get: (id) => rows.get(id),
        put: (id, value) => enqueue(async () => {
          await sleep(15)
          putCalls += 1
          rows.set(id, value)
        }),
        delete: (id) => enqueue(async () => {
          await sleep(2)
          deleteCalls += 1
          const existed = rows.delete(id)
          if (existed && id === target && deleteCalls === 1) {
            // A put queued behind the first delete, as an in-flight checkpoint
            // continuation would do after the pre-delete snapshot was taken.
            void table.put(id, { rows: { late: true } })
          }
          return existed
        }),
      }
      const harness = createLiveContext(home, target, { projTable: table })

      const result = await deleteSessionCore(harness.ctx, target)

      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.storage.projRemoved, true)
      assert.equal(putCalls, 1, '测试必须真的执行了晚到 put')
      assert.equal(rows.has(target), false)
    })
  })
})

describe('评审修复回归：附件扫描', { concurrency: false }, () => {
  test('readLogTextFromDir 把不可读目录标为 incomplete 而不是 null/空目录', async () => {
    await withTemporaryHome(async (home) => {
      const notADir = join(home, 'plain-file')
      writeFileSync(notADir, 'not a directory')
      const result = readLogTextFromDir(notADir)
      assert.equal(result.complete, false)
      assert.equal(result.sawLog, false)
      assert.equal(typeof result.error, 'string')
    })
  })

  test('其他会话目录读失败时，专属旧附件整体保留并标 skipped', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'attachment-target'
      const other = 'attachment-other'
      const hash = 'a'.repeat(64)
      const targetDir = writeSession(home, target, [{ type: 'message', attachments: [`sha256:${hash}`] }])
      const otherDir = writeSession(home, other)
      const blob = writeBlob(home, hash)
      const realReaddirSync = fs.readdirSync
      fs.readdirSync = function patched(dir, ...args) {
        if (String(dir) === otherDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return realReaddirSync.call(fs, dir, ...args)
      }
      let result
      try {
        result = await deleteSessionCore({ get: () => undefined }, target)
      } finally {
        fs.readdirSync = realReaddirSync
      }

      assert.equal(result.ok, true)
      assert.equal(existsSync(targetDir), false)
      assert.equal(result.residue.attachments?.skipped, true)
      assert.equal(result.residue.attachments?.removed, 0)
      assert.equal(result.warnings.includes('attachment-gc-skipped'), true)
      assert.equal(existsSync(blob), true, '扫描不完整时不得删除任何附件')
    })
  })

  test('孤儿附件清扫遇到不可读日志也标 incomplete 并保留 blob', async () => {
    await withTemporaryHome(async (home) => {
      const live = 'attachment-sweep-live'
      const liveDir = writeSession(home, live)
      const orphan = writeBlob(home, 'b'.repeat(64))
      const realReaddirSync = fs.readdirSync
      fs.readdirSync = function patched(dir, ...args) {
        if (String(dir) === liveDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return realReaddirSync.call(fs, dir, ...args)
      }
      let report
      try {
        report = await sweepOrphans({ get: () => undefined }, { dryRun: false, attachments: true })
      } finally {
        fs.readdirSync = realReaddirSync
      }

      assert.equal(report.incomplete, true)
      assert.equal(report.candidates.attachments?.skipped, true)
      assert.equal(report.removed.attachments?.removed || 0, 0)
      assert.equal(existsSync(orphan), true)
    })
  })
})

describe('评审修复回归：子代理诊断与级联上限', { concurrency: false }, () => {
  test('corrupt/unavailable 诊断计入失败，unsupported 才是可跳过项', async () => {
    await withTemporaryHome(async (home) => {
      const parent = 'diagnostic-parent'
      const child = 'diagnostic-child'
      const corrupt = 'diagnostic-corrupt'
      const unavailable = 'diagnostic-unavailable'
      const parentDir = writeSession(home, parent)
      const childDir = writeSession(home, child)
      const corruptDir = writeSession(home, corrupt)
      const unavailableDir = writeSession(home, unavailable)
      const descendants = [
        { kind: 'child', id: child, depth: 1 },
        { kind: 'diagnostic', id: corrupt, depth: 1, reason: 'corrupt' },
        { kind: 'diagnostic', id: unavailable, depth: 1, reason: 'unavailable' },
        { kind: 'diagnostic', id: 'diagnostic-unsupported', depth: 1, reason: 'unsupported' },
      ]
      const ctx = {
        get(name) {
          if (name === 'subagents') {
            return {
              listDescendants: async (root) => (root === parent ? descendants : []),
              interrupt() {},
            }
          }
          return undefined
        },
      }

      const result = await deleteSessionCore(ctx, parent)

      assert.equal(result.ok, true)
      assert.equal(result.complete, false)
      assert.equal(result.partial, true)
      assert.equal(existsSync(parentDir), false)
      assert.equal(existsSync(childDir), false)
      assert.equal(existsSync(corruptDir), true, '诊断分支本身不能被当作已清理')
      assert.equal(existsSync(unavailableDir), true)
      assert.ok(result.failures.some((entry) => entry.stage === 'subagent' && entry.id === corrupt && entry.error === 'diagnostic-corrupt'), JSON.stringify(result.failures))
      assert.ok(result.failures.some((entry) => entry.stage === 'subagent' && entry.id === unavailable && entry.error === 'diagnostic-unavailable'), JSON.stringify(result.failures))
      assert.ok(result.cascade.subagents.skipped.some((entry) => entry.id === 'diagnostic-unsupported' && entry.reason === 'diagnostic-unsupported'))
      assert.equal(result.cascade.subagents.found, 1)
      assert.equal(result.cascade.subagents.deleted, 1)
    })
  })

  test('cleanupSubagents 的 limit 真正截断 children，并把未处理项计为失败', async () => {
    const entries = ['child-1', 'child-2', 'child-3'].map((id) => ({ kind: 'child', id }))
    const ctx = {
      get: (name) => (name === 'subagents'
        ? { listDescendants: async () => entries, interrupt() {} }
        : undefined),
    }
    const deleted = []
    const report = await cleanupSubagents(ctx, 'root', async (id) => {
      deleted.push(id)
      return { ok: true, sessionId: id }
    }, { limit: 2 })

    assert.deepEqual(deleted, ['child-1', 'child-2'])
    assert.equal(report.found, 3)
    assert.equal(report.attempted, 2)
    assert.equal(report.deleted, 2)
    assert.equal(report.truncated, true)
    assert.deepEqual(JSON.parse(JSON.stringify(report.failed)), [
      { id: 'child-3', stage: 'cascade-limit', error: 'cascade-limit' },
    ])
  })

  test('编排器把剩余级联预算传给 cleanupSubagents：预算为 0 时不删子会话且 complete=false', async () => {
    await withTemporaryHome(async (home) => {
      const parent = 'budget-parent'
      const child = 'budget-child'
      const parentDir = writeSession(home, parent)
      const childDir = writeSession(home, child)
      const ctx = {
        get(name) {
          if (name === 'subagents') {
            return {
              listDescendants: async (root) => (root === parent ? [{ kind: 'child', id: child }] : []),
              interrupt() {},
            }
          }
          return undefined
        },
      }
      const visited = new Set(Array.from({ length: 199 }, (_, index) => `previsited-${index}`))

      const result = await deleteSessionCore(ctx, parent, { visited })

      assert.equal(result.ok, true)
      assert.equal(result.complete, false)
      assert.equal(result.cascade.subagents.found, 1)
      assert.equal(result.cascade.subagents.attempted, 0)
      assert.equal(result.cascade.subagents.truncated, true)
      assert.equal(existsSync(parentDir), false)
      assert.equal(existsSync(childDir), true, '超出安全上限的子会话必须保留')
      assert.ok(result.failures.some((entry) => entry.stage === 'subagent' && entry.id === child && entry.error === 'cascade-limit'), JSON.stringify(result.failures))
    })
  })
})

describe('评审修复回归：活会话释放与租约证据', { concurrency: false }, () => {
  test('whenIdle 不可用时 fail-closed，不进入 detach/删除', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'no-when-idle-target'
      const dir = writeSession(home, target)
      const harness = createLiveContext(home, target, {
        agent: { cancel() { this.canceled = true } },
      })

      const error = await expectReject(deleteSessionCore(harness.ctx, target))

      assert.equal(error?.status, 409)
      assert.equal(error?.code, 'agent-idle-unavailable')
      assert.match(error?.message || '', /nothing was deleted/)
      assert.equal(existsSync(dir), true)
      assert.equal(harness.state.sessions.has(target), true)
      assert.equal(harness.state.projRows.has(target), true)
      assert.equal(harness.state.projDeleteCalls, 0)
    })
  })

  test('公开写租约探针：重试到原 writer 释放，拿到探针句柄后立即 close', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-success-target'
      const dir = writeSession(home, target)
      let opens = 0
      let closes = 0
      const persistence = {
        open: async (id, access) => {
          assert.equal(id, target)
          assert.equal(access, 'write')
          opens += 1
          if (opens < 3) throw namedError('SessionAlreadyOwnedError', 'owned by closing writer')
          return { close: async () => { closes += 1 } }
        },
      }
      const harness = createLiveContext(home, target, { persistence })

      const result = await deleteSessionCore(harness.ctx, target, { releaseTimeoutMs: 500 })

      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.session.present, false)
      assert.equal(result.session.lease, 'released')
      assert.equal(result.session.leaseEvidence, 'write-open-probe')
      assert.equal(result.session.attempts, 3)
      assert.equal(opens, 3)
      assert.equal(closes, 1)
      assert.equal(existsSync(dir), false)
    })
  })

  test('租约探针超时：409 write-open-timeout；迟到的探针句柄仍会被关闭，不遗留租约', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-probe-timeout-target'
      const dir = writeSession(home, target)
      let resolveOpen
      const gate = new Promise((resolve) => { resolveOpen = resolve })
      let closes = 0
      const persistence = {
        open: () => gate.then(() => ({ close: async () => { closes += 1 } })),
      }
      const harness = createLiveContext(home, target, { persistence })

      const error = await expectReject(deleteSessionCore(harness.ctx, target, { releaseTimeoutMs: 30 }))

      assert.equal(error?.status, 409)
      assert.equal(error?.code, 'session-release-unconfirmed')
      assert.equal(error?.details?.session?.lease, 'unconfirmed')
      assert.equal(error?.details?.session?.error, 'write-open-timeout')
      assert.equal(existsSync(dir), true)
      assert.equal(harness.state.projDeleteCalls, 0)
      assert.equal(closes, 0)

      resolveOpen()
      await sleep(10)
      assert.equal(closes, 1, '超时后迟到解析的探针句柄必须被关闭')
    })
  })

  test('租约一直被占用：409 session-release-unconfirmed，日志、投影、工作区归属均保留', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-contended-target'
      const dir = writeSession(home, target)
      let opens = 0
      const persistence = {
        open: async () => {
          opens += 1
          throw namedError('SessionAlreadyOwnedError', 'still owned by active writer')
        },
      }
      const harness = createLiveContext(home, target, { persistence })

      const error = await expectReject(deleteSessionCore(harness.ctx, target, { releaseTimeoutMs: 70 }))

      assert.ok(error)
      assert.equal(error.status, 409)
      assert.equal(error.code, 'session-release-unconfirmed')
      assert.equal(error.details?.stage, 'release')
      assert.equal(error.details?.session?.lease, 'unconfirmed')
      assert.equal(error.details?.session?.leaseEvidence, 'write-open-probe')
      assert.equal(error.details?.session?.error, 'session-already-owned')
      assert.ok(opens >= 1)
      assert.equal(existsSync(dir), true)
      assert.equal(harness.state.projRows.has(target), true)
      assert.equal(harness.state.projDeleteCalls, 0)
    })
  })

  test('公开持久化探针返回其他错误：lease=unknown 并阻止删除', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-unknown-target'
      const dir = writeSession(home, target)
      const persistence = {
        open: async () => { throw namedError('SessionPersistenceCorruptionError', 'corrupt log') },
      }
      const harness = createLiveContext(home, target, { persistence })

      const error = await expectReject(deleteSessionCore(harness.ctx, target, { releaseTimeoutMs: 100 }))

      assert.equal(error?.status, 409)
      assert.equal(error?.code, 'session-release-unconfirmed')
      assert.equal(error?.details?.session?.lease, 'unknown')
      assert.equal(error?.details?.session?.leaseEvidence, 'write-open-probe')
      assert.match(String(error?.details?.session?.error), /corrupt log/)
      assert.equal(existsSync(dir), true)
      assert.equal(harness.state.projDeleteCalls, 0)
    })
  })

  test('探针句柄 close 失败：lease=unconfirmed 并阻止删除', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-close-fails-target'
      const dir = writeSession(home, target)
      const persistence = {
        open: async () => ({
          close: async () => {
            const error = new Error('lease release refused')
            error.code = 'EBUSY'
            throw error
          },
        }),
      }
      const harness = createLiveContext(home, target, { persistence })

      const error = await expectReject(deleteSessionCore(harness.ctx, target, { releaseTimeoutMs: 200 }))

      assert.equal(error?.status, 409)
      assert.equal(error?.code, 'session-release-unconfirmed')
      assert.equal(error?.details?.session?.lease, 'unconfirmed')
      assert.equal(error?.details?.session?.error, 'EBUSY')
      assert.equal(existsSync(dir), true)
      assert.equal(harness.state.projDeleteCalls, 0)
    })
  })

  test('未落盘的活会话：open(write) 报 not found 表示无租约可等，报 not-applicable 并继续删除', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-no-artifact-target'
      // An unmaterialized live session has no session directory yet; only its
      // live-store entry and projection row exist.
      const persistence = {
        open: async () => { throw namedError('SessionPersistenceNotFoundError', 'session not found') },
      }
      const harness = createLiveContext(home, target, { persistence })

      const result = await deleteSessionCore(harness.ctx, target, { releaseTimeoutMs: 100 })

      assert.equal(result.ok, true)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.session.lease, 'not-applicable')
      assert.equal(result.session.leaseEvidence, 'no-stored-artifact')
      assert.equal(harness.state.detached, 1)
      assert.equal(harness.state.projRows.has(target), false)
    })
  })

  test('没有 persistence 服务时只报告 not-applicable，不冒充 released', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-no-persistence-target'
      writeSession(home, target)
      const harness = createLiveContext(home, target)

      const result = await deleteSessionCore(harness.ctx, target)

      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.session.lease, 'not-applicable')
      assert.equal(result.session.leaseEvidence, 'no-persistence-service')
      assert.equal(result.session.present, false)
    })
  })

  test('冷会话不调用写租约探针，明确标为 session-not-live/not-applicable', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'lease-cold-target'
      writeSession(home, target)
      let opens = 0
      const persistence = { open: async () => { opens += 1; throw new Error('must not be called') } }
      const ctx = {
        get(name) {
          if (name === 'sessionPersistence') return persistence
          if (name === 'sessions') return { get: () => undefined }
          return undefined
        },
      }

      const result = await deleteSessionCore(ctx, target)

      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(opens, 0)
      assert.equal(result.session.lease, 'not-applicable')
      assert.equal(result.session.leaseEvidence, 'session-not-live')
    })
  })
})

describe('评审修复回归：运行时形状与版本断言', { concurrency: false }, () => {
  test('package.json 的 engines.dsh 同时覆盖 0.3.x 与 0.4.x，不再写死精确版本', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    // Two caret ranges OR'd together. Caret on a pre-1.0 minor expands to
    // >=lower <next-minor-0, so this is >=0.3.0-rc.2 <0.4.0-0 ||
    // >=0.4.0-alpha.1 <0.5.0-0: the whole 0.3 line plus the whole 0.4 line.
    //
    // Both bounds must copy their release verbatim, prerelease suffix
    // included: a bare ^0.4.0 would reject the 0.4.0-alpha.1 runtime, because
    // a prerelease only matches a range whose comparator carries a
    // prerelease on the same [major, minor, patch] tuple.
    //
    // The `||` is intentional here and is the one place this repo allows it:
    // two adjacent major lines cannot be expressed as one contiguous range
    // without relying on DSH's includePrerelease evaluation. DSH does pass
    // includePrerelease: true (dsh-app-boot/src/plugin-compatibility.ts), so a
    // single ">=0.3.0-rc.2 <0.5.0-0" would also work *inside DSH* — this form
    // additionally reads correctly under plain SemVer.
    //
    // The runtime shape checks in live-session remain the safety boundary for
    // the one private capability the feature needs.
    assert.equal(pkg.engines?.dsh, '^0.3.0-rc.2 || ^0.4.0-alpha.1')
    // Guard the bound semantics rather than just the literal string.
    for (const part of pkg.engines.dsh.split('||').map((s) => s.trim())) {
      assert.match(part, /^\^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/, `each range must keep its prerelease suffix: ${part}`)
    }
  })

  test('sessions 服务存在但缺少 get：在删除前报 live-state-unknown', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'registry-shape-target'
      const dir = writeSession(home, target)
      const ctx = {
        get(name) {
          if (name === 'sessions') return {}
          return undefined
        },
      }
      const error = await expectReject(deleteSessionCore(ctx, target))
      assert.equal(error?.status, 500)
      assert.equal(error?.code, 'live-state-unknown')
      assert.equal(existsSync(dir), true)
    })
  })

  test('sessions.get 抛错：不再继续到级联/日志删除，报 live-state-unknown', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'registry-throws-target'
      const dir = writeSession(home, target)
      let subagentCalls = 0
      const ctx = {
        get(name) {
          if (name === 'sessions') return { get() { throw new Error('registry offline') } }
          if (name === 'subagents') {
            return { listDescendants: async () => { subagentCalls += 1; return [] } }
          }
          return undefined
        },
      }
      const error = await expectReject(deleteSessionCore(ctx, target))
      assert.equal(error?.status, 500)
      assert.equal(error?.code, 'live-state-unknown')
      assert.equal(subagentCalls, 0)
      assert.equal(existsSync(dir), true)
    })
  })

  test('sessions 服务有 get 但私有 store 形态缺失且会话仍 live：409 detach-unsupported', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'detach-shape-target'
      const dir = writeSession(home, target)
      const ctx = {
        get(name) {
          if (name === 'sessions') {
            return { get: (id) => (id === target ? { id: target } : undefined), flush: async () => true }
          }
          return undefined
        },
      }
      const error = await expectReject(deleteSessionCore(ctx, target))
      assert.equal(error?.status, 409)
      assert.equal(error?.code, 'detach-unsupported')
      assert.match(error?.message || '', /entry table/)
      assert.equal(existsSync(dir), true)
    })
  })
})

describe('评审修复回归：边界条件与竞态修复', () => {
  test('级联删除子会话时透传自定义 limits，不再静默回退 15 秒默认超时', async () => {
    await withTemporaryHome(async (home) => {
      const parent = 'parent-limits-test'
      const child = 'child-limits-stuck'
      writeSession(home, parent)
      writeSession(home, child)
      const stuckAgent = { cancel() {}, whenIdle: () => new Promise(() => {}) }
      const ctx = {
        get(name) {
          if (name === 'agents') return { get: (id) => (id === child ? stuckAgent : undefined) }
          if (name === 'subagents') {
            return { listDescendants: async () => [{ kind: 'child', id: child }] }
          }
          return undefined
        },
      }
      const started = Date.now()
      const result = await deleteSessionCore(ctx, parent, { stopTimeoutMs: 40 })
      const elapsed = Date.now() - started
      assert.equal(result.ok, true)
      assert.equal(result.complete, false)
      assert.ok(elapsed < 1000, `expected child timeout near 40ms, took ${elapsed}ms`)
      assert.ok(result.failures.some((item) => item.stage === 'subagent' && item.id === child))
    })
  })

  test('cleanupWorkspaceAccounting：detachSession 失败时不误报 removed=true，原地变更成功时正确报 true', async () => {
    // 1. detachSession 抛错且列表未变：必须返回 false
    const failingWorkspace = {
      sessionIds: ['ws-fail-target'],
      async detachSession() { throw new Error('detach failed') },
    }
    const failCtx = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return { list: () => [failingWorkspace], pinnedSessionIds: [], archivedSessionIds: [] }
        }
        return undefined
      },
    }
    assert.equal(await cleanupWorkspaceAccounting(failCtx, 'ws-fail-target'), false)

    // 2. workspace.sessionIds 原地 splice 变更：必须返回 true
    const mutableWorkspace = {
      sessionIds: ['ws-mut-target', 'ws-other'],
      async detachSession(id) {
        const idx = this.sessionIds.indexOf(id)
        if (idx >= 0) this.sessionIds.splice(idx, 1)
      },
    }
    const okCtx = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return { list: () => [mutableWorkspace], pinnedSessionIds: [], archivedSessionIds: [] }
        }
        return undefined
      },
    }
    assert.equal(await cleanupWorkspaceAccounting(okCtx, 'ws-mut-target'), true)
    assert.deepEqual(mutableWorkspace.sessionIds, ['ws-other'])
  })

  test('visited 与 inFlight 规范键一致：父会话为 session- 前缀而子项返回裸 id 时按 duplicate 跳过而非 409', async () => {
    await withTemporaryHome(async (home) => {
      const parent = 'session-same-key-1'
      writeSession(home, parent)
      const ctx = {
        get(name) {
          if (name === 'subagents') {
            return { listDescendants: async () => [{ kind: 'child', id: 'same-key-1' }] }
          }
          return undefined
        },
      }
      const result = await deleteSessionCore(ctx, parent)
      assert.equal(result.ok, true)
      assert.equal(result.complete, true)
      assert.equal(result.failures.length, 0)
      assert.ok(result.skipped.some((item) => item.stage === 'subagent' && item.id === 'same-key-1' && item.reason === 'duplicate'))
    })
  })

  test('写租约探针：handle.close() 遵守剩余预算，且主拼法 not-found 时继续探查变体拼法', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'session-alt-lease'
      const bare = 'alt-lease'
      writeSession(home, bare)
      let bareCalls = 0
      const persistence = {
        async open(id, mode) {
          assert.equal(mode, 'write')
          if (id === target) throw namedError('SessionPersistenceNotFoundError', 'not found under prefixed id')
          if (id === bare) {
            bareCalls += 1
            if (bareCalls === 1) throw namedError('SessionAlreadyOwnedError', 'still owned under bare id')
            return { async close() {} }
          }
          throw namedError('SessionPersistenceNotFoundError', 'unknown')
        },
      }
      const { ctx } = createLiveContext(home, target, { persistence })
      const result = await deleteSessionCore(ctx, target, { releaseTimeoutMs: 500 })
      assert.equal(result.ok, true)
      assert.equal(result.session.lease, 'released')
      assert.equal(bareCalls, 2)
    })

    // close() 卡死时总耗时受 releaseTimeoutMs 限制，不会翻倍
    await withTemporaryHome(async (home) => {
      const target = 'close-budget-target'
      writeSession(home, target)
      let calls = 0
      const persistence = {
        async open() {
          calls += 1
          if (calls === 1) {
            await sleep(40)
            throw namedError('SessionAlreadyOwnedError', 'closing')
          }
          return { close: () => new Promise(() => {}) }
        },
      }
      const { ctx } = createLiveContext(home, target, { persistence })
      const started = Date.now()
      const error = await expectReject(deleteSessionCore(ctx, target, { releaseTimeoutMs: 120 }))
      const elapsed = Date.now() - started
      assert.equal(error?.status, 409)
      assert.equal(error?.details?.session?.error, 'probe-close-timeout')
      assert.ok(elapsed < 220, `expected bounded close timeout near 120ms, took ${elapsed}ms`)
    })
  })

  test('目录型附件 files/<xx>/<hash> 内含只读子文件（0o444）时也能成功清理', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'ro-file-dir-target'
      const hash = 'a'.repeat(64)
      writeSession(home, target, [{ type: 'message', text: `sha256:${hash}` }])
      const filesDir = join(home, 'attachments', 'v1', 'files', hash.slice(0, 2), hash)
      mkdirSync(filesDir, { recursive: true })
      const aliasFile = join(filesDir, 'report.txt')
      writeFileSync(aliasFile, 'hello')
      utimesSync(aliasFile, OLD, OLD)
      utimesSync(filesDir, OLD, OLD)
      fs.chmodSync(aliasFile, 0o444)

      const result = await deleteSessionCore({ get: () => undefined }, target)
      assert.equal(result.ok, true)
      assert.equal(result.complete, true)
      assert.equal(existsSync(filesDir), false)
    })
  })

  test('客户端 clearClientSessionState：短 id 不误删 dsh.sessions.current 中包含尾数或其它字段的会话', () => {
    const storage = new Map([
      ['dsh.sessions.current', JSON.stringify({ sessionId: 'session-21', version: 1 })],
      ['dsh.conversation.1', 'draft-1'],
      ['dsh.conversation.21', 'draft-21'],
    ])
    const localStorage = {
      get length() { return storage.size },
      key: (index) => Array.from(storage.keys())[index] ?? null,
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    }
    let loaded = null
    const sandbox = {
      window: { localStorage, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
      setTimeout,
      clearTimeout,
      fetch: async () => ({ ok: false }),
      __ModuleLoader__: { load(spec) { loaded = spec } },
    }
    sandbox.window.__ModuleLoader__ = sandbox.__ModuleLoader__
    const source = readFileSync(join(ROOT, 'src', 'client.js'), 'utf8')
    vm.runInNewContext(source, sandbox)
    const mod = loaded.factory((id) => {
      if (id === 'react') {
        return { createElement: () => null, useState: () => [null, () => {}], useEffect: () => {}, useCallback: (fn) => fn, useRef: (v) => ({ current: v }) }
      }
      throw new Error(`unexpected require: ${id}`)
    })

    mod.__test.clearClientSessionState('1')
    assert.equal(storage.has('dsh.conversation.1'), false)
    assert.equal(storage.has('dsh.conversation.21'), true)
    assert.equal(storage.has('dsh.sessions.current'), true)

    // 纯文本旧格式同样要求左边界：session-21 不应被 1 误删，session-1 应被删除
    storage.set('dsh.sessions.current', 'session-21')
    mod.__test.clearClientSessionState('1')
    assert.equal(storage.has('dsh.sessions.current'), true)

    storage.set('dsh.sessions.current', 'session-1')
    mod.__test.clearClientSessionState('1')
    assert.equal(storage.has('dsh.sessions.current'), false)
  })
})

describe('深度审计回归：客户端锁死、匹配边界与宿主安全', { concurrency: false }, () => {
  function createPersistentReact() {
    const store = new Map()
    let cursor = null
    let onUpdate = () => {}
    const slot = (init) => {
      const key = `${cursor.path}#${cursor.index++}`
      if (!store.has(key)) store.set(key, init)
      const set = (next) => {
        store.set(key, typeof next === 'function' ? next(store.get(key)) : next)
        onUpdate()
      }
      return [store.get(key), set]
    }
    const React = {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) {
        const merged = { ...(props || {}) }
        const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
        if (flat.length > 0) merged.children = flat.length === 1 ? flat[0] : flat
        return { type, props: merged }
      },
      useState: (init) => slot(init),
      useRef: (init) => {
        const key = `${cursor.path}#${cursor.index++}`
        if (!store.has(key)) store.set(key, { current: init })
        return store.get(key)
      },
      useCallback: (fn) => fn,
      useEffect: (fn) => { cursor.effects.push(fn) },
    }
    const ran = new Set()
    function render(node, path = 'root') {
      if (node === null || node === undefined || typeof node === 'boolean') return node
      if (typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((child, i) => render(child, `${path}.${i}`))
      if (typeof node !== 'object') return node
      const { type, props } = node
      if (typeof type === 'function') {
        const prev = cursor
        cursor = { path, index: 0, effects: [] }
        try {
          return render(type(props), path)
        } finally {
          const effects = cursor.effects
          cursor = prev
          if (!ran.has(path)) {
            ran.add(path)
            for (const eff of effects) eff()
          }
        }
      }
      return node
    }
    return {
      React,
      mount(component, props) {
        let tree = null
        const draw = () => { tree = render({ type: component, props: props || {} }) }
        onUpdate = draw
        draw()
        return () => tree
      },
    }
  }

  function loadClientApp({ storage = new Map(), services = {}, fetchImpl } = {}) {
    const localStorage = {
      get length() { return storage.size },
      key: (i) => Array.from(storage.keys())[i] ?? null,
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    }
    const listeners = new Map()
    const window = {
      localStorage,
      CustomEvent: class CustomEvent {
        constructor(type, init) { this.type = type; this.detail = init && init.detail }
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
      dispatchEvent(ev) {
        for (const fn of Array.from(listeners.get(ev.type) || [])) fn(ev)
        return true
      },
    }
    let loaded = null
    window.__ModuleLoader__ = { load(spec) { loaded = spec } }
    const sandbox = {
      window,
      navigator: { languages: ['zh-CN'], language: 'zh-CN' },
      console,
      setTimeout,
      clearTimeout,
      fetch: fetchImpl || (async () => ({ ok: false, status: 500, json: async () => ({}) })),
    }
    vm.runInNewContext(readFileSync(join(ROOT, 'src', 'client.js'), 'utf8'), sandbox)
    const { React, mount } = createPersistentReact()
    const primitives = {
      Modal: (props) => ({ type: 'Modal', props }),
      MenuItemButton: (props) => ({ type: 'MenuItemButton', props }),
      IconTrashOutlineRegular: (props) => ({ type: 'svg', props }),
    }
    const exported = loaded.factory((id) => {
      if (id === 'react') return React
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected require: ${id}`)
    })
    const registered = []
    const deferred = []
    const makeScope = (names) => {
      const scope = { get: (n) => services[n], effect: (fn) => fn() }
      for (const n of names) scope[n] = services[n]
      return scope
    }
    const ctx = {
      get: (name) => services[name],
      inject(names, callback) {
        if (names.every((n) => Boolean(services[n]))) {
          callback(makeScope(names))
        } else {
          deferred.push({ names, callback })
        }
      },
      effect: (fn) => fn(),
      slots: {
        inject: (_name, cb) => cb(),
        register(descriptor, component) {
          const rec = { descriptor, component, disposed: false }
          registered.push(rec)
          return () => { rec.disposed = true }
        },
      },
    }
    exported.apply(ctx)
    const provide = (name, value) => {
      services[name] = value
      for (const item of deferred.splice(0)) {
        if (item.names.every((n) => Boolean(services[n]))) {
          item.callback(makeScope(item.names))
        } else {
          deferred.push(item)
        }
      }
    }
    return { exported, window, registered, mount, provide, storage }
  }

  test('客户端：持久 useRef 下连续删除两个会话不会被 busyRef 永久锁死，进行中事件仍被忽略', async () => {
    let releaseFirst
    const posted = []
    const fetchImpl = (url, init) => {
      if (String(url).endsWith('chameleon.session.delete')) {
        const body = JSON.parse(init.body)
        posted.push(body.sessionId)
        if (body.sessionId === 'session-one') {
          return new Promise((resolve) => {
            releaseFirst = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, complete: true }) })
          })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, complete: true }) })
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) })
    }
    const { window, registered, mount } = loadClientApp({ fetchImpl })
    const dialog = registered.find((r) => r.descriptor.name === 'shell.overlay')
    const tree = mount(dialog.component, {})

    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', { detail: { sessionId: 'session-one', title: 'One' } }))
    const ack1 = tree().props.children.find((c) => c?.type === 'label').props.children[0]
    ack1.props.onChange({ target: { checked: true } })
    tree().props.footer[1].props.onClick()

    // 进行中派发新事件必须被忽略
    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', { detail: { sessionId: 'session-ignored', title: 'Ignored' } }))
    assert.match(JSON.stringify(tree().props.children), /session-one/)
    assert.doesNotMatch(JSON.stringify(tree().props.children), /session-ignored/)

    releaseFirst()
    await sleep(15)
    assert.equal(tree(), null, '第一次删除成功后弹窗应关闭')

    // 第二次打开并删除必须成功
    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', { detail: { sessionId: 'session-two', title: 'Two' } }))
    const second = tree()
    assert.ok(second, '第一次删除后必须能再次打开弹窗')
    assert.match(JSON.stringify(second.props.children), /session-two/)
    const ack2 = second.props.children.find((c) => c?.type === 'label').props.children[0]
    ack2.props.onChange({ target: { checked: true } })
    tree().props.footer[1].props.onClick()
    await sleep(15)
    assert.equal(tree(), null)
    assert.deepEqual(posted, ['session-one', 'session-two'])
  })

  test('客户端：clearClientSessionState 短 id（1 / dom）不误删其他会话的 genui 条目', () => {
    const genuiValue = {
      order: ['f:session-keep:dom:1', 'f:1:dom:x', 'f:dom:dom:y'],
      'f:session-keep:dom:1': { a: 1 },
      'f:1:dom:x': { a: 2 },
      'f:dom:dom:y': { a: 3 },
    }
    const { exported, storage } = loadClientApp({
      storage: new Map([['dsh.genui.interaction', JSON.stringify(genuiValue)]]),
    })
    exported.__test.clearClientSessionState('1')
    exported.__test.clearClientSessionState('dom')
    const after = JSON.parse(storage.get('dsh.genui.interaction'))
    assert.deepEqual(after.order, ['f:session-keep:dom:1'])
    assert.equal(Object.hasOwn(after, 'f:session-keep:dom:1'), true)
    assert.equal(Object.hasOwn(after, 'f:1:dom:x'), false)
    assert.equal(Object.hasOwn(after, 'f:dom:dom:y'), false)
  })

  test('客户端：sweepStaleClientState 在 childSessionId 为空字符串时保留活跃的 dsh.sessions.current', () => {
    const current = JSON.stringify({ sessionId: 'session-live', subagentAddress: { childSessionId: '' } })
    const { exported, storage } = loadClientApp({
      storage: new Map([['dsh.sessions.current', current]]),
    })
    const removed = exported.__test.sweepStaleClientState([{ sessionId: 'session-live' }])
    assert.equal(removed, 0)
    assert.equal(storage.get('dsh.sessions.current'), current)
  })

  test('客户端：contextMenus 延迟到达时会注销先前挂载的旧版侧栏菜单项', () => {
    const menuContributions = []
    const { registered, provide } = loadClientApp({ services: {} })
    const legacy = registered.find((r) => r.descriptor.name === 'sidebar.workspaces.session.menu.item')
    assert.ok(legacy, '初始应挂载旧版侧栏菜单项')
    assert.equal(legacy.disposed, false)

    provide('contextMenus', {
      register(entry) { menuContributions.push(entry); return () => {} },
      notify() {},
    })

    assert.equal(legacy.disposed, true, '新版菜单注册后应注销旧版菜单项')
    assert.equal(menuContributions.length, 2)
  })

  test('stopSessionJobs：忽略 caller 的注册表上，session- 前缀拥有的作业也能被正确停止', async () => {
    const kills = []
    const registry = {
      list: () => [
        { id: 'job-prefixed', owner: 'session-abc', status: 'running' },
        { id: 'job-foreign', owner: 'other-session', status: 'running' },
      ],
      kill(id, caller, reason) {
        kills.push({ id, caller, reason })
        return 'requested'
      },
    }
    const live = await stopLiveWork({ get: (n) => (n === 'jobs' ? registry : undefined) }, 'abc', { stopTimeoutMs: 100, disposeTimeoutMs: 100, releaseTimeoutMs: 100 })
    assert.equal(live.jobs.killed, 1)
    assert.equal(live.jobs.notOwned, 1)
    assert.deepEqual(kills, [{ id: 'job-prefixed', caller: 'session-abc', reason: 'session deleted' }])
  })

  test('stopLiveWork：agents.get 抛错时 fail-closed 返回 agent-registry-unavailable', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'agents-throw-target'
      const dir = writeSession(home, target)
      const ctx = {
        get(name) {
          if (name === 'agents') return { get() { throw new Error('agents offline') } }
          return undefined
        },
      }
      const error = await expectReject(deleteSessionCore(ctx, target))
      assert.equal(error?.status, 409)
      assert.equal(error?.code, 'agent-registry-unavailable')
      assert.equal(existsSync(dir), true)
    })
  })

  test('duplicateResult 包含 0.4.0 jobs 的全部字段', async () => {
    const dup = await deleteSessionCore({}, 'dup-jobs-shape', { visited: new Set(['dup-jobs-shape']) })
    for (const key of ['killed', 'settled', 'failed', 'enumeration', 'attached', 'notOwned']) {
      assert.equal(Object.hasOwn(dup.jobs, key), true, `duplicate.jobs.${key}`)
    }
    assert.equal(dup.jobs.enumeration, 'not-applicable')
  })

  test('不存在的会话 + 投影缓存不可读时 fail-closed 返回 500 projection-state-unknown', async () => {
    await withTemporaryHome(async (home) => {
      mkdirSync(join(home, 'sessions', PROJECT), { recursive: true })
      const ctx = {
        get(name) {
          if (name === 'storageDomain') return { get() { throw new Error('projcache down') } }
          return undefined
        },
      }
      const error = await expectReject(deleteSessionCore(ctx, 'missing-target'))
      assert.equal(error?.status, 500)
      assert.equal(error?.code, 'projection-state-unknown')
    })
  })

  test('附件清理：不向符号链接调用 chmodSync，且跨桶存在新鲜副本时不删除旧 objects blob', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'symlink-and-age-target'
      const hashSym = 'c'.repeat(64)
      const hashAge = 'd'.repeat(64)
      writeSession(home, target, [{ type: 'message', text: `sha256:${hashSym}` }])
      writeSession(home, 'live-holder', [{ type: 'message' }])

      // 1) 符号链接不得被 chmodSync
      const objDir = join(home, 'attachments', 'v1', 'objects', hashSym.slice(0, 2))
      mkdirSync(objDir, { recursive: true })
      const symPath = join(objDir, hashSym)
      writeFileSync(symPath, 'target')
      utimesSync(symPath, OLD, OLD)
      const chmodCalls = []
      const realLstat = fs.lstatSync
      const realChmod = fs.chmodSync
      fs.lstatSync = function patchedLstat(p, ...args) {
        if (String(p) === symPath) {
          return { isDirectory: () => false, isSymbolicLink: () => true, mtimeMs: OLD.getTime() }
        }
        return realLstat.call(fs, p, ...args)
      }
      fs.chmodSync = function patchedChmod(p, mode) {
        chmodCalls.push({ p: String(p), mode })
        return realChmod.call(fs, p, mode)
      }
      try {
        const res = await deleteSessionCore({ get: () => undefined }, target)
        assert.equal(res.ok, true)
        assert.equal(chmodCalls.some((c) => c.p === symPath), false, '不得对符号链接调用 chmodSync')
      } finally {
        fs.lstatSync = realLstat
        fs.chmodSync = realChmod
      }

      // 2) objects/<xx>/<hash> 很旧但 files/<xx>/<hash> 很新鲜：两者都必须保留
      const oldObj = writeBlob(home, hashAge)
      const freshFilesDir = join(home, 'attachments', 'v1', 'files', hashAge.slice(0, 2), hashAge)
      mkdirSync(freshFilesDir, { recursive: true })
      const now = new Date()
      utimesSync(freshFilesDir, now, now)
      const report = await sweepOrphans({ get: () => undefined }, { dryRun: false, attachments: true })
      assert.equal(report.incomplete, false)
      assert.equal(existsSync(oldObj), true, '同哈希存在新鲜 files 副本时不得删除旧 objects')
      assert.equal(existsSync(freshFilesDir), true)
    })
  })

  test('readLogTextFromDir：截断/损坏的 .jsonl.zstd（缺少 zstd magic）标为 incomplete', async () => {
    await withTemporaryHome(async (home) => {
      const dir = join(home, 'sessions', PROJECT, 'corrupt-zstd-dir')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.from([0x28, 0xb5]))
      const result = readLogTextFromDir(dir)
      assert.equal(result.sawLog, true)
      assert.equal(result.complete, false)
    })
  })

  test('sweepOrphans：保护 ctx.sessions 中尚未落盘的活会话，不删除其投影行与工作区归属', async () => {
    await withTemporaryHome(async (home) => {
      writeSession(home, 'persisted-live')
      const unmaterialized = 'unmaterialized-live'
      const ghost = 'truly-ghost'
      const rows = new Map([
        [unmaterialized, { rows: {} }],
        [ghost, { rows: {} }],
      ])
      const wsMembers = new Set([unmaterialized, ghost])
      const table = {
        entries: () => Array.from(rows.entries()),
        get: (id) => rows.get(id),
        delete: (id) => rows.delete(id),
      }
      const registry = {
        pinnedSessionIds: [],
        archivedSessionIds: [],
        list: () => [{
          workspaceId: 'w1',
          sessionIds: [...wsMembers],
          detachSession: async (id) => { wsMembers.delete(id) },
        }],
      }
      const ctx = {
        get(name) {
          if (name === 'sessions') return { get: (id) => (id === unmaterialized ? { id } : undefined) }
          if (name === 'storageDomain') return { get: (d) => (d === 'session_projcache' ? { table: () => table } : null) }
          if (name === 'workspaceRegistry') return registry
          return undefined
        },
      }
      const report = await sweepOrphans(ctx, { dryRun: false })
      assert.equal(report.incomplete, false)
      assert.equal(rows.has(unmaterialized), true, '活的未落盘会话投影行不得被删除')
      assert.equal(wsMembers.has(unmaterialized), true, '活的未落盘会话工作区归属不得被删除')
      assert.equal(rows.has(ghost), false)
      assert.equal(wsMembers.has(ghost), false)
    })
  })
})
