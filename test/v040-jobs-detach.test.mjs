/**
 * DSH 0.4.0-alpha.1 `job-registry-detach` compatibility.
 *
 * The upgrade note for 0.4.0-alpha.1 says an attached foreground job "does not
 * appear in `job.list` / `job_list` until `detach()` promotes it into the
 * background roster". That sentence is about the `job_list` TOOL surface. The
 * plugin talks to the `jobs.list()` SERVICE, whose only filter is the owner
 * (`@deepseek-ai/dsh-jobs-local` `src/index.ts:324-328`); the `attached` filter
 * lives one layer up in `@deepseek-ai/dsh-tool-jobs` `src/index.ts:548`.
 *
 * These tests pin the two consequences down:
 *
 *   1. `stopSessionJobs` must never call `detach()` — it promotes a running
 *      foreground job into the visible roster and stops nothing
 *      (`dsh-jobs-local/src/index.ts:354-359`), while `kill()` never required a
 *      detached job.
 *   2. "Could not enumerate the registry" must not be reported as "nothing to
 *      stop". The report distinguishes `confirmed` / `not-applicable` /
 *      `unavailable`, and only the last one turns a delete into `partial`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { describe, test } from 'node:test'

import { encodeSegment } from '../src/host/core.js'
import { deleteSessionCore } from '../src/host/delete-session.js'
import { stopLiveWork } from '../src/host/live-session.js'

const PROJECT = '--C-Users-v040-jobs-project--'
const LIMITS = { stopTimeoutMs: 200, disposeTimeoutMs: 200, releaseTimeoutMs: 200 }

async function withTemporaryHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-delete-v040-jobs-'))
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
  return Buffer.concat(
    [text.slice(0, half), text.slice(half)]
      .filter(Boolean)
      .map((part) => zlib.zstdCompressSync(Buffer.from(part, 'utf8'))),
  )
}

function writeSession(home, id, lines = [{ type: 'message' }]) {
  const dir = join(home, 'sessions', PROJECT, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeLog(lines))
  return dir
}

/**
 * A registry double that behaves like the real one for the two properties
 * under test: `list(caller)` filters by OWNER only (never by `attached`), and
 * `detach()` exists so a regression that calls it is observable.
 */
function createJobsRegistry(jobs, options = {}) {
  const state = { kills: [], detachCalls: [], listCalls: [] }
  const registry = {
    list(caller) {
      state.listCalls.push(caller)
      if (options.listThrows) throw new Error('job registry offline')
      if (options.listShapeless) return { not: 'an array' }
      // Owner-only filter, exactly like dsh-jobs-local's list().
      return jobs.filter((job) => job.owner === undefined || job.owner === caller)
    },
    kill(id, caller, reason) {
      state.kills.push({ id, caller, reason })
      if (options.killThrows) throw new Error('kill refused')
      if (options.killOutcome !== undefined) return options.killOutcome
      return 'requested'
    },
    // Present in 0.4.0-alpha.1. Calling it here would be the bug this test set
    // exists to prevent, so every call is recorded.
    detach(id, caller) {
      state.detachCalls.push({ id, caller })
    },
  }
  return { registry, state }
}

function contextWith(jobs, extra = {}) {
  return {
    get(name) {
      if (Object.hasOwn(extra, name)) return extra[name]
      if (name === 'jobs') return jobs
      return undefined
    },
  }
}

