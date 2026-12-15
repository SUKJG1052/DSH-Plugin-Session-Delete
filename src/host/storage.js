/**
 * Storage-state cleanup: projection cache rows and workspace accounting.
 */
import { errorCode, sessionIdVariants } from './core.js'

/**
 * Storage-state removal: the projection-cache row and the workspace accounting.
 *
 * The projection cache is not the grouping authority, so its row goes right after
 * the log. The workspace accounting IS the grouping authority — it is cleared
 * only after the log is confirmed gone, otherwise a half-deleted session could
 * fall out of its group into "Ungrouped".
 *
 * The registry keeps its own in-memory snapshot and writes that snapshot back on
 * every pin/archive, so the registry API is always preferred; the raw
 * storageDomain write stays as a fallback for profiles without it. Every read of
 * the registry is guarded: before it starts, its getters throw.
 */

/**
 * Read the projection-cache `sessions` table. `error` is non-null only when the
 * service exists but could not be read; an absent profile/domain is a fact.
 */
function projectionCache(ctx) {
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return { table: null, error: null }
  try {
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return { table: null, error: null }
    const table = domain.table('sessions')
    return { table: table || null, error: null }
  } catch (error) {
    return { table: null, error: errorCode(error) }
  }
}

/** The projection-cache `sessions` table when it can delete, otherwise `null`. */
function projectionTable(ctx) {
  const { table } = projectionCache(ctx)
  return table && typeof table.delete === 'function' ? table : null
}

/**
 * Whether the projection cache still holds a row for this session.
 *
 * @returns `true` / `false`, or `null` when a table exists but cannot be read
 *   (unknown, never "absent"). A profile without the domain has no rows, so the
 *   answer is a fact rather than an assumption.
 */
async function projectionRowExists(ctx, sessionId) {
  const { table, error } = projectionCache(ctx)
  if (error) return null
  if (!table) return false
  if (typeof table.get !== 'function') return null
  try {
    for (const variant of sessionIdVariants(sessionId)) {
      if (table.get(variant) !== undefined) return true
    }
    return false
  } catch {
    return null
  }
}

/**
 * Remove the session's projection-cache row and verify every successful delete.
 *
 * @returns `{ removed, status, failures }` where `status` is one of
 *   `removed`, `absent`, `failed`, `partial` or `unknown`. A rejection and a
 *   resolved-but-no-op delete are both failures, never "absent".
 */
async function removeProjectionRows(ctx, sessionId) {
  const { table, error } = projectionCache(ctx)
  if (error) return { removed: false, status: 'unknown', failures: [{ id: sessionId, error }] }
  if (!table) return { removed: false, status: 'absent', failures: [] }
  if (typeof table.delete !== 'function') {
    return { removed: false, status: 'unknown', failures: [{ id: sessionId, error: 'delete-unavailable' }] }
  }
  let removed = false
  const failures = []
  for (const variant of sessionIdVariants(sessionId)) {
    if (typeof table.get === 'function') {
      let exists
      try {
        exists = table.get(variant) !== undefined
      } catch (readError) {
        failures.push({ id: variant, error: errorCode(readError) })
        continue
      }
      if (!exists) continue
    }
    try {
      await table.delete(variant)
    } catch (deleteError) {
      failures.push({ id: variant, error: errorCode(deleteError) })
      continue
    }
    if (typeof table.get === 'function') {
      try {
        if (table.get(variant) !== undefined) {
          failures.push({ id: variant, error: 'row-still-present' })
          continue
        }
      } catch (verifyError) {
        failures.push({ id: variant, error: errorCode(verifyError) })
        continue
      }
    }
    removed = true
  }
  const status = failures.length > 0 ? (removed ? 'partial' : 'failed') : (removed ? 'removed' : 'absent')
  return { removed, status, failures }
}

const asStrings = (value) => (Array.isArray(value) ? value.map(String) : [])

/** Guarded read of the registry's global pin set (it throws before startup). */
function pinnedSet(registry) {
  try {
    return asStrings(registry.pinnedSessionIds)
  } catch {
    return []
  }
}

/** Guarded read of the registry's global archive set (it throws before startup). */
function archivedSet(registry) {
  try {
    return asStrings(registry.archivedSessionIds)
  } catch {
    return []
  }
}

