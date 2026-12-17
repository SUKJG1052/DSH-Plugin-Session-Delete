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
  if (!agents) return { blocked: null, agent, jobs, warnings }
  if (typeof agents.get !== 'function') {
    warnings.push('agent-registry-unavailable')
    return { blocked: 'agent-registry-unavailable', agent, jobs, warnings }
  }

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
  if (agent.idle === 'timeout' || agent.idle === 'error' || agent.idle === 'unavailable') {
    const blocked = agent.idle === 'timeout'
      ? 'agent-idle-timeout'
      : agent.idle === 'error' ? 'agent-idle-error' : 'agent-idle-unavailable'
    return { blocked, agent, jobs, warnings }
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
 * `session/disposed` fires (starting the persistence writer's asynchronous close).
 *
 * DSH 0.3.x (checked against 0.3.0-rc.2 through 0.3.0-rc.4) exposes no public
 * "release one live session" API to a third party: `sessions.store` and the
 * entry's `detach` capability live on the concrete SessionStore, while the
 * `enter()` closure is a local variable of the agent factory. This module
 * therefore uses the private entry capability. `engines.dsh` allows the 0.3
 * minor line (`^0.3.0-rc.2`) so compatible maintenance releases are not refused
 * at load time; the capability and shape checks here remain the fail-closed
 * boundary for any release whose private layout differs. It is NOT the deferred
 * `enter()` closure: calling it while an append is in progress would bypass
 * the store's deferral, which is why `stopLiveWork` must confirm idle first. A
 * raw `store.delete()` is never used as a fallback — it would drop the entry
 * without the `session/disposed` event, leaving the writer open so a later
 * flush could recreate the log. When a live session cannot be detached, the
 * delete aborts here: the target log, projection row and workspace accounting
 * are not touched. The cascade has already run by this point, so the message
 * states those removals instead of claiming that nothing at all was deleted.
 */
function detachLiveSession(ctx, sessionId, cascade = null) {
  const sessions = ctx.get('sessions')
  if (!sessions) return false
  const failDetach = (message, failure) => {
    const childrenRemoved = cascade ? Number(cascade.childSessions) || 0 : 0
    const tasksRemoved = cascade && cascade.schedules ? Number(cascade.schedules.deleted) || 0 : 0
    const consequence = childrenRemoved + tasksRemoved > 0
      ? `the target log and later cleanup were not touched (${childrenRemoved} child session(s) and ${tasksRemoved} scheduled task(s) had already been removed by the cascade)`
      : 'nothing was deleted'
    throw new DeleteError(
      `${message}; ${consequence}`,
      409,
      'detach-unsupported',
      {
        stage: 'release',
        session: { present: true, detached: false, lease: 'unconfirmed', leaseEvidence: 'not-attempted' },
        error: failure,
        ...(cascade ? { cascade } : {}),
      },
    )
  }
  const store = sessions.store
  if (!store || typeof store.get !== 'function') {
    let liveEntry = false
    if (typeof sessions.get === 'function') {
      for (const variant of sessionIdVariants(sessionId)) {
        try {
          if (sessions.get(variant) !== undefined) liveEntry = true
        } catch {
          liveEntry = true
        }
      }
    }
    if (!liveEntry) return false
    failDetach(
      `session ${sessionId} is live but this DSH session store does not expose the expected 0.3 entry table`,
      'session-store-shape-unsupported',
    )
  }
  const detachEntered = typeof sessions.detachEntered === 'function' ? (entry) => sessions.detachEntered(entry) : null
  let detached = false
  for (const variant of sessionIdVariants(sessionId)) {
    let entry
    try { entry = store.get(variant) } catch (error) {
      failDetach(`session ${sessionId} could not be read from the live store`, errorCode(error))
    }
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
    failDetach(
      failure === null
        ? `session ${sessionId} is live but this DSH store exposes no detach capability`
        : `session ${sessionId} could not be detached from the live store (${failure})`,
      failure,
    )
  }
  return detached
}

/** Time-boxed observable write-lease probe after a live session is detached. */
const DEFAULT_RELEASE_TIMEOUT_MS = 15000
const LEASE_PROBE_RETRY_MS = 20

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function errorNameOf(error) {
  return error && typeof error.name === 'string' ? error.name : ''
}

/**
 * Prove the persistence write ownership is free through DSH's PUBLIC
 * SessionPersistence contract, without reading the JSONL backend's private
 * tracker. After `session/disposed`, the backend starts `writer.close()`
 * asynchronously; until it finishes, opening the same id for `write` rejects
 * with `SessionAlreadyOwnedError`. So:
 *
 *   - retry `open(id, 'write')` until it succeeds (or the deadline): success
 *     means the previous writer/tracker claim and its kernel lease are gone;
 *   - close the probe handle immediately. Its successful close proves the
 *     lease we just acquired is released again;
 *   - `SessionPersistenceNotFoundError` means there is no stored artifact and
 *     no active writer claim left (an unmaterialized session): there is no
 *     lease to wait for, reported as `not-applicable`, not as "released";
 *   - any other error is unknown/unconfirmed and blocks deletion. We never
 *     convert "could not ask" into "released".
 */
async function probePersistenceWriteLease(persistence, sessionId, timeoutMs) {
  if (typeof persistence.open !== 'function') {
    return { lease: 'unknown', leaseEvidence: 'persistence-open-unavailable', attempts: 0, error: 'open-unavailable' }
  }
  const deadline = Date.now() + timeoutMs
  let attempts = 0
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return { lease: 'unconfirmed', leaseEvidence: 'write-open-probe', attempts, error: 'session-already-owned' }
    }
    attempts += 1
    const opening = Promise.resolve().then(() => persistence.open(sessionId, 'write'))
    const opened = await settleWithin(opening, remaining)
    if (!opened.ok) {
      if (opened.timedOut) {
        // The rejected race does not cancel open(): if it resolves later, close
        // that handle so a timed-out probe can never leave a lease behind.
        void opening.then((lateHandle) => {
          try {
            const closing = typeof lateHandle?.close === 'function' ? lateHandle.close() : undefined
            if (closing && typeof closing.catch === 'function') closing.catch(() => {})
          } catch {
            /* handle could not be closed; the backend will report any leak */
          }
        }, () => {})
        return { lease: 'unconfirmed', leaseEvidence: 'write-open-probe', attempts, error: 'write-open-timeout' }
      }
      const name = errorNameOf(opened.error)
      if (name === 'SessionAlreadyOwnedError') {
        const left = deadline - Date.now()
        if (left <= 0) {
          return { lease: 'unconfirmed', leaseEvidence: 'write-open-probe', attempts, error: 'session-already-owned' }
        }
        await delay(Math.min(LEASE_PROBE_RETRY_MS, left))
        continue
      }
      if (name === 'SessionPersistenceNotFoundError') {
        return { lease: 'not-applicable', leaseEvidence: 'no-stored-artifact', attempts, error: null }
      }
      return { lease: 'unknown', leaseEvidence: 'write-open-probe', attempts, error: errorCode(opened.error) }
    }
    const handle = opened.value
    if (!handle || typeof handle.close !== 'function') {
      return { lease: 'unknown', leaseEvidence: 'write-open-probe', attempts, error: 'probe-handle-unclosable' }
    }
    const closed = await settleWithin(() => handle.close(), timeoutMs)
    if (closed.timedOut) {
      return { lease: 'unconfirmed', leaseEvidence: 'write-open-probe', attempts, error: 'probe-close-timeout' }
    }
    if (!closed.ok) {
      return { lease: 'unconfirmed', leaseEvidence: 'write-open-probe', attempts, error: errorCode(closed.error) }
    }
    return { lease: 'released', leaseEvidence: 'write-open-probe', attempts, error: null }
  }
}