describe('0.4.0-alpha.1：附着态作业与作业枚举三态', { concurrency: false }, () => {
  test('附着态作业（attached: true）也能被停止，且绝不调用 detach', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'attached-job-target'
      writeSession(home, target)
      // 0.4.0 JobView shape: attached foreground job, still running.
      const { registry, state } = createJobsRegistry([
        { id: 'bash-attached', owner: target, status: 'running', attached: true },
      ])
      const ctx = contextWith(registry)

      const live = await stopLiveWork(ctx, target, LIMITS)

      assert.equal(live.blocked, null)
      assert.equal(live.jobs.killed, 1, '附着态作业必须被停下')
      assert.equal(live.jobs.attached, 1, 'list 本身已经能看到附着态作业')
      assert.equal(live.jobs.enumeration, 'confirmed')
      assert.deepEqual(live.jobs.failed, [])
      assert.deepEqual(state.detachCalls, [], 'detach 会把前台作业暴露到 job_list，且不停止任何作业')
      assert.deepEqual(state.kills.map((entry) => entry.id), ['bash-attached'])

      const result = await deleteSessionCore(ctx, target, LIMITS)
      assert.equal(result.ok, true)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.jobs.killed, 1)
      assert.deepEqual(state.detachCalls, [])
    })
  })

  test('kill 抛错：附着态作业未被证实停止，删除报告 partial 而不是 killed: 0 的假成功', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'attached-kill-refused'
      writeSession(home, target)
      const { registry } = createJobsRegistry(
        [{ id: 'bash-attached', owner: target, status: 'running', attached: true }],
        { killThrows: true },
      )
      const ctx = contextWith(registry)

      const live = await stopLiveWork(ctx, target, LIMITS)

      // 枚举成功了，但“停止”没有被证实：必须留下失败证据。
      assert.equal(live.jobs.enumeration, 'confirmed')
      assert.equal(live.jobs.killed, 0)
      assert.equal(live.jobs.failed.length, 1)
      assert.equal(live.jobs.failed[0].id, 'bash-attached')
      assert.match(live.jobs.failed[0].error, /kill refused|kill refused/)

      const result = await deleteSessionCore(ctx, target, LIMITS)
      assert.equal(result.ok, true, '日志主删除仍可完成')
      assert.equal(result.complete, false, '有作业可能仍在运行，不能声称完整成功')
      assert.equal(result.partial, true)
      assert.ok(
        result.failures.some((entry) => entry.stage === 'job' && entry.id === 'bash-attached'),
        JSON.stringify(result.failures),
      )
    })
  })

  test('kill 返回未确认值（非 requested/already-finished）：记为未证实，不冒充成功', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'attached-kill-unconfirmed'
      writeSession(home, target)
      const { registry } = createJobsRegistry(
        [{ id: 'bash-attached', owner: target, status: 'running', attached: true }],
        // Anything outside the documented union means "the registry did not
        // confirm the stop"; the double must return that value verbatim, so it
        // cannot be `undefined` (which createJobsRegistry treats as "default").
        { killOutcome: 'deferred' },
      )

      const live = await stopLiveWork(contextWith(registry), target, LIMITS)

      assert.equal(live.jobs.killed, 0)
      assert.equal(live.jobs.enumeration, 'confirmed')
      assert.deepEqual(
        live.jobs.failed.map((entry) => [entry.id, entry.error]),
        [['bash-attached', 'job-kill-unconfirmed']],
      )
    })
  })

  test('list 抛错：无法枚举 → enumeration=unavailable，写入 failed 与 warning，删除不再声称成功', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'job-list-throws'
      writeSession(home, target)
      const { registry } = createJobsRegistry([], { listThrows: true })
      const ctx = contextWith(registry)

      const live = await stopLiveWork(ctx, target, LIMITS)

      assert.equal(live.jobs.enumeration, 'unavailable')
      assert.equal(live.jobs.killed, 0)
      assert.ok(live.jobs.failed.length >= 1, '无法枚举必须留下证据')
      assert.ok(live.warnings.includes('job-enumeration-unavailable'), JSON.stringify(live.warnings))

      const result = await deleteSessionCore(ctx, target, LIMITS)
      assert.equal(result.complete, false, '无法枚举时不得静默返回“无作业”')
      assert.equal(result.partial, true)
      assert.ok(result.warnings.includes('job-enumeration-unavailable'), JSON.stringify(result.warnings))
      assert.ok(result.failures.some((entry) => entry.stage === 'job'), JSON.stringify(result.failures))
    })
  })

  test('list 返回非数组：形状不符同样算无法枚举，不当作空列表', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'job-list-shapeless'
      writeSession(home, target)
      const { registry } = createJobsRegistry([], { listShapeless: true })

      const live = await stopLiveWork(contextWith(registry), target, LIMITS)

      assert.equal(live.jobs.enumeration, 'unavailable')
      assert.deepEqual(
        live.jobs.failed.map((entry) => entry.error),
        ['job-list-shape-invalid', 'job-list-shape-invalid'],
        '两个 id 拼写各自报告，不合并成一次成功',
      )
    })
  })

  test('已证实无作业（list 成功且为空）：enumeration=confirmed，不算失败、也不算 warning', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'no-jobs-target'
      writeSession(home, target)
      const { registry, state } = createJobsRegistry([])

      const live = await stopLiveWork(contextWith(registry), target, LIMITS)

      assert.equal(live.jobs.enumeration, 'confirmed')
      assert.equal(live.jobs.killed, 0)
      assert.deepEqual(live.jobs.failed, [])
      assert.deepEqual(live.warnings, [], '找不到作业是正常答案，不该制造 warning')
      assert.equal(state.listCalls.length, 2, '两种 id 拼写都会被查询')

      const result = await deleteSessionCore(contextWith(registry), target, LIMITS)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
    })
  })

  test('jobs 服务不存在：enumeration=not-applicable，行为与 0.3.x 完全一致', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'no-jobs-service'
      writeSession(home, target)
      const ctx = contextWith(undefined)

      const live = await stopLiveWork(ctx, target, LIMITS)

      assert.equal(live.jobs.enumeration, 'not-applicable')
      assert.equal(live.jobs.killed, 0)
      assert.deepEqual(live.jobs.failed, [], '没有注册表就没有作业，这是正常答案')
      assert.deepEqual(live.warnings, [])

      const result = await deleteSessionCore(ctx, target, LIMITS)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
    })
  })

  test('jobs 服务存在但缺少 list：报告 job-list-unavailable，不静默当作无作业', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'jobs-without-list'
      writeSession(home, target)
      const ctx = contextWith({ kill() { return 'requested' } })

      const live = await stopLiveWork(ctx, target, LIMITS)

      assert.equal(live.jobs.enumeration, 'unavailable')
      assert.deepEqual(
        live.jobs.failed.map((entry) => [entry.id, entry.error]),
        [['job-registry', 'job-list-unavailable']],
      )
    })
  })

  test('owner 不匹配的作业绝不被误杀，只计数', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'owner-mismatch-target'
      const other = 'someone-else-session'
      writeSession(home, target)
      // A registry whose list ignores `caller` (a shape the plugin must stay
      // safe against): foreign jobs are visible but must never be killed.
      const state = { kills: [], detachCalls: [] }
      const registry = {
        list: () => [
          { id: 'foreign-job', owner: other, status: 'running' },
          { id: 'unowned-job', status: 'running' },
          { id: 'own-job', owner: target, status: 'running' },
        ],
        kill(id) { state.kills.push(id); return 'requested' },
        detach(id) { state.detachCalls.push(id) },
      }

      const live = await stopLiveWork(contextWith(registry), target, LIMITS)

      assert.deepEqual(state.kills, ['own-job'], '只允许停止 owner 完全匹配的作业')
      assert.deepEqual(state.detachCalls, [])
      assert.equal(live.jobs.killed, 1)
      // The first spelling inspects all three ids: 1 foreign + 1 unowned are
      // only counted, 1 owned is killed. The second spelling sees the same
      // three ids and inspects none of them again, so each is counted once.
      assert.equal(live.jobs.notOwned, 2, '同一作业在两种拼写下只计一次')
      assert.deepEqual(live.jobs.failed, [])
    })
  })
})

