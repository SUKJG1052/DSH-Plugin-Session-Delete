/**
 * The single-session delete chain and its in-flight guard.
 * The stage order is the safety contract; low-level modules own the details.
 */
import { setImmediate as tickImmediate } from 'node:timers/promises'
import { DeleteError, canonicalSessionKey, errorCode, normalizeSessionId, sessionIdVariants, settleWithin } from './core.js'
import { findSessionDirsDetailed, removeEmptyProjectDirs, removeSessionDirs } from './logs.js'
import { gcSessionAttachments, sessionAttachmentHashes } from './attachments.js'
import { removeSpillDirs } from './spill.js'
import { cleanupWorkspaceAccounting, projectionRowExists, removeProjectionRows } from './storage.js'
import { cleanupSchedules, cleanupSubagents, emptyCascadeReport } from './cascade.js'
import {
  detachLiveSession,
  flushSessionIfLive,
  readPersistenceCapabilities,
  releaseDeletionReservations,
  resolveLimits,
  stopLiveWork,
  verifySessionRelease,
} from './live-session.js'

/**
 * The delete chain for one session.
 *
 * Two invariants drive the order below:
 *
 *   1. Nothing irreversible happens until the live work is provably stopped.
 *      A cancel request, a settled `whenIdle()`, a released runtime scope and a
 *      released session/writer lease are recorded separately; a timeout in any
 *      of them aborts BEFORE any directory, projection row or accounting entry
 *      is touched (a timeout is "unknown", never "done").
 *   2. The log is the authority. It is deleted and then VERIFIED gone before the
 *      workspace accounting is cleared, so a half-deleted session cannot fall
 *      out of its group into "Ungrouped".
 *
 * Steps:
 *   a. probe: prove the session exists and that the sessions root is readable —
 *      an unreadable root is "unknown", and an unknown scan deletes nothing;
 *   b. stop live work: kill owned background jobs (`ctx.jobs`), cancel the live
 *      agent (`ctx.agents`), await quiescence (time-boxed, never "assumed"),
 *      dispose its runtime scope when it exposes one;
 *   c. cascade: delete the subagent subtree and the scheduled tasks that target
 *      the session, collecting a structured per-item report;
 *   d. flush the session, then release its runtime/persistence/store owners:
 *      detach it from `ctx.sessions` (which fires `session/disposed` and starts
 *      the persistence writer's asynchronous close), confirm the registry no
 *      longer holds it, then prove through the public SessionPersistence API
 *      that `open(id, 'write')` can acquire and release the lease. A store
 *      lookup alone is not lease evidence;
 *   e. read the session's attachment references while its log still exists;
 *   f. remove the persisted log directory, drop the projection-cache row with
 *      queued unconditional deletes + post-delete verification (no pre-delete
 *      get skip) and remove the log again (a mid-flight dispose can recreate it);
 *   g. verify the log is really gone — otherwise fail here, BEFORE touching the
 *      workspace accounting;
 *   h. clear the workspace accounting (ownership, pin, archive);
 *   i. residue: spill dirs, attachments only this session referenced, empty dirs.
 *
 * Any failure inside steps c–g is reported item by item; the result carries
 * `complete: false` and the caller must not present it as full success.
 *
 * Failure policy (deliberate):
 *   - a stop failure (step b) or a release failure (step d) aborts BEFORE any
 *     deletion, because the session only becomes deletable once its writer is
 *     provably gone;
 *   - a cascade failure (step c) never blocks the parent: a child session's log
 *     and a scheduled task are independent of the parent's own log, so the
 *     parent is still deleted and the report says `complete: false`;
 *   - a log failure (steps f–g) aborts before the workspace accounting, so the
 *     session keeps its group and can be retried.
 */

/** Safety cap on one cascade run, so a pathological graph cannot fan out forever. */
const MAX_CASCADE_SESSIONS = 200
/** Rounds of "remove the log, wait a tick, check again" before giving up. */
const LOG_VERIFY_ROUNDS = 3

/**
 * One delete per session at a time: a second request must not race the first
 * into the same directory, and a timed-out wait must never have a background
 * continuation still deleting when the caller retries.
 */
const inFlight = new Map()

function isDeletionInFlight(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  return inFlight.has(canonicalSessionKey(sessionId))
}

