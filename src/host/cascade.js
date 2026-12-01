/**
 * Cascade cleanup: a session's subagent tree and the scheduled tasks that target
 * it.
 *
 * Both services are optional and both are read defensively — a profile without
 * `dsh-subagent` / `dsh-schedule` reports 0 instead of failing the delete. Child
 * sessions are deleted through the same core path as the parent (passed in as
 * `deleteChild`), so their logs, projection rows, workspace accounting and
 * residue go away exactly like the parent's; the caller's visited set stops the
 * recursion from ever looping.
 */
import { sessionIdVariants } from './util.js'

/** Delete every scheduled task that names this session (it would fire into nothing). */
export async function cleanupSchedules(ctx, sessionId) {
  const schedule = ctx.get('schedule')
  if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') return 0
  const variants = sessionIdVariants(sessionId)
  let tasks = []
  try {
    tasks = await schedule.catalog()
  } catch {
    return 0
  }
  let removed = 0
  for (const task of tasks || []) {
    if (!task || typeof task.id !== 'string') continue
    const named = [
      task.target && typeof task.target.sessionId === 'string' ? task.target.sessionId : null,
      ...(Array.isArray(task.involvedSessionIds) ? task.involvedSessionIds : []),
    ].filter((value) => typeof value === 'string')
    if (!named.some((value) => variants.includes(value))) continue
    try {
      await schedule.edit({ id: task.id, action: 'delete' })
      removed += 1
    } catch {
      /* count only what actually went away */
    }
  }
  return removed
}

/**
 * Delete this session's subagent subtree.
 *
 * @returns `{ subagents, childSessions }` — how many descendants were found and
 *   how many child sessions were actually removed.
 */
export async function cleanupSubagents(ctx, sessionId, deleteChild) {
  const report = { subagents: 0, childSessions: 0 }
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function') return report

  let descendants = []
  try {
    descendants = await subagents.listDescendants(sessionId)
  } catch {
    return report
  }

  const children = []
  for (const entry of descendants || []) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '') continue
    // Diagnostics are not sessions; they carry no log of their own.
    if (entry.kind === 'diagnostic') continue
    children.push(entry.id)
  }
  report.subagents = children.length

  for (const id of children) {
    if (typeof subagents.interrupt === 'function') {
      try { subagents.interrupt(id, { kind: 'user' }) } catch { /* already settled */ }
    }
  }

  if (typeof deleteChild === 'function') {
    for (const id of children) {
      try {
        await deleteChild(id)
        report.childSessions += 1
      } catch {
        /* the count reports what really happened */
      }
    }
  }
  return report
}
