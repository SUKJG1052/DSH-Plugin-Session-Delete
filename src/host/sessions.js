/**
 * Session listing and the residue sweep.
 */
import fs from 'node:fs'
import { encodeSegment, errorCode, sessionIdVariants } from './core.js'
import { emptyProjectDirs, sessionLogScan } from './logs.js'
import { gcOrphanAttachments } from './attachments.js'
import { asStrings, deleteProjectionRowVerified, projectionCache } from './storage.js'
import { isDeletionInFlight } from './delete-session.js'

function safeGet(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return { ok: true, value: undefined }
  try {
    return { ok: true, value: ctx.get(name) }
  } catch (error) {
    return { ok: false, value: undefined, error: errorCode(error) }
  }
}

/** Lightweight `{sessionId, title, running}` list from the projection cache. */
async function listSessions(ctx) {
  const sessions = []
  const agents = safeGet(ctx, 'agents').value
  const { table } = projectionCache(ctx)
  if (!table || typeof table.entries !== 'function') return sessions
  try {
    for (const [id, record] of table.entries()) {
      if (!record || typeof record !== 'object') continue
      const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
      const title = rows.title && rows.title.val
      let running = false
      try {
        running = Boolean(agents && typeof agents.get === 'function'
          && sessionIdVariants(id).some((variant) => Boolean(agents.get(variant))))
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
async function sweepOrphans(ctx, options = {}) {
  const { dryRun = true, attachments = false } = options && typeof options === 'object' ? options : {}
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

  const sessionsRes = safeGet(ctx, 'sessions')
  let liveStateKnown = true
  let liveSessions = null
  if (!sessionsRes.ok) {
    liveStateKnown = false
    report.incomplete = true
    report.failures.push({ part: 'sessions', id: null, error: sessionsRes.error })
  } else if (sessionsRes.value && typeof sessionsRes.value.get !== 'function') {
    liveStateKnown = false
    report.incomplete = true
    report.failures.push({ part: 'sessions', id: null, error: 'sessions-get-unavailable' })
  } else {
    liveSessions = sessionsRes.value || null
  }
  const agentsRes = safeGet(ctx, 'agents')
  const liveAgents = agentsRes.ok && agentsRes.value && typeof agentsRes.value.get === 'function'
    ? agentsRes.value
    : null
  const isLiveSession = (id) => {
    if (isDeletionInFlight(id)) return true
    if (liveSessions) {
      for (const variant of sessionIdVariants(id)) {
        try {
          if (liveSessions.get(variant) !== undefined) return true
        } catch (error) {
          report.incomplete = true
          report.failures.push({ part: 'sessions', id, error: errorCode(error) })
          return true
        }
      }
    }
    if (liveAgents) {
      for (const variant of sessionIdVariants(id)) {
        try {
          if (liveAgents.get(variant)) return true
        } catch {
          return true
        }
      }
    }
    return false
  }

  // Projection rows without a log. An absent service/domain means no rows; a
  // service that exists but throws is unknown and must leave the sweep incomplete.
  const projection = projectionCache(ctx)
  if (!liveStateKnown) {
    // Live session status is unknown; never judge projection rows or accounting as orphans.
  } else if (projection.error) {
    report.incomplete = true
    report.failures.push({ part: 'projcache', id: null, error: projection.error })
  } else if (projection.table && typeof projection.table.entries !== 'function') {
    report.incomplete = true
    report.failures.push({ part: 'projcache', id: null, error: 'entries-unavailable' })
  } else if (projection.table) {
    const table = projection.table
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
      if (existsOnDisk(stored, id) || isLiveSession(id)) continue
      report.candidates.projRows.push(id)
    }
    if (!dryRun && rows !== null) {
      for (const id of report.candidates.projRows) {
        const outcome = await deleteProjectionRowVerified(table, id)
        if (outcome.removed) report.removed.projRows += 1
        if (outcome.failure) report.failures.push({ part: 'projcache', id, error: outcome.failure.error })
      }
    }
  }

  // Ghost ids in the workspace accounting, through the registry when present.
  const regRes = safeGet(ctx, 'workspaceRegistry')
  const registry = regRes.value
  if (!liveStateKnown) {
    // Live session status is unknown; skip accounting sweep.
  } else if (!regRes.ok) {
    report.incomplete = true
    report.failures.push({ part: 'accounting', id: null, error: regRes.error })
  } else if (registry) {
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
        try {
          ids = asStrings(workspace && workspace.sessionIds)
        } catch {
          report.incomplete = true
          report.failures.push({ part: 'accounting', id: workspace?.workspaceId || null, error: 'workspace-read-failed' })
          continue
        }
        for (const id of ids) members.push({ workspace, id })
      }

      const seenAccounting = new Set()
      const accountingCandidates = [
        ...pinned.map((id) => ({ kind: 'pin', id })),
        ...archived.map((id) => ({ kind: 'archive', id })),
        ...members.map(({ id }) => ({ kind: 'workspace', id })),
      ].filter((entry) => {
        const key = `${entry.kind}:${entry.id}`
        if (seenAccounting.has(key)) return false
        seenAccounting.add(key)
        return !existsOnDisk(stored, entry.id) && !isLiveSession(entry.id)
      })

      for (const entry of accountingCandidates) {
        report.candidates.accounting.push(entry)
        report.candidates.checked += 1
      }

      if (!dryRun) {
        for (const entry of accountingCandidates) {
          const changed = await applyAccountingRemoval(registry, entry)
          if (changed === true) {
            report.removed.accounting += 1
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
      } catch (error) {
        report.failures.push({ part: 'empty-dir', id: dir, error: errorCode(error) })
      }
    }
  }

  if (attachments) {
    try {
      const result = await gcOrphanAttachments({ dryRun })
      report.candidates.attachments = result
      if (!dryRun) report.removed.attachments = result
      for (const failure of result.failures || []) {
        report.failures.push({ part: 'attachments', id: failure.hash || null, error: failure.error })
      }
      if (result.failures && result.failures.length > 0) {
        report.incomplete = true
        if (!report.reason) report.reason = 'attachment cleanup could not be completed'
      }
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
    try {
      if (registry.headers instanceof Map) {
        for (const variant of sessionIdVariants(id)) registry.headers.delete(variant)
      }
    } catch {
      /* private index is optional and best-effort */
    }
    return true
  } catch (error) {
    return errorCode(error)
  }
}

export { listSessions }
export { sweepOrphans }