function claimDeletion(sessionId) {
  const key = canonicalSessionKey(sessionId)
  if (inFlight.has(key)) {
    throw new DeleteError(`a deletion of session ${sessionId} is already running`, 409, 'delete-in-progress')
  }
  inFlight.set(key, true)
}

function releaseDeletion(sessionId) {
  inFlight.delete(canonicalSessionKey(sessionId))
}

/**
 * Facts about the target before anything is deleted. `exists: null` means it
 * could not be proven either way; `dirs.complete: false` means the sessions root
 * could not be fully read, which must abort the delete.
 */
async function probeSession(ctx, sessionId) {
  const dirs = findSessionDirsDetailed(sessionId)

  let live = false
  let liveState = 'absent'
  let sessions
  try {
    sessions = ctx.get('sessions')
  } catch {
    live = null
    liveState = 'error'
  }
  if (sessions) {
    if (typeof sessions.get !== 'function') {
      live = null
      liveState = 'unsupported'
    } else {
      liveState = 'ok'
      for (const variant of sessionIdVariants(sessionId)) {
        try {
          if (sessions.get(variant) !== undefined) {
            live = true
            break
          }
        } catch {
          live = null
          liveState = 'error'
          break
        }
      }
    }
  }

  const projection = await projectionRowExists(ctx, sessionId)

  let exists
  if (dirs.found.length > 0 || live === true || projection === true) exists = true
  else if (live === null || projection === null) exists = null
  else exists = false
  return { dirs, live, liveState, projection, exists }
}

function emptyCascade() {
  return {
    childSessions: 0,
    deletedChildIds: [],
    failedChildIds: [],
    subagents: emptyCascadeReport(),
    schedules: emptyCascadeReport(),
  }
}

function duplicateResult(sessionId) {
  return {
    ok: true,
    complete: true,
    partial: false,
    duplicate: true,
    sessionId,
    agent: {
      matched: false,
      sessionId: null,
      cancelRequested: false,
      cancelError: null,
      idle: 'absent',
      idleError: null,
      scope: 'absent',
      scopeKind: null,
      scopeError: null,
    },
    jobs: { killed: 0, settled: 0, failed: [], enumeration: 'not-applicable', attached: 0, notOwned: 0 },
    session: { present: false, detached: false, lease: 'not-applicable', leaseEvidence: 'not-run', attempts: 0, error: null },
    flushed: false,
    detached: false,
    cascade: emptyCascade(),
    storage: { logRemoved: false, logVerified: false, projRemoved: false, projStatus: 'not-applicable', workspaceRemoved: false },
    residue: { spillRemoved: 0, attachments: null, emptyDirsRemoved: 0 },
    failures: [],
    skipped: [],
    warnings: [],
  }
}

/**
 * Delete one session end to end.
 *
 * @param {object} ctx        plugin context
 * @param {string} rawId      session id, bare or `session-` prefixed
 * @param {object} [options]  `visited` (cascade guard), `cascade` (false for a
 *   child), `stopTimeoutMs` / `disposeTimeoutMs` (bounds for the stop phase)
 * @throws {DeleteError} 400 invalid id, 404 not found, 409 not stopped /
 *   already running / still held, 500 unreadable scan or log not removed.
 *   A thrown error never means "fully deleted": `details` says what happened.
 */
async function deleteSessionCore(ctx, rawId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const sessionId = normalizeSessionId(rawId)
  if (sessionId === null) {
    throw new DeleteError(`invalid session id: ${String(rawId).slice(0, 80)}`, 400, 'invalid-id')
  }
  const key = canonicalSessionKey(sessionId)
  const visited = opts.visited instanceof Set ? opts.visited : new Set()
  if (visited.has(sessionId) || visited.has(key) || visited.has(`session-${key}`)) {
    return duplicateResult(sessionId)
  }

  claimDeletion(sessionId)
  visited.add(key)
  try {
    return await runDeletion(ctx, sessionId, {
      visited,
      cascade: opts.cascade !== false,
      limits: resolveLimits(opts),
    })
  } finally {
    releaseDeletion(sessionId)
  }
}

