/**
 * dsh-plugin-session-delete — host entry.
 *
 * Registers the two HTTP routes and two model tools and owns the read-only
 * startup probe. Host implementation lives in responsibility-focused native ESM
 * modules under ./host/; this entry is the composition root. No build step.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as tickImmediate } from 'node:timers/promises'
import zlib from 'node:zlib'
import { DeleteError, encodeSegment, errorCode, messageOf, normalizeSessionId, readDirDetailed, readDirSafe, sessionIdVariants } from './host/core.js'
import { emptyProjectDirs, findSessionDirsDetailed, removeEmptyProjectDirs, removeSessionDirs, sessionLogScan } from './host/logs.js'
import { gcOrphanAttachments, gcSessionAttachments, sessionAttachmentHashes } from './host/attachments.js'
import { removeSpillDirs } from './host/spill.js'
import { asStrings, cleanupWorkspaceAccounting, projectionRowExists, projectionTable, removeProjectionRows } from './host/storage.js'
import { cleanupSchedules, cleanupSubagents, emptyCascadeReport } from './host/cascade.js'
import { detachLiveSession, flushSessionIfLive, resolveLimits, stopLiveWork, verifySessionRelease } from './host/live-session.js'

/** Largest delete request body accepted (the payload is one session id). */
const MAX_REQUEST_BYTES = 64 * 1024

