/**
 * The delete chain, the session list and the residue sweep.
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
 *      detach it from `ctx.sessions` (which fires `session/disposed`, closing
 *      the persistence write handle and releasing `SessionWriteLease`), and
 *      confirm the registry no longer holds it;
 *   e. read the session's attachment references while its log still exists;
 *   f. remove the persisted log directory, drop the projection-cache row and
 *      remove the log again (a mid-flight dispose can recreate it);
 *   g. verify the log is really gone — otherwise fail here, BEFORE touching the
 *      workspace accounting;
 *   h. clear the workspace accounting (ownership, pin, archive);
 *   i. residue: spill dirs, attachments only this session referenced, empty dirs.
 *
 * Any failure inside steps c–g is reported item by item; the result carries
 * `complete: false` and the caller must not present it as full success.
 *
 * Failure policy (deliberate, and covered by the smoke tests):
 *   - a stop failure (step b) or a release failure (step d) aborts BEFORE any
 *     deletion, because the session only becomes deletable once its writer is
 *     provably gone;
 *   - a cascade failure (step c) never blocks the parent: a child session's log
 *     and a scheduled task are independent of the parent's own log, so the
 *     parent is still deleted and the report says `complete: false`;
 *   - a log failure (steps f–g) aborts before the workspace accounting, so the
 *     session keeps its group and can be retried.
 */
import fs from 'node:fs'
import { setImmediate as tickImmediate } from 'node:timers/promises'
import { DeleteError, encodeSegment, errorCode, normalizeSessionId, sessionIdVariants, settleWithin } from './util.js'
import { findSessionDirsDetailed, removeSessionDirs, sessionAttachmentHashes, sessionLogScan } from './logs.js'
import { gcOrphanAttachments, gcSessionAttachments } from './attachments.js'
import { removeSpillDirs } from './spill.js'
import {
  cleanupWorkspaceAccounting,
  emptyProjectDirs,
  projectionRowExists,
  projectionTable,
  removeEmptyProjectDirs,
  removeProjectionRows,
} from './state.js'
import { cleanupSchedules, cleanupSubagents, emptyCascadeReport } from './cascade.js'

/** Time-boxed quiescence: a stuck driver must never block the deletion forever. */
export const DEFAULT_STOP_TIMEOUT_MS = 15000
/** Time-boxed scope disposal, for the same reason. */
export const DEFAULT_DISPOSE_TIMEOUT_MS = 5000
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

const deletionKey = (sessionId) => (sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId)

function claimDeletion(sessionId) {
  const key = deletionKey(sessionId)
  if (inFlight.has(key)) {
    throw new DeleteError(`a deletion of session ${sessionId} is already running`, 409, 'delete-in-progress')
  }
  inFlight.set(key, true)
}

function releaseDeletion(sessionId) {
  inFlight.delete(deletionKey(sessionId))
}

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
 * When a live session cannot be detached at all, the delete aborts here, before
 * any byte is removed.
 */