/** Guarded read of the registry's workspace list (it throws before startup). */
function workspaceList(registry) {
  try {
    return typeof registry.list === 'function' ? registry.list() || [] : []
  } catch {
    return []
  }
}

function detachedEverywhere(list, variants) {
  for (const workspace of list || []) {
    let ids = []
    try {
      ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map(String) : []
    } catch {
      continue
    }
    if (variants.some((variant) => ids.includes(variant))) return false
  }
  return true
}

/**
 * Clear the session from its workspace accounting (ownership, pin and archive
 * sets). Returns whether anything actually changed — `unpinSession` on an absent
 * id is a silent no-op, so every step is verified against the registry state
 * instead of being assumed.
 */
async function cleanupWorkspaceAccounting(ctx, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const registry = ctx.get('workspaceRegistry')
  let removed = false

  if (registry) {
    // 1. Workspace ownership: detach the session from every workspace that lists it.
    const before = workspaceList(registry)
    for (const workspace of before) {
      if (!workspace || typeof workspace.detachSession !== 'function') continue
      let ids = []
      try {
        ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : []
      } catch {
        continue
      }
      for (const variant of variants) {
        if (!ids.includes(variant)) continue
        try {
          await workspace.detachSession(variant)
        } catch {
          /* the post-check below reports the real outcome */
        }
      }
    }
    if (!detachedEverywhere(before, variants)) removed = true

    // 2. Global pin / archive sets: verify by re-reading, not by "no throw".
    const pinnedBefore = pinnedSet(registry)
    const archivedBefore = archivedSet(registry)
    for (const variant of variants) {
      if (pinnedBefore.includes(variant) && typeof registry.unpinSession === 'function') {
        try { await registry.unpinSession(variant) } catch { /* post-check */ }
      }
      if (archivedBefore.includes(variant) && typeof registry.unarchiveSession === 'function') {
        try { await registry.unarchiveSession(variant) } catch { /* post-check */ }
      }
    }
    const pinnedAfter = pinnedSet(registry)
    const archivedAfter = archivedSet(registry)
    if (variants.some((variant) => pinnedBefore.includes(variant) && !pinnedAfter.includes(variant))) removed = true
    if (variants.some((variant) => archivedBefore.includes(variant) && !archivedAfter.includes(variant))) removed = true
    if (detachedEverywhere(workspaceList(registry), variants) && !detachedEverywhere(before, variants)) removed = true
  }

  // 3. Raw fallback for profiles without the registry service (or when nothing
  //    above registered a change): write the accounting rows directly.
  const storageDomain = ctx.get('storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return removed
  let domain
  try {
    domain = storageDomain.get('workspace')
  } catch {
    return removed
  }
  try {
    if (domain && typeof domain.table === 'function') {
      const table = domain.table('workspaces')
      if (table && typeof table.entries === 'function') {
        for (const [workspaceId, record] of table.entries()) {
          const ids = record && Array.isArray(record.sessionIds) ? record.sessionIds : null
          if (!ids) continue
          const ghosts = ids.filter((id) => variants.includes(id))
          if (ghosts.length === 0) continue
          await table.put(workspaceId, { ...record, sessionIds: ids.filter((id) => !variants.includes(id)) })
          removed = true
        }
      }
    }
  } catch {
    /* accounting is best-effort at this point */
  }
  try {
    const globalHandle = domain && domain.global
    if (globalHandle && typeof globalHandle.get === 'function' && typeof globalHandle.set === 'function') {
      const state = globalHandle.get()
      if (state && typeof state === 'object') {
        const next = { ...state }
        let changed = false
        if (Array.isArray(state.archivedSessionIds)) {
          const kept = state.archivedSessionIds.filter((id) => !variants.includes(id))
          if (kept.length !== state.archivedSessionIds.length) { next.archivedSessionIds = kept; changed = true }
        }
        if (Array.isArray(state.pinnedSessionIds)) {
          const kept = state.pinnedSessionIds.filter((id) => !variants.includes(id))
          if (kept.length !== state.pinnedSessionIds.length) { next.pinnedSessionIds = kept; changed = true }
        }
        if (changed) {
          await globalHandle.set(next)
          removed = true
        }
      }
    }
  } catch {
    /* accounting is best-effort at this point */
  }
  return removed
}

export { projectionTable }
export { projectionCache }
export { projectionRowExists }
export { removeProjectionRows }
export { asStrings }
export { cleanupWorkspaceAccounting }
