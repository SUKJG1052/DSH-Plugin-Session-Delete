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

/** Job statuses that still own live work, i.e. the ones the delete must stop. */
const LIVE_JOB_STATUS = new Set(['running', 'stopping'])

/**
 * Enumerate and kill the active background jobs owned by `sessionId`.
 *
 * ## Why this module never calls `JobRegistry.detach()`
 *
 * DSH 0.4.0-alpha.1 added `JobView.attached?: true` and
 * `JobRegistry.detach(id, caller?)`. Its upgrade note says an attached
 * foreground job "does not appear in `job.list`/`job_list` until `detach()`
 * promotes it into the background roster". That sentence describes the
 * `job_list` TOOL surface — not the `jobs.list()` SERVICE this module calls,
 * and the difference is the whole safety question here:
 *
 *   - `@deepseek-ai/dsh-jobs-local` `list(caller?)` filters by OWNER only
 *     (`src/index.ts:324-328`: `.filter(job => job.owner === undefined ||
 *     job.owner.id === caller)`); `view()` still stamps `attached: true`
 *     (`src/index.ts:449`). So `jobs.list(variant)` already returns attached
 *     jobs.
 *   - The `attached` filter sits one layer up, in the tool
 *     (`@deepseek-ai/dsh-tool-jobs` `src/index.ts:548`:
 *     `ctx.jobs.list(exec.agent?.id).filter(job => !job.attached)`).
 *
 * Therefore `detach()` would be the wrong call here, for three independent
 * reasons: it does not stop work (`src/index.ts:354-359` only flips
 * `job.attached` to false and announces `detached`); `kill()` never required a
 * detached job; and detaching a still-running foreground job would *promote*
 * it into the visible background roster — a user-visible side effect bought
 * with zero safety value. This function stops work through `list` + `kill`
 * alone, on every runtime that has them.
 *
 * ## Why the report has three enumeration states instead of `killed: 0`
 *
 * The old implementation returned `{ killed: 0, failed: [] }` both when it had
 * proved there was nothing to kill AND when it could not read the registry at
 * all. A caller cannot tell those apart, so a session could be deleted while
 * its jobs were still running and the report would still look clean. The
 * plugin's rule is "never assume, only report what was proven", so:
 *
 *   - `'not-applicable'` — the composition has no `ctx.jobs` service. No
 *     registry exists, so no job can exist either; this is a normal answer,
 *     and it is what every 0.3.x call and every jobs-less test context gets.
 *   - `'confirmed'` — every listing call returned an array whose entries were
 *     all inspected, and every live job this session owns was acted on. The
 *     counters account for all of them.
 *   - `'unavailable'` — the registry is present but could not be trusted: a
 *     throwing `list`, a non-array result, a malformed view, or a live job the
 *     registry refuses to kill. Each reason is ALSO pushed into `failed`, which
 *     `delete-session.js` turns into `failures` → `complete: false`, so the
 *     report says "a job may still be running" instead of implying a clean
 *     stop.
 *
 * @returns `{ killed, settled, failed, enumeration, attached, notOwned }`.
 */