// ============================================================================
// 6. Delete chain, session list and residue sweep
// ============================================================================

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
async function deleteSessionCore(ctx, rawId, options = {}) {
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
async function listSessions(ctx) {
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
async function sweepOrphans(ctx, { dryRun = true, attachments = false } = {}) {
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

// ============================================================================
// 7. Plugin entry: routes, tools and start probe
// ============================================================================

/**
 * Plugin entry (host half).
 *
 * Registers
 *   GET/HEAD /api/chameleon.session.list   — session list for the client's title→id
 *                                            resolution and its stale-state sweep
 *   POST     /api/chameleon.session.delete — the delete the dialog calls
 * and two model tools:
 *   workbench_session_delete               — delete one session (with cascade)
 *   workbench_session_gc                   — clean residue, dry run by default
 * plus one read-only residue probe per start.
 *
 * The routes go through `connection.fetch`, which serves exact routes under
 * `/api/` with the host's own admission checks (origin fence + cookie/token, and
 * owner-only). A profile without the connection carrier simply has no HTTP
 * surface: the tools keep working.
 *
 * Nothing destructive runs on its own: the start-time probe only reports what a
 * user-initiated `workbench_session_gc` would clean, keeping the dry-run → apply
 * two-step flow in human hands.
 */

/**
 * Tool definitions are registered as plain `ToolDefinition` objects.
 *
 * DSH 0.3 resolves a plugin's bare `@deepseek-ai/*` imports from the plugin's
 * own module path, and a `link:` install has no such path — that made an
 * `import { defineTool } from '@deepseek-ai/dsh-tools'` fail the whole host half
 * with ERR_MODULE_NOT_FOUND. `defineTool` only converts a parameter spec into
 * JSON Schema and rejects invalid arguments, so both are done here instead: the
 * plugin stays dependency-free and loads from any install layout.
 */
function defineModelTool({ name, description, parameters, execute }) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters || {})) {
    properties[key] = { type: spec.type, description: spec.description }
    if (spec.required === true) required.push(key)
  }
  // Same shape DSH's own `defineTool` compiles a parameter spec into: an
  // object-rooted schema with no extra required keys when nothing is required.
  const schema = { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
  return {
    name,
    description,
    parameters: schema,
    output: {
      schema: { type: 'string' },
      render: (args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const value = await execute(args || {})
      return typeof value === 'string' ? value : String(value)
    },
  }
}

/** The argument violations the host would have rejected, in one plain sentence. */
function invalidArgs(name, violations) {
  return `${name} rejected its arguments: ${violations.join('; ')}`
}

const name = 'chameleon-session-delete'
const inject = ['tools']

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

const statusOf = (error) => (error instanceof DeleteError && typeof error.status === 'number' ? error.status : 500)

/** Reject an oversized body before it is buffered. */
function bodyTooLarge(request) {
  const header = request.headers.get('content-length')
  if (header === null) return false
  const length = Number(header)
  return Number.isFinite(length) && length > MAX_REQUEST_BYTES
}

/** `{ ok:false, error, code, details }` so a caller can tell why and how far it got. */
function errorBody(error) {
  const body = { ok: false, error: messageOf(error) }
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') body.code = error.code
    if (error.details !== null && error.details !== undefined) body.details = error.details
  }
  return body
}

function formatAttachments(report) {
  if (!report) return 'not-scanned'
  const base = `removed=${report.removed}, keptReferenced=${report.keptReferenced}, keptFresh=${report.keptFresh}`
  return report.skipped ? `${base}, skipped=incomplete-scan` : base
}

function formatSide(label, report) {
  const parts = [`${label}=${report.deleted}/${report.found}`]
  if (report.failed.length > 0) parts.push(`failed=${report.failed.length}`)
  if (report.skipped.length > 0) parts.push(`skipped=${report.skipped.length}`)
  if (!report.available) parts.push('service-unavailable')
  return parts.join(',')
}

/** Human summary: complete vs partial first, then each stage, then every failure. */
function formatDeleteReport(result) {
  const status = result.complete ? 'complete' : `PARTIAL — ${result.failures.length} item(s) failed`
  const lines = [
    `Deleted ${result.sessionId}: ${status}.`,
    `Agent: matched=${result.agent.matched}, cancel=${result.agent.cancelRequested}, idle=${result.agent.idle}, scope=${result.agent.scope}${result.agent.idleError ? ` (${result.agent.idleError})` : ''}${result.agent.scopeError ? ` (${result.agent.scopeError})` : ''}`,
    `Session: flushed=${result.flushed}, detached=${result.detached}, lease=${result.session.lease}`,
    `Cascade: ${formatSide('subagents', result.cascade.subagents)}; ${formatSide('schedules', result.cascade.schedules)}; childSessions=${result.cascade.childSessions}`,
    `Storage: log=${result.storage.logRemoved ? 'removed' : 'absent'}${result.storage.logVerified ? '+verified' : ' (unverified)'}, projcache=${result.storage.projRemoved ? 'removed' : 'absent'}, workspace=${result.storage.workspaceRemoved ? 'cleared' : 'unchanged'}`,
    `Residue: spill=${result.residue.spillRemoved}, attachments=${formatAttachments(result.residue.attachments)}, emptyDirs=${result.residue.emptyDirsRemoved}`,
  ]
  if (result.jobs.killed > 0 || result.jobs.failed.length > 0) {
    lines.push(`Jobs: killed=${result.jobs.killed}, failed=${result.jobs.failed.length}`)
  }
  if (result.warnings.length > 0) lines.push(`Warnings: ${result.warnings.join(', ')}`)
  if (result.skipped.length > 0) {
    lines.push(`Skipped: ${result.skipped.map((entry) => `${entry.stage}${entry.id ? `(${entry.id})` : ''}=${entry.reason}`).join(', ')}`)
  }
  if (result.failures.length > 0) {
    lines.push('Failures (rerun the delete to retry them; data already removed cannot be restored):')
    for (const failure of result.failures) {
      lines.push(`- ${failure.stage}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
    }
  }
  return lines.join('\n')
}

/** A thrown delete never means "fully deleted": say where it stopped. */
function formatDeleteFailure(error) {
  const lines = [`Delete failed: ${messageOf(error)}`]
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') lines.push(`Code: ${error.code}`)
    const details = error.details
    if (details && typeof details === 'object') {
      if (details.stage) lines.push(`Stopped at: ${details.stage} — no later step ran.`)
      if (details.agent) lines.push(`Agent: matched=${details.agent.matched}, idle=${details.agent.idle}, scope=${details.agent.scope}`)
      if (details.session && details.session.lease) lines.push(`Session lease: ${details.session.lease}`)
      if (details.cascade) {
        lines.push(`Cascade before the failure: childSessions=${details.cascade.childSessions}, schedules=${details.cascade.schedules ? details.cascade.schedules.deleted : 0}`)
      }
      if (Array.isArray(details.remaining) && details.remaining.length > 0) {
        lines.push(`Still on disk: ${details.remaining.join(', ')}`)
      }
      if (Array.isArray(details.failed) && details.failed.length > 0) {
        lines.push(`File errors: ${details.failed.map((entry) => `${entry.path || entry.id || '?'} (${entry.error})`).join(', ')}`)
      }
    }
  }
  return lines.join('\n')
}

function formatGcReport(result, dryRun) {
  if (result.skipped) return `Skipped: ${result.reason || 'nothing to sweep'}`
  const candidateProj = result.candidates.projRows.length
  const candidateAccounting = result.candidates.accounting.length
  const candidateDirs = result.candidates.emptyDirs.length
  const lines = [
    `${dryRun ? 'Dry run' : 'Applied'}: sessionDirs=${result.scan.sessionDirs}, checked=${result.candidates.checked}`,
    `Candidates: projRows=${candidateProj}, accounting=${candidateAccounting}, emptyDirs=${candidateDirs}`,
    `${dryRun ? 'Would remove' : 'Removed'}: projRows=${dryRun ? candidateProj : result.removed.projRows}, accounting=${dryRun ? candidateAccounting : result.removed.accounting}, emptyDirs=${dryRun ? candidateDirs : result.removed.emptyDirs}`,
  ]
  const attachments = result.candidates.attachments
  if (attachments) {
    const label = dryRun ? 'Attachment candidates' : 'Attachments'
    lines.push(`${label}: blobs=${attachments.blobs}, ${dryRun ? 'candidates' : 'removed'}=${dryRun ? attachments.candidates : attachments.removed}, keptFresh=${attachments.keptFresh}, emptyDirs=${attachments.emptyDirs}${attachments.skipped ? `, skipped=incomplete-scan (${attachments.reason || 'unknown'})` : ''}`)
  }
  if (result.incomplete) lines.push(`Incomplete: ${result.reason || 'part of the scan could not be verified; affected parts were skipped'}`)
  if (result.failures.length > 0) {
    lines.push('Failures:')
    for (const failure of result.failures) lines.push(`- ${failure.part}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
  }
  if (dryRun) lines.push('Run again with dryRun:false to apply.')
  return lines.join('\n')
}

function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    scope.connection.fetch.register({
      path: '/api/chameleon.session.list',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return json({ ok: true, sessions: await listSessions(ctx) })
        } catch (error) {
          return json(errorBody(error), 500)
        }
      },
    })

    scope.connection.fetch.register({
      path: '/api/chameleon.session.delete',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (bodyTooLarge(request)) return json({ ok: false, error: 'request body too large' }, 413)
        let sessionId
        try {
          const body = await request.json()
          sessionId = body && body.sessionId
        } catch {
          return json({ ok: false, error: 'invalid JSON body' }, 400)
        }
        if (typeof sessionId !== 'string' || sessionId === '') {
          return json({ ok: false, error: 'sessionId required' }, 400)
        }
        try {
          return json(await deleteSessionCore(ctx, sessionId))
        } catch (error) {
          return json(errorBody(error), statusOf(error))
        }
      },
    })
  })

  ctx.tools.register(defineModelTool({
    name: 'workbench_session_delete',
    description: 'Permanently delete one session: stops its agent (aborting if it cannot be proven idle), deletes its subagent sessions, removes scheduled tasks that target it, and clears the session log, projection cache and workspace accounting, plus spill files and attachments only that session referenced. Returns complete or PARTIAL with per-item failures; there is no undo.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target session ID (bare or session- prefixed).' },
    },
    async execute({ sessionId }) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        return invalidArgs('workbench_session_delete', ['sessionId must be a non-empty string'])
      }
      try {
        return formatDeleteReport(await deleteSessionCore(ctx, sessionId))
      } catch (error) {
        return formatDeleteFailure(error)
      }
    },
  }))

  ctx.tools.register(defineModelTool({
    name: 'workbench_session_gc',
    description: 'Clean residue of half-deleted sessions: ghost ids in the workspace accounting, projection rows without a log, empty project directories, and (attachments=true) attachment blobs no session log references any more. Reports candidates, actual removals and failures separately; skipped entirely when the sessions root cannot be read. Dry run unless dryRun:false.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Report only (default true).' },
      attachments: { type: 'boolean', description: 'Also sweep orphaned attachment blobs (slower; default false).' },
    },
    async execute({ dryRun = true, attachments = false }) {
      if (typeof dryRun !== 'boolean' || typeof attachments !== 'boolean') {
        return invalidArgs('workbench_session_gc', ['dryRun and attachments must be booleans'])
      }
      try {
        return formatGcReport(await sweepOrphans(ctx, { dryRun, attachments }), dryRun)
      } catch (error) {
        return `GC failed: ${messageOf(error)}`
      }
    },
  }))

  // One read-only probe per start: residue from older versions or manual cleanup
  // is invisible to the user until something lists it. It never applies changes —
  // cleanup stays a user-initiated, dry-run-first tool call.
  ctx.inject(['storageDomain', 'workspaceRegistry'], (scope) => {
    scope.effect(() => {
      const timer = setTimeout(() => {
        sweepOrphans(scope, { dryRun: true })
          .then((report) => {
            if (report.skipped || report.incomplete) return
            const total = report.candidates.projRows.length
              + report.candidates.accounting.length
              + report.candidates.emptyDirs.length
            if (total === 0) return
            try {
              scope.logger.info(`chameleon-session-delete: ${total} residue item(s) found; run workbench_session_gc (dry run first, then dryRun:false) to clean them`)
            } catch {
              /* logging is optional */
            }
          })
          .catch(() => { /* a probe never fails the plugin */ })
      }, 10000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    })
  })
}

// Internal exports exist for the local regression harness; the plugin loader
// only reads name / inject / apply.
export { name, inject, apply, deleteSessionCore, listSessions, sweepOrphans, encodeSegment }
