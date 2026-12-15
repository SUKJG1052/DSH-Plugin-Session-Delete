/**
 * Live-session safety: bounded stop/wait, flush, detach and release verification.
 */
import { DeleteError, errorCode, sessionIdVariants } from './core.js'

const SETTLE_TIMEOUT = Symbol('settle-timeout')

/**
 * Await one operation for at most `ms`, reporting a timeout instead of letting it
 * look like success. `start` is a thunk so a synchronous throw is captured too.
 *
 * @returns `{ ok: true, value }` on settlement, otherwise
 *   `{ ok: false, timedOut }` — never a silent success.
 */
async function settleWithin(start, ms) {
  let timer = null
  try {
    const pending = Promise.resolve(typeof start === 'function' ? start() : start)
    const value = await Promise.race([
      pending,
      new Promise((resolve) => {
        // Never unref: the wait itself must keep the loop alive long enough to
        // time out, otherwise an awaited call would never settle.
        timer = setTimeout(() => resolve(SETTLE_TIMEOUT), ms)
      }),
    ])
    if (value === SETTLE_TIMEOUT) return { ok: false, timedOut: true, error: null, value: undefined }
    return { ok: true, timedOut: false, error: null, value }
  } catch (error) {
    return { ok: false, timedOut: false, error, value: undefined }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** Time-boxed quiescence: a stuck driver must never block the deletion forever. */
const DEFAULT_STOP_TIMEOUT_MS = 15000
/** Time-boxed scope disposal, for the same reason. */
const DEFAULT_DISPOSE_TIMEOUT_MS = 5000

/** Kill any active background jobs owned by `sessionId` via `ctx.jobs`. */
function stopSessionJobs(ctx, sessionId) {
  const report = { killed: 0, failed: [] }
  const jobs = ctx.get('jobs')
  if (!jobs || typeof jobs.list !== 'function' || typeof jobs.kill !== 'function') return report
  for (const variant of sessionIdVariants(sessionId)) {
    let listed = []
    try {
      listed = jobs.list(variant) || []
    } catch (error) {
      report.failed.push({ id: variant, error: errorCode(error) })
      continue
    }
    for (const job of listed) {
      if (!job || job.owner !== variant) continue
      if (job.status !== 'running' && job.status !== 'stopping') continue
      try {
        if (jobs.kill(job.id, variant, 'session deleted') === 'requested') report.killed += 1
      } catch (error) {
        report.failed.push({ id: job.id, error: errorCode(error) })
      }
    }
  }
  return report
}

/**
 * The runtime-scope disposer an agent exposes, when its owner provides one.
 *
 * DSH 0.3's `Agent` surface exposes no scope: the supported teardown is the
 * creator-owned `AgentHandle.dispose()`, which a third party never holds. "No
 * disposer" is therefore a normal answer, not a failure — the release check that
 * follows (the session left the store) is what proves the writer is gone. The
 * agent's Cordis fiber is deliberately NOT used as a fallback: disposing it is
 * not an agent teardown, so it would let the report claim a stop nobody verified.
 */
function pickScopeDisposer(agent) {
  try {
    const scope = agent.scope
    if (scope && typeof scope.dispose === 'function') return { kind: 'scope', run: () => scope.dispose() }
  } catch {
    /* property getter rejected */
  }
  return null
}

/**
 * Stop the session's live work and report exactly which confirmations were
 * obtained. `blocked` is set when a destructive continuation must not happen.
 */
async function stopLiveWork(ctx, sessionId, limits) {
  const jobs = stopSessionJobs(ctx, sessionId)
  const agent = {
    matched: false,
    sessionId: null,
    cancelRequested: false,
    cancelError: null,
    idle: 'absent',
    idleError: null,
    scope: 'absent',
    scopeKind: null,
    scopeError: null,
  }
  const warnings = []
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return { blocked: null, agent, jobs, warnings }

  let live = null
  let matchedId = null
  for (const variant of sessionIdVariants(sessionId)) {
    try { live = agents.get(variant) } catch { live = null }
    if (live) {
      matchedId = variant
      break
    }
  }
  if (!live) return { blocked: null, agent, jobs, warnings }

  agent.matched = true
  agent.sessionId = matchedId

  if (typeof live.cancel === 'function') {
    try {
      live.cancel({ kind: 'user' })
      agent.cancelRequested = true
    } catch (error) {
      agent.cancelError = errorCode(error)
    }
  }

  if (typeof live.whenIdle === 'function') {
    const settled = await settleWithin(() => live.whenIdle(), limits.stopTimeoutMs)
    if (settled.ok) {
      agent.idle = 'confirmed'
    } else if (settled.timedOut) {
      agent.idle = 'timeout'
      agent.idleError = `still active after ${limits.stopTimeoutMs}ms`
    } else {
      agent.idle = 'error'
      agent.idleError = errorCode(settled.error)
    }
  } else {
    agent.idle = 'unavailable'
    warnings.push('whenIdle-unavailable')
  }
  if (agent.idle === 'timeout' || agent.idle === 'error') {
    return { blocked: agent.idle === 'timeout' ? 'agent-idle-timeout' : 'agent-idle-error', agent, jobs, warnings }
  }

  const disposer = pickScopeDisposer(live)
  if (!disposer) {
    agent.scope = 'not-exposed'
  } else {
    agent.scopeKind = disposer.kind
    const settled = await settleWithin(disposer.run, limits.disposeTimeoutMs)
    if (settled.ok) {
      agent.scope = 'confirmed'
    } else if (settled.timedOut) {
      agent.scope = 'timeout'
      agent.scopeError = `not disposed after ${limits.disposeTimeoutMs}ms`
    } else {
      agent.scope = 'error'
      agent.scopeError = errorCode(settled.error)
    }
  }
  if (agent.scope === 'timeout' || agent.scope === 'error') {
    return { blocked: agent.scope === 'timeout' ? 'agent-scope-timeout' : 'agent-scope-error', agent, jobs, warnings }
  }
  return { blocked: null, agent, jobs, warnings }
}

/** Drain pending writes while the session is still alive. */
async function flushSessionIfLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') return false
  let flushed = false
  for (const variant of sessionIdVariants(sessionId)) {
    let session
    try { session = sessions.get(variant) } catch { session = undefined }
    if (!session) continue
    if (typeof sessions.flush === 'function') {
      try {
        await sessions.flush(session)
        flushed = true
      } catch {
        /* the log removal below still applies */
      }
    }
  }
  return flushed
}

/**
 * Remove the session from the in-memory store so host lists stop returning it and
 * `session/disposed` fires (closing any open persistence write handle & lease).
 *
 * The store entry carries the only detach capability: `entry.detach()` is the
 * `enter()` closure that removes the entry AND emits the paired disposal. A raw
 * `store.delete()` is never used as a fallback — it would drop the entry without
 * the event, leaving the write handle open so a later flush recreates the log.
 * When a live session cannot be detached at all, the delete aborts here: the
 * target log, projection row and workspace accounting are not touched. The
 * cascade has already run by this point, so the message states those removals
 * instead of claiming that nothing at all was deleted.
 */
function detachLiveSession(ctx, sessionId, cascade = null) {
  const sessions = ctx.get('sessions')
  if (!sessions) return false
  const store = sessions.store
  if (!store || typeof store.get !== 'function') return false
  const detachEntered = typeof sessions.detachEntered === 'function' ? (entry) => sessions.detachEntered(entry) : null
  let detached = false
  for (const variant of sessionIdVariants(sessionId)) {
    let entry
    try { entry = store.get(variant) } catch { entry = undefined }
    if (entry === undefined) continue
    let failure = null
    if (typeof entry.detach === 'function') {
      try {
        entry.detach()
        detached = true
        continue
      } catch (error) {
        failure = errorCode(error)
      }
    }
    if (detachEntered) {
      try {
        detachEntered(entry)
        detached = true
        continue
      } catch (error) {
        failure = errorCode(error)
      }
    }
    const childrenRemoved = cascade ? Number(cascade.childSessions) || 0 : 0
    const tasksRemoved = cascade && cascade.schedules ? Number(cascade.schedules.deleted) || 0 : 0
    const consequence = childrenRemoved + tasksRemoved > 0
      ? `the target log and later cleanup were not touched (${childrenRemoved} child session(s) and ${tasksRemoved} scheduled task(s) had already been removed by the cascade)`
      : 'nothing was deleted'
    throw new DeleteError(
      failure === null
        ? `session ${sessionId} is live but this DSH store exposes no detach capability; ${consequence}`
        : `session ${sessionId} could not be detached from the live store (${failure}); ${consequence}`,
      409,
      'detach-unsupported',
      {
        stage: 'release',
        session: { present: true, detached: false, lease: 'unconfirmed' },
        error: failure,
        ...(cascade ? { cascade } : {}),
      },
    )
  }
  return detached
}

/**
 * Re-read the session registry to prove the live session (and with it the writer
 * handle / `SessionWriteLease`) is really released.
 */
async function verifySessionRelease(ctx, sessionId, detached) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') {
    return { present: false, detached, lease: 'not-applicable' }
  }
  let present = false
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      if (sessions.get(variant) !== undefined) present = true
    } catch (error) {
      return { present: null, detached, lease: 'unknown', error: errorCode(error) }
    }
  }
  return { present, detached, lease: present ? 'unconfirmed' : 'released' }
}

function resolveLimits(options) {
  const asMs = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Number(value) : fallback)
  return {
    stopTimeoutMs: asMs(options.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS),
    disposeTimeoutMs: asMs(options.disposeTimeoutMs, DEFAULT_DISPOSE_TIMEOUT_MS),
  }
}

export { resolveLimits }
export { stopLiveWork }
export { flushSessionIfLive }
export { detachLiveSession }
export { verifySessionRelease }