function stopSessionJobs(ctx, sessionId) {
  const report = { killed: 0, settled: 0, failed: [], enumeration: 'not-applicable', attached: 0, notOwned: 0 }
  let jobs
  try {
    jobs = ctx.get('jobs')
  } catch (error) {
    // "Could not ask" is not "nothing to stop": record it as unproven.
    report.enumeration = 'unavailable'
    report.failed.push({ id: 'job-registry', error: errorCode(error) })
    return report
  }
  if (!jobs) return report
  if (typeof jobs.list !== 'function') {
    report.enumeration = 'unavailable'
    report.failed.push({ id: 'job-registry', error: 'job-list-unavailable' })
    return report
  }
  const canKill = typeof jobs.kill === 'function'
  // Both id spellings are queried because the registry keys ownership by the
  // exact SessionId string. A registry that answers both (or ignores `caller`
  // entirely) would otherwise hand the same job back twice and the second
  // `kill()` would report `already-finished`, inflating `settled`. Inspecting
  // each distinct job id once keeps the counters a factual account.
  const variants = sessionIdVariants(sessionId)
  const variantSet = new Set(variants)
  const seenOwned = new Set()
  const seenNotOwned = new Set()
  let enumerated = true
  for (const variant of variants) {
    let listed
    try {
      listed = jobs.list(variant)
    } catch (error) {
      enumerated = false
      report.failed.push({ id: variant, error: errorCode(error) })
      continue
    }
    if (!Array.isArray(listed)) {
      enumerated = false
      report.failed.push({ id: variant, error: 'job-list-shape-invalid' })
      continue
    }
    for (const job of listed) {
      if (!job || typeof job !== 'object') {
        enumerated = false
        report.failed.push({ id: variant, error: 'job-view-shape-invalid' })
        continue
      }
      if (typeof job.id !== 'string' || job.id === '') {
        enumerated = false
        report.failed.push({ id: variant, error: 'job-view-shape-invalid' })
        continue
      }
      // `list(caller)` returns caller-OWNED and UNOWNED jobs. Anything whose
      // owner is not one of this session's spellings is not ours to stop —
      // killing it would reach into another session's work, so it is only counted.
      if (!variantSet.has(job.owner)) {
        if (!seenNotOwned.has(job.id)) {
          seenNotOwned.add(job.id)
          report.notOwned += 1
        }
        continue
      }
      if (seenOwned.has(job.id)) continue
      seenOwned.add(job.id)
      if (!LIVE_JOB_STATUS.has(job.status)) continue
      // Evidence that attached work was seen through `list` itself; recorded so
      // a future reader can prove `detach()` was never needed.
      if (job.attached === true) report.attached += 1
      if (!canKill) {
        enumerated = false
        report.failed.push({ id: job.id, error: 'job-kill-unavailable' })
        continue
      }
      let outcome
      try {
        outcome = jobs.kill(job.id, job.owner, 'session deleted')
      } catch (error) {
        report.failed.push({ id: job.id, error: errorCode(error) })
        continue
      }
      if (outcome === 'requested') report.killed += 1
      else if (outcome === 'already-finished') report.settled += 1
      // Anything else means the registry did not confirm the stop.
      else report.failed.push({ id: job.id, error: 'job-kill-unconfirmed' })
    }
  }
  report.enumeration = enumerated ? 'confirmed' : 'unavailable'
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
  if (jobs.enumeration === 'unavailable') warnings.push('job-enumeration-unavailable')
  let agents
  try {
    agents = ctx.get('agents')
  } catch {
    warnings.push('agent-registry-unavailable')
    return { blocked: 'agent-registry-unavailable', agent, jobs, warnings }
  }
  if (!agents) return { blocked: null, agent, jobs, warnings }
  if (typeof agents.get !== 'function') {
    warnings.push('agent-registry-unavailable')
    return { blocked: 'agent-registry-unavailable', agent, jobs, warnings }
  }

  let live = null
  let matchedId = null
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      live = agents.get(variant)
    } catch {
      warnings.push('agent-registry-unavailable')
      return { blocked: 'agent-registry-unavailable', agent, jobs, warnings }
    }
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
 * DSH (checked against 0.3.0-rc.2 through 0.4.0-rc.1) exposes no public
 * "release one live session" API to a third party: `sessions.store` and the
 * entry's `detach` capability live on the concrete SessionStore, while the
 * `enter()` closure is a local variable of the agent factory. This module
 * therefore uses the private entry capability. `engines.dsh` is
 * `^0.3.0-rc.2 || ^0.4.0-alpha.1` (the 0.3 and 0.4 minor lines) so compatible
 * releases are not refused at load time; the capability and shape checks here
 * remain the fail-closed boundary for any release whose private layout differs. It is NOT the deferred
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
  let sessions
  try {
    sessions = ctx.get('sessions')
  } catch (error) {
    failDetach(`session ${sessionId} could not be checked in the live store`, errorCode(error))
  }
  if (!sessions) return false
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
    if (entry === undefined || entry === null) continue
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
    const closeBudget = Math.max(1, deadline - Date.now())
    const closed = await settleWithin(() => handle.close(), closeBudget)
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
 * Inspect `ctx.sessionPersistence.capabilities()` without throwing.
 *
 * DSH 0.4.0-rc.1 added `capabilities(): { delete: boolean }` alongside
 * `reserveDeletion()`. Older backends (0.3.x / 0.4.0-alpha.1) omit the method,
 * which yields `supported: null` so callers fall back to the write-open probe.
 *
 * @returns `{ persistence, supported, error }` where `supported` is `true`,
 *   `false`, or `null` (absent service, older contract, or unreadable error).
 */