describe('0.3.x 形状不回归', { concurrency: false }, () => {
  test('没有 attached 字段、没有 detach 的注册表：行为与修复前一致', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'legacy-shape-target'
      writeSession(home, target)
      // 0.3.x JobView: no `attached`, registry has no `detach` method at all.
      const state = { kills: [] }
      const registry = {
        list: (caller) => [
          { id: 'bash-legacy', owner: caller, status: 'running' },
          { id: 'bash-done', owner: caller, status: 'completed' },
        ],
        kill(id, caller, reason) { state.kills.push({ id, caller, reason }); return 'requested' },
      }
      const ctx = contextWith(registry)

      const live = await stopLiveWork(ctx, target, LIMITS)

      assert.equal(live.jobs.killed, 1, '只有 running 的作业会被停止')
      assert.equal(live.jobs.attached, 0, '0.3.x 没有 attached 字段')
      assert.equal(live.jobs.enumeration, 'confirmed')
      assert.deepEqual(live.jobs.failed, [])
      assert.deepEqual(live.warnings, [])
      // `bash-done` is terminal and never killed; the live job is killed once
      // even though both id spellings list it.
      assert.equal(state.kills.length, 1)
      assert.deepEqual(state.kills[0].id, 'bash-legacy')
      assert.equal(state.kills[0].reason, 'session deleted')

      const result = await deleteSessionCore(contextWith(registry), target, LIMITS)
      assert.equal(result.ok, true)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.jobs.killed, 1)
    })
  })

  test('stopping 状态仍被视为活动作业，completed/killed/failed 被跳过', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'legacy-status-filter'
      const state = { kills: [] }
      const registry = {
        list: (caller) => [
          { id: 'a', owner: caller, status: 'stopping' },
          { id: 'b', owner: caller, status: 'completed' },
          { id: 'c', owner: caller, status: 'killed' },
          { id: 'd', owner: caller, status: 'failed' },
        ],
        kill(id) { state.kills.push(id); return 'requested' },
      }

      const live = await stopLiveWork(contextWith(registry), target, LIMITS)

      assert.deepEqual(state.kills, ['a'])
      assert.equal(live.jobs.killed, 1)
      assert.equal(live.jobs.enumeration, 'confirmed')
    })
  })

  test('already-finished 结果记为 settled，不记入 killed 也不制造失败', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'legacy-already-finished'
      const registry = {
        list: (caller) => [{ id: 'race-job', owner: caller, status: 'running' }],
        kill: () => 'already-finished',
      }

      const live = await stopLiveWork(contextWith(registry), target, LIMITS)

      assert.equal(live.jobs.killed, 0)
      assert.equal(live.jobs.settled, 1)
      assert.deepEqual(live.jobs.failed, [])
    })
  })

  test('ctx.get 读取 jobs 抛错：按无法枚举处理，而不是当作没有作业', async () => {
    const ctx = {
      get(name) {
        if (name === 'jobs') throw new Error('service resolution failed')
        return undefined
      },
    }

    const live = await stopLiveWork(ctx, 'throwing-get', LIMITS)

    assert.equal(live.jobs.enumeration, 'unavailable')
    assert.deepEqual(
      live.jobs.failed.map((entry) => entry.id),
      ['job-registry'],
    )
    assert.ok(live.warnings.includes('job-enumeration-unavailable'))
  })
})

