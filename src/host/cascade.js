/**
 * Cascade cleanup: scheduled tasks and the subagent subtree.
 * Child deletion is injected by the caller; this module never imports the delete chain.
 */
import { canonicalSessionKey, errorCode, sessionIdVariants } from './core.js'

/**
 * Hard ceiling for one subagent cleanup. The orchestrator passes the remaining
 * budget; this module also enforces the absolute ceiling so a caller cannot
 * accidentally pass an unbounded limit.
 */
const MAX_CASCADE_CHILDREN = 200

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
  return { available: false, found: 0, attempted: 0, deleted: 0, truncated: false, failed: [], skipped: [] }
}

/** Delete every scheduled task that names this session (it would fire into nothing). */
async function cleanupSchedules(ctx, sessionId) {
  const report = emptyCascadeReport()
  let schedule
  try {
    schedule = ctx.get('schedule')
  } catch (error) {
    report.failed.push({ id: null, stage: 'service', error: errorCode(error) })
    return report
  }
  if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') return report
  report.available = true

  let tasks
  try {
    tasks = await schedule.catalog()
  } catch (error) {
    report.failed.push({ id: null, stage: 'catalog', error: errorCode(error) })
    return report
  }
  if (!Array.isArray(tasks)) {
    report.failed.push({ id: null, stage: 'catalog', error: 'schedule-catalog-shape-invalid' })
    return report
  }

  const variants = sessionIdVariants(sessionId)
  const seen = new Set()
  for (const task of tasks) {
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
      // Only that explicit confirmation counts. An undefined, null, `{ deleted:
      // false }` or otherwise unknown answer is reported as unconfirmed, so
      // "attempted" never becomes "deleted".
      if (result && typeof result === 'object' && result.deleted === true) {
        report.deleted += 1
      } else if (result && typeof result === 'object' && result.code === 'schedule_not_found') {
        report.skipped.push({ id: task.id, reason: 'not-found' })
      } else {
        report.failed.push({
          id: task.id,
          stage: 'delete',
          error: result && typeof result === 'object' && typeof result.code === 'string' ? result.code : 'delete-unconfirmed',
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
 * @param [options.limit] maximum number of child sessions this run may touch.
 *   It is enforced HERE, while building the child list — not only in the
 *   recursive orchestrator, where `visited.size` is always one for the root and
 *   would never stop the flat descendant list. Children beyond the limit are
 *   itemised as `cascade-limit` failures so the parent cannot report `complete`.
 *
 * @returns `{ available, found, attempted, deleted, truncated, failed, skipped }`
 *   — descendants found, children actually attempted, child sessions actually
 *   removed, and one entry per item that could not be removed or was
 *   deliberately skipped. `corrupt` and `unavailable` diagnostics describe a
 *   branch whose descendants could not be enumerated: they are failures, never
 *   proof that the branch has no descendants. Only `unsupported` (an unknown
 *   child mode whose catalog was still traversed) is a skip.
 */
async function cleanupSubagents(ctx, sessionId, deleteChild, options = {}) {
  const report = emptyCascadeReport()
  let subagents
  try {
    subagents = ctx.get('subagents')
  } catch (error) {
    report.failed.push({ id: null, stage: 'service', error: errorCode(error) })
    return report
  }
  if (!subagents || typeof subagents.listDescendants !== 'function') return report
  report.available = true
  const requestedLimit = Number.isFinite(options.limit) && options.limit >= 0
    ? Math.floor(options.limit)
    : MAX_CASCADE_CHILDREN
  const limit = Math.min(requestedLimit, MAX_CASCADE_CHILDREN)

  let descendants
  try {
    descendants = await subagents.listDescendants(sessionId)
  } catch (error) {
    report.failed.push({ id: null, stage: 'list-descendants', error: errorCode(error) })
    return report
  }
  if (!Array.isArray(descendants)) {
    report.failed.push({ id: null, stage: 'list-descendants', error: 'descendants-shape-invalid' })
    return report
  }

  const children = []
  const seen = new Set()
  for (const entry of descendants) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '') {
      report.failed.push({ id: null, stage: 'list-descendants', error: 'invalid-descendant' })
      continue
    }
    const seenKey = canonicalSessionKey(entry.id) || entry.id
    if (seen.has(seenKey)) {
      report.skipped.push({ id: entry.id, reason: 'duplicate' })
      continue
    }
    seen.add(seenKey)
    // A diagnostic names a branch the traversal could not descend into. For
    // corrupt/unavailable sessions its descendants are unknown, so skipping it
    // would let a parent with a partially cleaned subtree still say complete.
    if (entry.kind === 'diagnostic') {
      const reason = typeof entry.reason === 'string' ? entry.reason : 'unknown'
      if (reason === 'unsupported') {
        report.skipped.push({ id: entry.id, reason: 'diagnostic-unsupported' })
      } else {
        report.failed.push({ id: entry.id, stage: 'diagnostic', error: `diagnostic-${reason}` })
      }
      continue
    }
    if (entry.kind !== 'child') {
      const kind = typeof entry.kind === 'string' ? entry.kind : 'missing'
      report.failed.push({ id: entry.id, stage: 'list-descendants', error: `unsupported-kind-${kind}` })
      continue
    }
    report.found += 1
    if (children.length >= limit) {
      report.truncated = true
      report.failed.push({ id: entry.id, stage: 'cascade-limit', error: 'cascade-limit' })
      continue
    }
    children.push(entry.id)
  }
  report.attempted = children.length

  for (const id of children) {
    if (typeof subagents.interrupt === 'function') {
      try {
        const res = subagents.interrupt(id, { kind: 'user' })
        if (res && typeof res.catch === 'function') res.catch(() => {})
      } catch { /* already settled */ }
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