function readPersistenceCapabilities(ctx) {
  let persistence
  try {
    persistence = ctx.get('sessionPersistence')
  } catch (error) {
    return { persistence: null, supported: null, error: errorCode(error) }
  }
  if (!persistence) return { persistence: null, supported: null, error: null }
  if (typeof persistence.capabilities !== 'function') {
    return { persistence, supported: null, error: null }
  }
  let caps
  try {
    caps = persistence.capabilities()
  } catch (error) {
    return { persistence, supported: null, error: errorCode(error) }
  }
  if (caps && typeof caps === 'object' && typeof caps.delete === 'boolean') {
    return { persistence, supported: caps.delete, error: null }
  }
  return { persistence, supported: null, error: 'capabilities-shape-invalid' }
}

/** Release every held deletion reservation best-effort without throwing. */
async function releaseDeletionReservations(reservations) {
  for (const entry of Array.isArray(reservations) ? reservations : []) {
    const reservation = entry && entry.reservation ? entry.reservation : entry
    if (!reservation || typeof reservation.release !== 'function') continue
    try {
      await reservation.release()
    } catch {
      /* reservation may already be released or deleted */
    }
  }
}

/**
 * Acquire `SessionPersistence.reserveDeletion()` reservations across every
 * spelling of `sessionId` under a single shared deadline.
 *
 * Retries on `SessionAlreadyOwnedError` until the deadline expires; rolls back
 * any already-acquired reservation on failure, timeout, unsupported backend, or
 * invalid reservation shape; closes late-resolving timed-out reservations so a
 * lock is never leaked.
 *
 * @returns `{ lease, leaseEvidence, attempts, error, reservations }`.
 */
async function acquireDeletionReservations(persistence, sessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const reservations = []
  let attempts = 0
  for (const variant of sessionIdVariants(sessionId)) {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        await releaseDeletionReservations(reservations)
        return { lease: 'unconfirmed', leaseEvidence: 'deletion-reservation', attempts, error: 'session-already-owned', reservations: [] }
      }
      attempts += 1
      const reserving = Promise.resolve().then(() => persistence.reserveDeletion(variant))
      const reserved = await settleWithin(reserving, remaining)
      if (reserved.timedOut) {
        // The race does not cancel reserveDeletion(): release any handle that
        // resolves later so a timed-out attempt never leaks its write lock.
        void reserving.then((lateRes) => {
          try {
            const closing = lateRes && typeof lateRes.release === 'function' ? lateRes.release() : undefined
            if (closing && typeof closing.catch === 'function') closing.catch(() => {})
          } catch {
            /* late release failed */
          }
        }, () => {})
        await releaseDeletionReservations(reservations)
        return { lease: 'unconfirmed', leaseEvidence: 'deletion-reservation', attempts, error: 'reserve-deletion-timeout', reservations: [] }
      }
      if (!reserved.ok) {
        const name = errorNameOf(reserved.error)
        if (name === 'SessionAlreadyOwnedError') {
          const left = deadline - Date.now()
          if (left <= 0) {
            await releaseDeletionReservations(reservations)
            return { lease: 'unconfirmed', leaseEvidence: 'deletion-reservation', attempts, error: 'session-already-owned', reservations: [] }
          }
          await delay(Math.min(LEASE_PROBE_RETRY_MS, left))
          continue
        }
        if (name === 'SessionPersistenceNotFoundError') {
          break
        }
        if (reserved.error && reserved.error.code === 'SESSION_DELETE_UNSUPPORTED') {
          await releaseDeletionReservations(reservations)
          return { lease: 'unsupported', leaseEvidence: 'deletion-reservation', attempts, error: 'SESSION_DELETE_UNSUPPORTED', reservations: [] }
        }
        await releaseDeletionReservations(reservations)
        return { lease: 'unknown', leaseEvidence: 'deletion-reservation', attempts, error: errorCode(reserved.error), reservations: [] }
      }
      const reservation = reserved.value
      if (!reservation || typeof reservation !== 'object'
        || typeof reservation.delete !== 'function'
        || typeof reservation.release !== 'function') {
        await releaseDeletionReservations([reservation, ...reservations])
        return { lease: 'unknown', leaseEvidence: 'deletion-reservation', attempts, error: 'reservation-shape-invalid', reservations: [] }
      }
      reservations.push({ sessionId: variant, reservation })
      break
    }
  }
  return {
    lease: reservations.length > 0 ? 'released' : 'not-applicable',
    leaseEvidence: reservations.length > 0 ? 'deletion-reservation' : 'no-stored-artifact',
    attempts,
    error: null,
    reservations,
  }
}