describe('stopSessionJobs 报告形状', { concurrency: false }, () => {
  test('报告始终包含三个新字段，缺失时也保持稳定形状', async () => {
    const live = await stopLiveWork(contextWith(undefined), 'shape-target', LIMITS)

    for (const key of ['killed', 'settled', 'failed', 'enumeration', 'attached', 'notOwned']) {
      assert.equal(Object.hasOwn(live.jobs, key), true, `jobs.${key} 必须存在`)
    }
    assert.equal(live.jobs.enumeration, 'not-applicable')
    assert.equal(Array.isArray(live.jobs.failed), true)
  })

  test('删除链路把无法枚举的作业作为 stage=job 的失败上报', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'failure-stage-target'
      const dir = writeSession(home, target)
      const { registry } = createJobsRegistry([], { listThrows: true })

      const result = await deleteSessionCore(contextWith(registry), target, LIMITS)

      const jobFailures = result.failures.filter((entry) => entry.stage === 'job')
      assert.ok(jobFailures.length >= 1, JSON.stringify(result.failures))
      for (const failure of jobFailures) {
        assert.equal(typeof failure.error, 'string')
        assert.notEqual(failure.error, '')
      }
      // The log is still removed and the report says so item by item.
      assert.equal(result.storage.logVerified, true)
      assert.equal(existsSync(dir), false)
      assert.equal(result.complete, false)
    })
  })
})