/**
 * Verify the live-session release in two independent layers:
 *
 *   1. the public session registry no longer returns the target (store removal);
 *   2. for a session that was live, the public persistence service can open a
 *      write handle for it and close that handle again (lease evidence).
 *
 * Step 1 alone only proves the store lookup is empty — it does NOT prove the
 * asynchronously closing writer released its kernel lease. Step 2 is what the
 * old implementation lacked. When no persistence service exists there is no
 * writer/lease to observe, so the result is `not-applicable`, never a false
 * `released`.
 */
async function verifySessionRelease(ctx, sessionId, detached, options = {}) {
  const timeoutMs = Number.isFinite(options.releaseTimeoutMs) && options.releaseTimeoutMs >= 0
    ? Number(options.releaseTimeoutMs)
    : DEFAULT_RELEASE_TIMEOUT_MS
  const live = options.live === true || detached
  const readPresent = () => {
    let sessions
    try {
      sessions = ctx.get('sessions')
    } catch (error) {
      return { present: null, error: errorCode(error) }
    }
    if (!sessions || typeof sessions.get !== 'function') return { present: false, error: null }
    for (const variant of sessionIdVariants(sessionId)) {
      try {
        if (sessions.get(variant) !== undefined) return { present: true, error: null }
      } catch (error) {
        return { present: null, error: errorCode(error) }
      }
    }
    return { present: false, error: null }
  }

  let registry = readPresent()
  if (registry.error) {
    return { present: null, detached, lease: 'unknown', leaseEvidence: 'store-unreadable', attempts: 0, error: registry.error }
  }
  if (registry.present) {
    return { present: true, detached, lease: 'unconfirmed', leaseEvidence: 'session-still-in-store', attempts: 0, error: null }
  }
  if (!live) {
    return { present: false, detached, lease: 'not-applicable', leaseEvidence: 'session-not-live', attempts: 0, error: null }
  }

  let persistence
  try {
    persistence = ctx.get('sessionPersistence')
  } catch (error) {
    return { present: false, detached, lease: 'unknown', leaseEvidence: 'persistence-unreadable', attempts: 0, error: errorCode(error) }
  }
  if (!persistence) {
    return { present: false, detached, lease: 'not-applicable', leaseEvidence: 'no-persistence-service', attempts: 0, error: null }
  }

  const probe = await probePersistenceWriteLease(persistence, sessionId, timeoutMs)
  // A concurrent resume could publish the id while the probe handle was being
  // closed. Re-read the public registry and refuse if the session came back.
  registry = readPresent()
  if (registry.error) {
    return { present: null, detached, lease: 'unknown', leaseEvidence: 'store-unreadable', attempts: probe.attempts, error: registry.error }
  }
  if (registry.present) {
    return { present: true, detached, lease: 'unconfirmed', leaseEvidence: 'session-reappeared', attempts: probe.attempts, error: null }
  }
  return { present: false, detached, ...probe }
}

function resolveLimits(options) {
  const asMs = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Number(value) : fallback)
  return {
    stopTimeoutMs: asMs(options.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS),
    disposeTimeoutMs: asMs(options.disposeTimeoutMs, DEFAULT_DISPOSE_TIMEOUT_MS),
    releaseTimeoutMs: asMs(options.releaseTimeoutMs, DEFAULT_RELEASE_TIMEOUT_MS),
  }
}

export { resolveLimits }
export { stopLiveWork }
export { flushSessionIfLive }
export { detachLiveSession }
export { verifySessionRelease }