/**
 * Verify the live-session release in two independent layers:
 *
 *   1. the public session registry no longer returns the target (store removal);
 *   2. when `acquireReservation: true` and the backend exposes `reserveDeletion`
 *      (DSH 0.4.0-rc.1+), take and hold the cross-process deletion reservation
 *      for both live and cold sessions; otherwise, for a session that was live,
 *      prove via `open(id, 'write')` and immediate close that the write lease
 *      is free.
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
  const wantReservation = options.acquireReservation === true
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

  let persistence
  if (wantReservation) {
    try {
      persistence = ctx.get('sessionPersistence')
    } catch (error) {
      return { present: false, detached, lease: 'unknown', leaseEvidence: 'persistence-unreadable', attempts: 0, error: errorCode(error), reservations: [] }
    }
    if (persistence && typeof persistence.reserveDeletion === 'function') {
      if (typeof persistence.capabilities === 'function') {
        let caps
        try {
          caps = persistence.capabilities()
        } catch (error) {
          return { present: false, detached, lease: 'unknown', leaseEvidence: 'persistence-capabilities', attempts: 0, error: errorCode(error), reservations: [] }
        }
        if (!caps || typeof caps !== 'object' || typeof caps.delete !== 'boolean') {
          return { present: false, detached, lease: 'unknown', leaseEvidence: 'persistence-capabilities', attempts: 0, error: 'capabilities-shape-invalid', reservations: [] }
        }
        if (caps.delete === false) {
          return { present: false, detached, lease: 'unsupported', leaseEvidence: 'persistence-capabilities', attempts: 0, error: 'SESSION_DELETE_UNSUPPORTED', reservations: [] }
        }
      }
      const probe = await acquireDeletionReservations(persistence, sessionId, timeoutMs)
      if (probe.lease === 'released' || probe.lease === 'not-applicable') {
        registry = readPresent()
        if (registry.error) {
          await releaseDeletionReservations(probe.reservations)
          return { present: null, detached, lease: 'unknown', leaseEvidence: 'store-unreadable', attempts: probe.attempts, error: registry.error, reservations: [] }
        }
        if (registry.present) {
          await releaseDeletionReservations(probe.reservations)
          return { present: true, detached, lease: 'unconfirmed', leaseEvidence: 'session-reappeared', attempts: probe.attempts, error: null, reservations: [] }
        }
      }
      return {
        present: false,
        detached,
        lease: probe.lease,
        leaseEvidence: probe.leaseEvidence,
        attempts: probe.attempts,
        error: probe.error,
        reservations: probe.reservations,
      }
    }
  }

  if (!live) {
    return { present: false, detached, lease: 'not-applicable', leaseEvidence: 'session-not-live', attempts: 0, error: null }
  }

  if (!wantReservation) {
    try {
      persistence = ctx.get('sessionPersistence')
    } catch (error) {
      return { present: false, detached, lease: 'unknown', leaseEvidence: 'persistence-unreadable', attempts: 0, error: errorCode(error) }
    }
  }
  if (!persistence) {
    return { present: false, detached, lease: 'not-applicable', leaseEvidence: 'no-persistence-service', attempts: 0, error: null }
  }

  const deadline = Date.now() + timeoutMs
  let probe = await probePersistenceWriteLease(persistence, sessionId, timeoutMs)
  if (probe.lease === 'not-applicable' && probe.leaseEvidence === 'no-stored-artifact') {
    const alternates = sessionIdVariants(sessionId).filter((variant) => variant !== sessionId)
    for (const variant of alternates) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        probe = { lease: 'unconfirmed', leaseEvidence: 'write-open-probe', attempts: probe.attempts, error: 'write-open-timeout' }
        break
      }
      const alt = await probePersistenceWriteLease(persistence, variant, remaining)
      if (alt.lease !== 'not-applicable' || alt.leaseEvidence !== 'no-stored-artifact') {
        probe = { ...alt, attempts: probe.attempts + alt.attempts }
        break
      }
      probe = { ...probe, attempts: probe.attempts + alt.attempts }
    }
  }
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
export { readPersistenceCapabilities }
export { acquireDeletionReservations }
export { releaseDeletionReservations }
export { verifySessionRelease }
