/**
 * The delete chain, the session list and the residue sweep.
 *
 * Steps, in the order that keeps the live storage services consistent with the
 * on-disk units (a stale in-memory snapshot is what resurrects a session on the
 * next flush):
 *   1. cascade: delete the subagent subtree and the scheduled tasks that target
 *      it;
 *   2. stop live work: kill owned background jobs (`ctx.jobs`) and cancel the
 *      live agent (`ctx.agents`), awaiting quiescence;
 *   3. flush a live session, then release its runtime/persistence/store owners:
 *      dispose `agent.ctx` / `agent` scope, flush & close open persistence write
 *      handles (releasing `SessionWriteLease` locks), detach from `ctx.agents`
 *      and `ctx.sessions`;
 *   4. read the session's attachment references while its log still exists;
 *   5. remove the persisted log directory;
 *   6. drop the projection-cache row (not the grouping authority);
 *   7. remove the log directory again (a mid-flight dispose can recreate it);
 *   8. verify the log is really gone — otherwise fail here, BEFORE touching the
 *      workspace accounting, so a half-deleted session cannot fall out of its
 *      group into "Ungrouped";
 *   9. clear the workspace accounting (ownership, pin, archive);
 *  10. residue: spill dirs, attachments only this session referenced, empty dirs.
 */
import { setImmediate as tickImmediate } from 'node:timers/promises'
import { DeleteError, encodeSegment, normalizeSessionId, sessionIdVariants } from './util.js'
import { findSessionDirs, removeSessionDirs, sessionAttachmentHashes, sessionLogDirs } from './logs.js'
import { gcOrphanAttachments, gcSessionAttachments } from './attachments.js'
import { removeSpillDirs } from './spill.js'
import { cleanupWorkspaceAccounting, removeEmptyProjectDirs, removeProjectionRows } from './state.js'
import { cleanupSchedules, cleanupSubagents } from './cascade.js'

/** Time-boxed quiescence: a stuck driver must never block the deletion forever. */
const STOP_TIMEOUT_MS = 15000
/** Safety cap on one cascade run, so a pathological graph cannot fan out forever. */
const MAX_CASCADE_SESSIONS = 200

/** Kill any active background jobs owned by `sessionId` via `ctx.jobs`. */
function stopSessionJobs(ctx, sessionId) {
  const jobs = ctx.get('jobs')
  if (!jobs || typeof jobs.list !== 'function' || typeof jobs.kill !== 'function') return 0
  let killed = 0
  for (const variant of sessionIdVariants(sessionId)) {
    let listed = []
    try {
      listed = jobs.list(variant) || []
    } catch {
      listed = []
    }
    for (const job of listed) {
      if (!job || job.owner !== variant) continue
      if (job.status !== 'running' && job.status !== 'stopping') continue
      try {
        if (jobs.kill(job.id, variant, 'session deleted') === 'requested') killed += 1
      } catch {
        /* producer cancel failure must not block session deletion */
      }
    }
  }
  return killed
}

/**
 * Cancel the owning agent (if any), wait for it to settle, and dispose its
 * runtime scope & registry entry so `agentLoop` closes its write handle and
 * releases `SessionWriteLease`.
 */
async function stopAndDisposeAgentIfLive(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return { stopped: false, agentDisposed: false }
  let agent = null
  let matchedId = null
  for (const variant of sessionIdVariants(sessionId)) {
    try { agent = agents.get(variant) } catch { agent = null }
    if (agent) {
      matchedId = variant
      break
    }
  }
  if (!agent) return { stopped: false, agentDisposed: false }

  if (typeof agent.cancel === 'function') {
    try { agent.cancel({ kind: 'user' }) } catch { /* agent may already be settling */ }
  }
  if (typeof agent.whenIdle === 'function') {
    try {
      await Promise.race([
        agent.whenIdle(),
        new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS)),
      ])
    } catch {
      /* proceed: scope disposal and log removal follow */
    }
  }

  let agentDisposed = false
  // Dispose the agent's scope if exposed (triggers AgentLoop's teardown & lease release).
  try {
    const scope = agent.scope
    if (scope && typeof scope.dispose === 'function') {
      await Promise.race([
        scope.dispose(),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ])
      agentDisposed = true
    } else if (agent.ctx && agent.ctx.fiber && typeof agent.ctx.fiber.dispose === 'function') {
      await Promise.race([
        agent.ctx.fiber.dispose(),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ])
      agentDisposed = true
    }
  } catch {
    /* best-effort scope disposal */
  }

  // Ensure the agent registry entry is also detached if still present.
  try {
    const store = agents.store
    if (store && typeof store.get === 'function' && matchedId) {
      const entry = store.get(matchedId)
      if (entry !== undefined) {
        if (typeof agents.detachEntered === 'function') {
          agents.detachEntered(entry)
          agentDisposed = true
        } else if (typeof store.delete === 'function') {
          store.delete(matchedId)
          agentDisposed = true
        }
      }
    }
  } catch {
    /* best-effort registry cleanup */
  }

  return { stopped: true, agentDisposed }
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
 */
function detachLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions) return false
  let detached = false
  try {
    const store = sessions.store
    for (const variant of sessionIdVariants(sessionId)) {
      const entry = store && typeof store.get === 'function' ? store.get(variant) : undefined
      if (entry === undefined) continue
      if (typeof sessions.detachEntered === 'function') {
        sessions.detachEntered(entry)
        detached = true
      } else if (store && typeof store.delete === 'function') {
        store.delete(variant)
        if (sessions.attachments && entry.session && typeof sessions.attachments.delete === 'function') {
          sessions.attachments.delete(entry.session)
        }
        detached = true
      }
    }
  } catch {
    /* leave it to the next sweep */
  }
  return detached
}

/**
 * Delete one session end to end.
 *
 * @param {object} ctx        plugin context
 * @param {string} rawId      session id, bare or `session-` prefixed
 * @param {object} [options]  `visited` (cascade guard) and `cascade` (false for a child)
 */
export async function deleteSessionCore(ctx, rawId, options = {}) {
  const visited = options.visited instanceof Set ? options.visited : new Set()
  const cascadeEnabled = options.cascade !== false
  const sessionId = normalizeSessionId(rawId)
  if (sessionId === null) {
    throw new DeleteError(`invalid session id: ${String(rawId).slice(0, 80)}`, 400)
  }
  if (visited.has(sessionId)) {
    return { ok: true, duplicate: true, sessionId, cascade: { subagents: 0, schedules: 0, childSessions: 0, deletedChildIds: [] } }
  }
  visited.add(sessionId)

  // 1. Cascade first: children and scheduled tasks belong to this session.
  const cascade = { subagents: 0, schedules: 0, childSessions: 0, deletedChildIds: [] }
  if (cascadeEnabled && visited.size < MAX_CASCADE_SESSIONS) {
    const subtree = await cleanupSubagents(ctx, sessionId, async (childId) => {
      const childResult = await deleteSessionCore(ctx, childId, { visited, cascade: false })
      if (childResult && childResult.ok && !childResult.duplicate) {
        cascade.deletedChildIds.push(childResult.sessionId || childId)
      }
      return childResult
    })
    cascade.subagents = subtree.subagents
    cascade.childSessions = subtree.childSessions
  }
  cascade.schedules = await cleanupSchedules(ctx, sessionId)

  // 2-3. Stop jobs + agent, flush, dispose scope, detach live session.
  const jobsStopped = stopSessionJobs(ctx, sessionId)
  const { stopped, agentDisposed } = await stopAndDisposeAgentIfLive(ctx, sessionId)
  const flushed = await flushSessionIfLive(ctx, sessionId)
  const detached = detachLiveSession(ctx, sessionId)

  // Give async session/disposed writer.close() listeners a microtask/tick to settle
  // so SessionWriteLease releases before directory removal.
  if (detached || agentDisposed) await tickImmediate()

  // 4. Attachment references, read while the log still exists.
  let attachmentHashes = null
  try {
    attachmentHashes = sessionAttachmentHashes(sessionId)
  } catch {
    /* GC is skipped; deleting the log must not depend on reading it */
  }

  // 5. Remove the log directory.
  const firstDirRemoved = removeSessionDirs(sessionId)

  // 6. Projection-cache row (not the grouping authority).
  const projRemoved = await removeProjectionRows(ctx, sessionId)

  // 7. Round two and three: a mid-flight dispose may recreate the directory.
  const secondDirRemoved = removeSessionDirs(sessionId)
  await tickImmediate()
  const thirdDirRemoved = removeSessionDirs(sessionId)

  // 8. Verify before touching the grouping authority.
  const remaining = findSessionDirs(sessionId)
  if (remaining.length > 0) {
    throw new DeleteError(`session files could not be fully removed: ${remaining.join(', ')}`, 500)
  }

  // 9. Workspace accounting.
  const workspaceRemoved = await cleanupWorkspaceAccounting(ctx, sessionId)

  const dirRemoved = firstDirRemoved || secondDirRemoved || thirdDirRemoved
  if (!dirRemoved && !projRemoved && !workspaceRemoved && !detached && !stopped) {
    throw new DeleteError(`session not found: ${sessionId}`, 404)
  }

  // 10. Secondary copies: best-effort, the session is already gone.
  let spillRemoved = 0
  let attachments = null
  let emptyDirsRemoved = 0
  try { spillRemoved = removeSpillDirs(ctx, sessionId) } catch { /* no temp access */ }
  try { attachments = gcSessionAttachments(sessionId, attachmentHashes) } catch { /* keep blobs for the sweep */ }
  try { emptyDirsRemoved = removeEmptyProjectDirs() } catch { /* keep the directory */ }

  return {
    ok: true,
    sessionId,
    stopped,
    jobsStopped,
    agentDisposed,
    flushed,
    detached,
    cascade,
    dirRemoved,
    projRemoved,
    workspaceRemoved,
    spillRemoved,
    attachments,
    emptyDirsRemoved,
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

/**
 * Clean residue of half-deleted sessions: ghost ids in the workspace accounting,
 * projection rows without a log, empty directories, and (opt-in) orphaned
 * attachments. Defaults to a dry run.
 */
export async function sweepOrphans(ctx, { dryRun = true, attachments = false } = {}) {
  const report = {
    dryRun,
    checked: 0,
    accountingRemoved: 0,
    projRowsRemoved: 0,
    emptyDirsRemoved: 0,
    attachments: null,
    skipped: false,
    reason: null,
  }

  const stored = new Set()
  for (const entry of sessionLogDirs()) stored.add(entry.name)
  if (stored.size === 0) {
    report.skipped = true
    report.reason = 'no session log directories found'
    return report
  }

  // Projection rows without a log.
  const storageDomain = ctx.get('storageDomain')
  let table
  try {
    const domain = storageDomain && typeof storageDomain.get === 'function' ? storageDomain.get('session_projcache') : null
    table = domain && typeof domain.table === 'function' ? domain.table('sessions') : null
  } catch {
    table = null
  }
  if (table && typeof table.entries === 'function') {
    let rows = []
    try { rows = Array.from(table.entries()) } catch { rows = [] }
    for (const [id] of rows) {
      report.checked += 1
      if (existsOnDisk(stored, id)) continue
      report.projRowsRemoved += 1
      if (!dryRun) {
        try { await table.delete(id) } catch { /* report only */ }
      }
    }
  }

  // Ghost ids in the workspace accounting, through the registry when present.
  const registry = ctx.get('workspaceRegistry')
  if (registry) {
    let pinned = []
    let archived = []
    let workspaces = []
    try { pinned = Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds.map(String) : [] } catch { pinned = [] }
    try { archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds.map(String) : [] } catch { archived = [] }
    try { workspaces = typeof registry.list === 'function' ? registry.list() || [] : [] } catch { workspaces = [] }

    for (const id of pinned) {
      if (existsOnDisk(stored, id)) continue
      report.checked += 1
      report.accountingRemoved += 1
      if (!dryRun) {
        try { await registry.unpinSession(id) } catch { /* report only */ }
      }
    }
    for (const id of archived) {
      if (existsOnDisk(stored, id)) continue
      report.checked += 1
      report.accountingRemoved += 1
      if (!dryRun) {
        try { await registry.unarchiveSession(id) } catch { /* report only */ }
      }
    }
    for (const workspace of workspaces) {
      let ids = []
      try { ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [] } catch { ids = [] }
      for (const id of ids) {
        if (existsOnDisk(stored, id)) continue
        report.checked += 1
        report.accountingRemoved += 1
        if (dryRun) continue
        try {
          if (typeof workspace.detachSession === 'function') await workspace.detachSession(id)
        } catch {
          /* report only */
        }
      }
    }
  }

  if (!dryRun) {
    report.emptyDirsRemoved = removeEmptyProjectDirs()
    if (attachments) {
      try { report.attachments = gcOrphanAttachments() } catch { report.attachments = null }
    }
  }
  return report
}
