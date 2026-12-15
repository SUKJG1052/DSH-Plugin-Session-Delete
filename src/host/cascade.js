/**
 * Cascade cleanup: scheduled tasks and the subagent subtree.
 * Child deletion is injected by the caller; this module never imports the delete chain.
 */
import { errorCode, sessionIdVariants } from './core.js'

// ============================================================================
// 5. Cascade cleanup
// ============================================================================

/**
 * Cascade cleanup: a session's subagent tree and the scheduled tasks that target
 * it.
 *
 * Both services are optional and both are read defensively — a profile without
 * `dsh-subagent` / `dsh-schedule` reports the service as unavailable instead of
 * failing the delete. Child sessions are deleted through the same core path as
 * the parent (passed in as `deleteChild`), so their logs, projection rows,
 * workspace accounting and residue go away exactly like the parent's; the
 * caller's visited set stops the recursion from ever looping.
 *
 * Neither function swallows a failure: the result is a structured report
 * (`found` / `deleted` / `failed` / `skipped`), because "attempted" is not
 * "deleted" and the parent must be able to say that it only partly succeeded.
 */

/** Fresh cascade report shape, so every caller renders the same fields. */
function emptyCascadeReport() {
  return { available: false, found: 0, deleted: 0, failed: [], skipped: [] }
}

/** Delete every scheduled task that names this session (it would fire into nothing). */
async function cleanupSchedules(ctx, sessionId) {
  const report = emptyCascadeReport()
  const schedule = ctx.get('schedule')
  if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') return report
  report.available = true

  let tasks
  try {
    tasks = await schedule.catalog()
  } catch (error) {
    report.failed.push({ id: null, stage: 'catalog', error: errorCode(error) })
    return report
  }

  const variants = sessionIdVariants(sessionId)
  const seen = new Set()
  for (const task of tasks || []) {
    if (!task || typeof task.id !== 'string' || task.id === '') continue
    if (seen.has(task.id)) {
      report.skipped.push({ id: task.id, reason: 'duplicate' })
      continue
    }
    seen.add(task.id)
    const named = [
      task.target && typeof task.target.sessionId === 'string' ? task.target.sessionId : null,
      ...(Array.isArray(task.involvedSessionIds) ? task.involvedSessionIds : []),
    ].filter((value) => typeof value === 'string')
    if (!named.some((value) => variants.includes(value))) continue
    report.found += 1
    try {
      const result = await schedule.edit({ id: task.id, action: 'delete' })
      // 0.3 answers a non-mutating miss with `{ code: 'schedule_not_found' }`
      // instead of throwing, and a successful removal with `{ deleted: true }`.
      // Neither is assumed: an answer that confirms nothing is reported as a
      // failure, so "attempted" never counts as "deleted".
      if (result === undefined || result === null || (typeof result === 'object' && result.deleted === true)) {
        report.deleted += 1
      } else if (typeof result === 'object' && result.code === 'schedule_not_found') {
        report.skipped.push({ id: task.id, reason: 'not-found' })
      } else {
        report.failed.push({
          id: task.id,
          stage: 'delete',
          error: typeof result === 'object' && typeof result.code === 'string' ? result.code : 'delete-unconfirmed',
        })
      }
    } catch (error) {
      report.failed.push({ id: task.id, stage: 'delete', error: errorCode(error) })
    }
  }
  return report
}

/**
 * Delete this session's subagent subtree.
 *
 * @returns `{ available, found, deleted, failed, skipped }` — descendants found,
 *   child sessions actually removed, and one entry per item that could not be
 *   removed or was deliberately skipped (duplicate, not-a-session).
 */
async function cleanupSubagents(ctx, sessionId, deleteChild) {
  const report = emptyCascadeReport()
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function') return report
  report.available = true

  let descendants
  try {
    descendants = await subagents.listDescendants(sessionId)
  } catch (error) {
    report.failed.push({ id: null, stage: 'list-descendants', error: errorCode(error) })
    return report
  }

  const children = []
  const seen = new Set()
  for (const entry of descendants || []) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '') continue
    // Diagnostics are not sessions; they carry no log of their own.
    if (entry.kind === 'diagnostic') {
      report.skipped.push({ id: entry.id, reason: 'diagnostic' })
      continue
    }
    if (seen.has(entry.id)) {
      report.skipped.push({ id: entry.id, reason: 'duplicate' })
      continue
    }
    seen.add(entry.id)
    children.push(entry.id)
  }
  report.found = children.length

  for (const id of children) {
    if (typeof subagents.interrupt === 'function') {
      try { subagents.interrupt(id, { kind: 'user' }) } catch { /* already settled */ }
    }
  }

  if (typeof deleteChild !== 'function') return report
  for (const id of children) {
    try {
      const result = await deleteChild(id)
      if (result && result.ok === false) {
        report.failed.push({ id, stage: 'delete', error: (result.error && errorCode(result.error)) || 'not-deleted' })
      } else if (result && result.duplicate) {
        report.skipped.push({ id, reason: 'duplicate' })
      } else {
        report.deleted += 1
      }
    } catch (error) {
      report.failed.push({ id, stage: 'delete', error: errorCode(error) })
    }
  }
  return report
}

export { emptyCascadeReport }
export { cleanupSchedules }
export { cleanupSubagents }