async function runDeletion(ctx, sessionId, { visited, cascade: cascadeEnabled, limits }) {
  const failures = []
  const skipped = []
  const warnings = []

  // (a) Prove existence and that the scan below the sessions root can be trusted.
  const probe = await probeSession(ctx, sessionId)
  if (!probe.dirs.complete) {
    throw new DeleteError(
      `cannot verify session ${sessionId}: the session directory scan is incomplete`,
      500,
      'scan-incomplete',
      { stage: 'probe', failed: probe.dirs.failed },
    )
  }
  if (probe.live === null) {
    // A sessions service whose shape no longer matches DSH 0.3 must never be
    // read as "no live session": abort before
    // stopping anything or touching the cascade, log, projection row or
    // workspace accounting.
    throw new DeleteError(
      `cannot determine whether session ${sessionId} is live: the session registry is unreadable or unsupported`,
      500,
      'live-state-unknown',
      { stage: 'probe', liveState: probe.liveState },
    )
  }
  if (probe.exists === null) {
    throw new DeleteError(
      `cannot verify whether session ${sessionId} exists: the projection cache is unreadable`,
      500,
      'projection-state-unknown',
      { stage: 'probe', projection: probe.projection },
    )
  }
  if (probe.exists === false) throw new DeleteError(`session not found: ${sessionId}`, 404, 'not-found')

  // Check persistence deletion capability before stopping live work or running
  // the cascade: SQLite persistence in DSH 0.4.0-rc.1 reports `delete: false`.
  const persistenceCaps = readPersistenceCapabilities(ctx)
  if (persistenceCaps.error) {
    throw new DeleteError(
      `cannot verify session persistence capabilities for ${sessionId}: ${persistenceCaps.error}`,
      500,
      'persistence-capabilities-unknown',
      { stage: 'probe', error: persistenceCaps.error },
    )
  }
  if (persistenceCaps.supported === false) {
    throw new DeleteError(
      `session ${sessionId} cannot be deleted: the active session persistence backend does not support deletion`,
      409,
      'persistence-delete-unsupported',
      { stage: 'probe' },
    )
  }

  // (b) Stop live work. A timeout here means "not stopped", so stop before any
  // deletion: the user can retry, and nothing has been lost meanwhile.
  const live = await stopLiveWork(ctx, sessionId, limits)
  warnings.push(...live.warnings)
  if (live.blocked !== null) {
    throw new DeleteError(
      `session ${sessionId} was not stopped cleanly (${live.blocked}); nothing was deleted`,
      409,
      live.blocked,
      { stage: 'stop', agent: live.agent, jobs: live.jobs },
    )
  }

  // (c) Cascade: children and scheduled tasks belong to this session.
  const cascade = emptyCascade()
  if (cascadeEnabled) {
    const childResults = []
    const childBudget = Math.max(0, MAX_CASCADE_SESSIONS - visited.size)
    cascade.subagents = await cleanupSubagents(ctx, sessionId, async (childId) => {
      const child = await deleteSessionCore(ctx, childId, { visited, cascade: false, ...limits })
      childResults.push(child)
      if (child && child.sessionId && !child.duplicate) cascade.deletedChildIds.push(child.sessionId)
      return child
    }, { limit: childBudget })
    cascade.childSessions = cascade.subagents.deleted
    for (const failure of cascade.subagents.failed) {
      failures.push({ stage: 'subagent', id: failure.id, error: failure.error })
    }
    for (const entry of cascade.subagents.skipped) {
      skipped.push({ stage: 'subagent', id: entry.id, reason: entry.reason })
    }
    cascade.failedChildIds = cascade.subagents.failed.map((entry) => entry.id).filter((id) => typeof id === 'string')
    // A child that reports its own partial failure makes this parent partial too.
    for (const child of childResults) {
      if (!child || !Array.isArray(child.failures)) continue
      for (const failure of child.failures) {
        failures.push({ stage: `child ${failure.stage}`, id: child.sessionId, error: failure.error })
      }
    }
  }
  cascade.schedules = await cleanupSchedules(ctx, sessionId)
  for (const failure of cascade.schedules.failed) {
    failures.push({ stage: 'schedule', id: failure.id, error: failure.error })
  }
  for (const entry of cascade.schedules.skipped) {
    skipped.push({ stage: 'schedule', id: entry.id, reason: entry.reason })
  }
  if (cascadeEnabled && !cascade.subagents.available) warnings.push('subagent-service-unavailable')
  if (!cascade.schedules.available) warnings.push('schedule-service-unavailable')

  // (d) Flush, detach, and verify the live session (and its write handle) is gone.
  const flushed = await flushSessionIfLive(ctx, sessionId, limits.disposeTimeoutMs)
  const detached = detachLiveSession(ctx, sessionId, cascade)
  if (detached || live.agent.matched) await tickImmediate()
  const wasLive = probe.live === true || detached || live.agent.matched
  const releaseOutcome = await verifySessionRelease(ctx, sessionId, detached, {
    live: wasLive,
    releaseTimeoutMs: limits.releaseTimeoutMs,
    acquireReservation: true,
  })
  const reservations = Array.isArray(releaseOutcome.reservations) ? releaseOutcome.reservations : []
  const session = {
    present: releaseOutcome.present,
    detached: releaseOutcome.detached,
    lease: releaseOutcome.lease,
    leaseEvidence: releaseOutcome.leaseEvidence,
    attempts: releaseOutcome.attempts,
    error: releaseOutcome.error,
  }
  let attachmentHashes = null
  let removal = { attempted: 0, removed: 0, failed: [], complete: true }
  let projectionRemoval = { removed: false, status: 'absent', failures: [] }
  let projRemoved = false
  let persistenceDeleted = false
  const persistenceFailures = []
  let verification = { found: [], complete: true, failed: [] }

  try {
    // 'not-applicable' means there is no persistence service / no stored artifact
    // / the session was never live; 'released' means either a deletion reservation
    // (0.4.0-rc.1+) or a public write-open probe (0.3.x / 0.4.0-alpha.1) proved
    // write ownership is free. 'unsupported', 'unconfirmed' and 'unknown' must
    // abort before the log is touched, because a writer may still recreate it.
    if (session.lease === 'unsupported') {
      throw new DeleteError(
        `session ${sessionId} cannot be deleted: the active session persistence backend does not support deletion`,
        409,
        'persistence-delete-unsupported',
        { stage: 'release', session, agent: live.agent, cascade },
      )
    }
    if (session.lease !== 'released' && session.lease !== 'not-applicable') {
      throw new DeleteError(
        `session ${sessionId}: live-session release was not confirmed (lease ${session.lease}, evidence ${session.leaseEvidence}); its log was not deleted`,
        409,
        'session-release-unconfirmed',
        { stage: 'release', session, agent: live.agent, cascade },
      )
    }

    // (e) Attachment references, read while the log still exists (and while any
    // deletion reservation holds the write lock). `null` means "unknown", which
    // skips the GC instead of guessing.
    try {
      attachmentHashes = sessionAttachmentHashes(sessionId)
    } catch {
      attachmentHashes = null
    }

    // (f) Remove through SessionDeletionReservation when available so the JSONL
    // backend atomically renames the log, clears its caches, emits
    // `session-persistence/flush` (updating session search indexes), and drops
    // the residue. Fall back to direct directory removal on older backends or
    // for any untracked directories. Then drop the projection-cache row and
    // verify the log is gone.
    let hadStoredArtifact = probe.dirs.found.length > 0
    if (!hadStoredArtifact && reservations.length > 0
      && persistenceCaps.persistence && typeof persistenceCaps.persistence.stat === 'function') {
      for (const entry of reservations) {
        const snapshotRes = await settleWithin(() => persistenceCaps.persistence.stat(entry.sessionId), limits.releaseTimeoutMs)
        if (snapshotRes.ok && snapshotRes.value !== undefined && snapshotRes.value !== null) {
          hadStoredArtifact = true
          break
        }
      }
    }
    for (const entry of reservations) {
      const deletedRes = await settleWithin(() => entry.reservation.delete(), limits.releaseTimeoutMs)
      if (deletedRes.ok) {
        if (hadStoredArtifact) persistenceDeleted = true
      } else if (deletedRes.timedOut) {
        persistenceFailures.push({ path: entry.sessionId, error: 'reservation-delete-timeout' })
      } else {
        persistenceFailures.push({ path: entry.sessionId, error: errorCode(deletedRes.error) })
      }
    }

    // If a backend deletion reservation failed, do not bypass it with raw
    // directory or projection-cache removal: let step (g) fail cleanly while
    // `finally` releases the held reservations.
    if (persistenceFailures.length === 0) {
      removal = removeSessionDirs(sessionId)
      projectionRemoval = await removeProjectionRows(ctx, sessionId)
      projRemoved = projectionRemoval.removed
      for (const failure of projectionRemoval.failures) {
        failures.push({ stage: 'projcache', id: failure.id || sessionId, error: failure.error })
      }
      verification = findSessionDirsDetailed(sessionId)
      for (let round = 1; round <= LOG_VERIFY_ROUNDS; round += 1) {
        if (verification.complete && verification.found.length === 0) break
        await tickImmediate()
        const retry = removeSessionDirs(sessionId)
        removal = {
          attempted: removal.attempted + retry.attempted,
          removed: removal.removed + retry.removed,
          failed: [...removal.failed, ...retry.failed],
          complete: removal.complete && retry.complete,
        }
        verification = findSessionDirsDetailed(sessionId)
      }

      if (reservations.length > 0
        && persistenceCaps.persistence && typeof persistenceCaps.persistence.stat === 'function') {
        for (const entry of reservations) {
          const snapshotRes = await settleWithin(() => persistenceCaps.persistence.stat(entry.sessionId), limits.releaseTimeoutMs)
          if (!snapshotRes.ok) {
            persistenceFailures.push({
              path: entry.sessionId,
              error: snapshotRes.timedOut ? 'persistence-stat-timeout' : errorCode(snapshotRes.error),
            })
          } else if (snapshotRes.value !== undefined && snapshotRes.value !== null) {
            persistenceFailures.push({ path: entry.sessionId, error: 'persistence-artifact-still-present' })
          }
        }
      }
    } else {
      verification = findSessionDirsDetailed(sessionId)
    }
  } finally {
    await releaseDeletionReservations(reservations, limits.disposeTimeoutMs)
  }

  // (g) Verify BEFORE touching the grouping authority.
  const logVerified = verification.complete && verification.found.length === 0 && persistenceFailures.length === 0
  if (!logVerified) {
    throw new DeleteError(
      verification.complete
        ? `session files could not be fully removed: ${[...verification.found, ...persistenceFailures.map((entry) => entry.path)].join(', ')}`
        : 'the session log directory could not be verified as removed',
      500,
      verification.complete ? 'log-removal-failed' : 'log-verify-failed',
      {
        stage: 'log',
        remaining: verification.found,
        failed: [...removal.failed, ...verification.failed, ...persistenceFailures],
        logRemoved: removal.removed > 0 || persistenceDeleted,
        projRemoved,
        projStatus: projectionRemoval.status,
        projFailures: projectionRemoval.failures,
        session,
        agent: live.agent,
        cascade,
      },
    )
  }

  // (h) Workspace accounting, only now that the log is really gone.
  const workspaceRemoved = await cleanupWorkspaceAccounting(ctx, sessionId)

  const dirRemoved = removal.removed > 0 || persistenceDeleted
  const deletedSomething = dirRemoved
    || projRemoved
    || projectionRemoval.failures.length > 0
    || workspaceRemoved
    || detached
    || live.agent.matched
    || cascade.childSessions > 0
    || cascade.schedules.deleted > 0
  if (!deletedSomething) throw new DeleteError(`session not found: ${sessionId}`, 404, 'not-found')

  // (i) Secondary copies: best-effort, the session is already gone.
  const residue = { spillRemoved: 0, attachments: null, emptyDirsRemoved: 0 }
  try {
    residue.spillRemoved = removeSpillDirs(ctx, sessionId)
  } catch {
    warnings.push('spill-cleanup-failed')
  }
  try {
    residue.attachments = await gcSessionAttachments(sessionId, attachmentHashes)
  } catch {
    warnings.push('attachment-cleanup-failed')
  }
  try {
    residue.emptyDirsRemoved = removeEmptyProjectDirs()
  } catch {
    warnings.push('empty-dir-cleanup-failed')
  }
  for (const failure of live.jobs.failed) failures.push({ stage: 'job', id: failure.id, error: failure.error })
  for (const failure of residue.attachments?.failures || []) {
    failures.push({ stage: 'attachment', id: failure.hash, error: failure.error })
  }
  if (residue.attachments && residue.attachments.skipped) warnings.push('attachment-gc-skipped')

  const complete = failures.length === 0
  return {
    ok: true,
    complete,
    partial: !complete,
    sessionId,
    agent: live.agent,
    jobs: live.jobs,
    session,
    flushed,
    detached,
    cascade,
    storage: { logRemoved: dirRemoved, logVerified, projRemoved, projStatus: projectionRemoval.status, workspaceRemoved },
    residue,
    failures,
    skipped,
    warnings,
  }
}

export { deleteSessionCore }
export { isDeletionInFlight }