function detachLiveSession(ctx, sessionId) {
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
    throw new DeleteError(
      failure === null
        ? `session ${sessionId} is live but this DSH store exposes no detach capability; nothing was deleted`
        : `session ${sessionId} could not be detached from the live store (${failure}); nothing was deleted`,
      409,
      'detach-unsupported',
      { stage: 'release', session: { present: true, detached: false, lease: 'unconfirmed' }, error: failure },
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

/**
 * Facts about the target before anything is deleted. `exists: null` means it
 * could not be proven either way; `dirs.complete: false` means the sessions root
 * could not be fully read, which must abort the delete.
 */
async function probeSession(ctx, sessionId) {
  const dirs = findSessionDirsDetailed(sessionId)

  let live = false
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.get === 'function') {
    for (const variant of sessionIdVariants(sessionId)) {
      try {
        if (sessions.get(variant) !== undefined) {
          live = true
          break
        }
      } catch {
        live = null
        break
      }
    }
  }

  const projection = await projectionRowExists(ctx, sessionId)

  let exists
  if (dirs.found.length > 0 || live === true || projection === true) exists = true
  else if (live === null || projection === null) exists = null
  else exists = false
  return { dirs, live, projection, exists }
}

function resolveLimits(options) {
  const asMs = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Number(value) : fallback)
  return {
    stopTimeoutMs: asMs(options.stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS),
    disposeTimeoutMs: asMs(options.disposeTimeoutMs, DEFAULT_DISPOSE_TIMEOUT_MS),
  }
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
    agent: { matched: false, sessionId: null, cancelRequested: false, idle: 'absent', scope: 'absent' },
    jobs: { killed: 0, failed: [] },
    session: { present: false, detached: false, lease: 'not-applicable' },
    flushed: false,
    detached: false,
    cascade: emptyCascade(),
    storage: { logRemoved: false, logVerified: false, projRemoved: false, workspaceRemoved: false },
    residue: { spillRemoved: 0, attachments: null, emptyDirsRemoved: 0 },
    failures: [],
    skipped: [],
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
export async function deleteSessionCore(ctx, rawId, options = {}) {
  const sessionId = normalizeSessionId(rawId)
  if (sessionId === null) {
    throw new DeleteError(`invalid session id: ${String(rawId).slice(0, 80)}`, 400, 'invalid-id')
  }
  const visited = options.visited instanceof Set ? options.visited : new Set()
  if (visited.has(sessionId)) return duplicateResult(sessionId)

  claimDeletion(sessionId)
  visited.add(sessionId)
  try {
    return await runDeletion(ctx, sessionId, {
      visited,
      cascade: options.cascade !== false,
      limits: resolveLimits(options),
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
  if (probe.exists === false) throw new DeleteError(`session not found: ${sessionId}`, 404, 'not-found')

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
  if (cascadeEnabled && visited.size < MAX_CASCADE_SESSIONS) {
    const childResults = []
    cascade.subagents = await cleanupSubagents(ctx, sessionId, async (childId) => {
      const child = await deleteSessionCore(ctx, childId, { visited, cascade: false, limits })
      childResults.push(child)
      if (child && child.sessionId && !child.duplicate) cascade.deletedChildIds.push(child.sessionId)
      return child
    })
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
  } else if (cascadeEnabled) {
    skipped.push({ stage: 'cascade', id: sessionId, reason: 'cascade-limit' })
  }
  cascade.schedules = await cleanupSchedules(ctx, sessionId)
  for (const failure of cascade.schedules.failed) {
    failures.push({ stage: 'schedule', id: failure.id, error: failure.error })
  }
  for (const entry of cascade.schedules.skipped) {
    skipped.push({ stage: 'schedule', id: entry.id, reason: entry.reason })
  }
  if (!cascade.subagents.available) warnings.push('subagent-service-unavailable')
  if (!cascade.schedules.available) warnings.push('schedule-service-unavailable')

  // (d) Flush, detach, and verify the live session (and its write handle) is gone.
  const flushed = await flushSessionIfLive(ctx, sessionId)
  const detached = detachLiveSession(ctx, sessionId)
  if (detached || live.agent.matched) await tickImmediate()
  const session = await verifySessionRelease(ctx, sessionId, detached)
  // 'not-applicable' means there is no session registry at all; everything else
  // has to be a confirmed release, or the log may still be recreated by a writer.
  if (session.lease !== 'released' && session.lease !== 'not-applicable') {
    throw new DeleteError(
      `session ${sessionId} is still held by a live writer (${session.lease}); its log was not deleted`,
      409,
      'session-release-unconfirmed',
      { stage: 'release', session, agent: live.agent, cascade },
    )
  }

  // (e) Attachment references, read while the log still exists. `null` means
  // "unknown", which skips the GC instead of guessing.
  let attachmentHashes = null
  try {
    attachmentHashes = sessionAttachmentHashes(sessionId)
  } catch {
    attachmentHashes = null
  }

  // (f) Remove the log directory, then the projection-cache row, then the log
  // again: a mid-flight dispose may recreate the directory.
  let removal = removeSessionDirs(sessionId)
  const projRemoved = await removeProjectionRows(ctx, sessionId)
  let verification = findSessionDirsDetailed(sessionId)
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

  // (g) Verify BEFORE touching the grouping authority.
  const logVerified = verification.complete && verification.found.length === 0
  if (!logVerified) {
    throw new DeleteError(
      verification.complete
        ? `session files could not be fully removed: ${verification.found.join(', ')}`
        : 'the session log directory could not be verified as removed',
      500,
      verification.complete ? 'log-removal-failed' : 'log-verify-failed',
      {
        stage: 'log',
        remaining: verification.found,
        failed: [...removal.failed, ...verification.failed],
        logRemoved: removal.removed > 0,
        projRemoved,
        session,
        agent: live.agent,
        cascade,
      },
    )
  }

  // (h) Workspace accounting, only now that the log is really gone.
  const workspaceRemoved = await cleanupWorkspaceAccounting(ctx, sessionId)

  const dirRemoved = removal.removed > 0
  const deletedSomething = dirRemoved
    || projRemoved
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
    residue.attachments = gcSessionAttachments(sessionId, attachmentHashes)
  } catch {
    warnings.push('attachment-cleanup-failed')
  }
  try {
    residue.emptyDirsRemoved = removeEmptyProjectDirs()
  } catch {
    warnings.push('empty-dir-cleanup-failed')
  }
  for (const failure of live.jobs.failed) failures.push({ stage: 'job', id: failure.id, error: failure.error })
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
    storage: { logRemoved: dirRemoved, logVerified, projRemoved, workspaceRemoved },
    residue,
    failures,
    skipped,
    warnings,
  }
}

/** Lightweight `{sessionId, title, running}` list from the projection cache. */
export async function listSessions(ctx) {
  const sessions = []
  const agents = ctx.get('agents')
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return sessions
  let table
  try {
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return sessions
    table = domain.table('sessions')
  } catch {
    return sessions
  }
  if (!table || typeof table.entries !== 'function') return sessions
  try {
    for (const [id, record] of table.entries()) {
      if (!record || typeof record !== 'object') continue
      const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
      const title = rows.title && rows.title.val
      let running = false
      try {
        running = Boolean(agents && typeof agents.get === 'function' && agents.get(id))
      } catch {
        running = false
      }
      sessions.push({
        sessionId: id,
        title: typeof title === 'string' ? title : null,
        createdAt: record.identity && record.identity.createdAt ? record.identity.createdAt : null,
        running,
      })
    }
  } catch {
    /* a broken projection table reports what it could read */
  }
  return sessions
}

/** Whether a session id still exists on disk (encoded path segment, either spelling). */
function existsOnDisk(storedNames, id) {
  return sessionIdVariants(id).some((variant) => {
    try {
      return storedNames.has(encodeSegment(variant))
    } catch {
      return false
    }
  })
}

const asStrings = (value) => (Array.isArray(value) ? value.map(String) : [])

/**
 * Clean residue of half-deleted sessions: ghost ids in the workspace accounting,
 * projection rows without a log, empty directories, and (opt-in) orphaned
 * attachments. Defaults to a dry run.
 *
 * The sweep is only an authority when it could READ everything it judges:
 *  - a sessions-root scan that failed (permissions, wrong DSH_HOME, a file where
 *    a directory belongs) marks the sweep `incomplete` and deletes nothing;
 *  - an empty but readable sessions root is reported as skipped, never as
 *    "every projection row is an orphan";
 *  - candidates, actual removals, skips and failures are reported separately, so
 *    "attempted" can never be read as "deleted".
 */
export async function sweepOrphans(ctx, { dryRun = true, attachments = false } = {}) {
  const scan = sessionLogScan()
  const report = {
    dryRun,
    applied: false,
    skipped: false,
    incomplete: false,
    reason: null,
    scan: { root: scan.root, sessionDirs: scan.dirs.length, failed: scan.failed },
    candidates: { checked: 0, projRows: [], accounting: [], emptyDirs: [], attachments: null },
    removed: { projRows: 0, accounting: 0, emptyDirs: 0, attachments: null },
    failures: [],
    // Flat counters kept for older callers.
    checked: 0,
    accountingRemoved: 0,
    projRowsRemoved: 0,
    emptyDirsRemoved: 0,
    attachments: null,
  }

  if (!scan.complete) {
    report.skipped = true
    report.incomplete = true
    report.reason = 'the sessions root could not be fully read, so nothing was swept'
    return report
  }
  if (scan.dirs.length === 0) {
    report.skipped = true
    report.reason = 'the sessions root holds no session directory'
    return report
  }

  const stored = new Set(scan.dirs.map((entry) => entry.name))

  // Projection rows without a log. A missing table means no rows, not unknown.
  const table = projectionTable(ctx)
  if (table && typeof table.entries === 'function') {
    let rows
    try {
      rows = Array.from(table.entries())
    } catch (error) {
      rows = null
      report.incomplete = true
      report.failures.push({ part: 'projcache', id: null, error: errorCode(error) })
    }
    for (const [id] of rows || []) {
      report.candidates.checked += 1
      report.checked += 1
      if (existsOnDisk(stored, id)) continue
      report.candidates.projRows.push(id)
      if (dryRun) continue
      try {
        await table.delete(id)
      } catch (error) {
        report.failures.push({ part: 'projcache', id, error: errorCode(error) })
        continue
      }
      const stillThere = typeof table.get === 'function' ? table.get(id) !== undefined : false
      if (stillThere) {
        report.failures.push({ part: 'projcache', id, error: 'row-still-present' })
        continue
      }
      report.removed.projRows += 1
      report.projRowsRemoved += 1
    }
  }

  // Ghost ids in the workspace accounting, through the registry when present.
  const registry = ctx.get('workspaceRegistry')
  if (registry) {
    let pinned = []
    let archived = []
    let workspaces = []
    let readsOk = true
    try { pinned = asStrings(registry.pinnedSessionIds) } catch { readsOk = false }
    try { archived = asStrings(registry.archivedSessionIds) } catch { readsOk = false }
    try { workspaces = typeof registry.list === 'function' ? registry.list() || [] : [] } catch { readsOk = false }
    if (!readsOk) {
      report.incomplete = true
      report.failures.push({ part: 'accounting', id: null, error: 'registry-read-failed' })
    } else {
      const members = []
      for (const workspace of workspaces) {
        let ids = []
        try { ids = asStrings(workspace && workspace.sessionIds) } catch { continue }
        for (const id of ids) members.push({ workspace, id })
      }

      const accountingCandidates = [
        ...pinned.map((id) => ({ kind: 'pin', id })),
        ...archived.map((id) => ({ kind: 'archive', id })),
        ...members.map(({ id }) => ({ kind: 'workspace', id })),
      ].filter((entry) => !existsOnDisk(stored, entry.id))

      for (const entry of accountingCandidates) {
        report.candidates.accounting.push(entry)
        report.candidates.checked += 1
        report.checked += 1
      }

      if (!dryRun) {
        for (const entry of accountingCandidates) {
          const changed = await applyAccountingRemoval(registry, entry)
          if (changed === true) {
            report.removed.accounting += 1
            report.accountingRemoved += 1
          } else if (changed !== false) {
            report.failures.push({ part: 'accounting', id: entry.id, error: changed })
          }
        }
      }
    }
  }

  const emptyDirs = emptyProjectDirs()
  report.candidates.emptyDirs = emptyDirs
  if (!dryRun) {
    for (const dir of emptyDirs) {
      try {
        fs.rmdirSync(dir)
        report.removed.emptyDirs += 1
        report.emptyDirsRemoved += 1
      } catch (error) {
        report.failures.push({ part: 'empty-dir', id: dir, error: errorCode(error) })
      }
    }
  }

  if (attachments) {
    try {
      const result = gcOrphanAttachments({ dryRun })
      report.candidates.attachments = result
      if (!dryRun) report.removed.attachments = result
      report.attachments = result
      if (result.skipped) {
        report.incomplete = true
        if (!report.reason) report.reason = result.reason || 'attachment reference scan incomplete'
      }
    } catch (error) {
      report.failures.push({ part: 'attachments', id: null, error: errorCode(error) })
      report.incomplete = true
    }
  }

  report.applied = !dryRun && (
    report.removed.projRows > 0
    || report.removed.accounting > 0
    || report.removed.emptyDirs > 0
    || Boolean(report.removed.attachments && report.removed.attachments.removed > 0)
  )
  return report
}

/**
 * Remove one accounting entry and verify it against the registry's own state.
 *
 * @returns `true` when the entry is gone, `false` when there was nothing to
 *   remove, or an error code string when the removal could not be confirmed.
 */
async function applyAccountingRemoval(registry, { kind, id }) {
  try {
    if (kind === 'pin') {
      if (typeof registry.unpinSession !== 'function') return 'unpin-unavailable'
      if (!asStrings(registry.pinnedSessionIds).includes(id)) return false
      await registry.unpinSession(id)
      return asStrings(registry.pinnedSessionIds).includes(id) ? 'pin-still-present' : true
    }
    if (kind === 'archive') {
      if (typeof registry.unarchiveSession !== 'function') return 'unarchive-unavailable'
      if (!asStrings(registry.archivedSessionIds).includes(id)) return false
      await registry.unarchiveSession(id)
      return asStrings(registry.archivedSessionIds).includes(id) ? 'archive-still-present' : true
    }
    let listed = false
    for (const workspace of typeof registry.list === 'function' ? registry.list() || [] : []) {
      let ids = []
      try { ids = asStrings(workspace && workspace.sessionIds) } catch { continue }
      if (!ids.includes(id)) continue
      listed = true
      if (typeof workspace.detachSession === 'function') await workspace.detachSession(id)
    }
    if (!listed) return false
    for (const workspace of typeof registry.list === 'function' ? registry.list() || [] : []) {
      let ids = []
      try { ids = asStrings(workspace && workspace.sessionIds) } catch { continue }
      if (ids.includes(id)) return 'workspace-still-lists-session'
    }
    return true
  } catch (error) {
    return errorCode(error)
  }
}
