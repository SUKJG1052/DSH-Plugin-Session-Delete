/**
 * Storage-state cleanup: projection cache rows and workspace accounting.
 */
import { errorCode, sessionIdVariants } from './core.js'
import { setImmediate as tickImmediate } from 'node:timers/promises'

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
  try {
    const storageDomain = ctx.get('storageDomain')
    if (!storageDomain || typeof storageDomain.get !== 'function') return { table: null, error: null }
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return { table: null, error: null }
    const table = domain.table('sessions')
    return { table: table || null, error: null }
  } catch (error) {
    return { table: null, error: errorCode(error) }
  }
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
      if ((await table.get(variant)) !== undefined) return true
    }
    return false
  } catch {
    return null
  }
}

/** How many delete/verify slots one row gets before the result is a failure. */
const PROJECTION_DELETE_ROUNDS = 3

/**
 * Delete one projection row and prove it is absent after the delete's queue
 * slot. DSH's `KvTable` serializes writes on one per-domain chain and decides
 * delete existence AT ITS SLOT, so a `get` taken before queueing is not
 * evidence: the projection cache queues its final `put` from `session/disposed`
 * asynchronously and `put` updates memory only after durability.
 *
 * Deliberately no pre-delete `get` skip: an unconditional delete queues behind
 * every earlier `put` for the same key. The loop keeps queueing delete slots
 * even after `get` first reports absent, so a checkpoint put that lands behind
 * one of our deletes is awaited and removed by the next slot. Only the final
 * `get`, after the last delete has resolved, decides success or failure.
 *
 * @returns `{ removed, failure }` — `removed` is true only when at least one
 *   row existed and the final read proves it gone; `failure` is
 *   `{ id, error } | null`.
 */
async function deleteProjectionRowVerified(table, key, { rounds = PROJECTION_DELETE_ROUNDS } = {}) {
  if (typeof table.delete !== 'function') {
    return { removed: false, failure: { id: key, error: 'delete-unavailable' } }
  }
  if (typeof table.get !== 'function') {
    return { removed: false, failure: { id: key, error: 'get-unavailable' } }
  }
  const slotCount = Number.isFinite(rounds) && rounds >= 1 ? Math.floor(rounds) : PROJECTION_DELETE_ROUNDS
  let existed = false
  for (let round = 0; round < slotCount; round += 1) {
    let before
    try {
      before = await table.get(key)
    } catch (error) {
      return { removed: false, failure: { id: key, error: errorCode(error) } }
    }
    if (before !== undefined) existed = true
    let deleted
    try {
      deleted = await table.delete(key)
    } catch (error) {
      return { removed: false, failure: { id: key, error: errorCode(error) } }
    }
    if (deleted === true) existed = true
    // Give a late checkpoint continuation one event-loop turn to enqueue its
    // put behind this delete. The next round's delete will wait behind it.
    await tickImmediate()
  }
  let after
  try {
    after = await table.get(key)
  } catch (error) {
    return { removed: false, failure: { id: key, error: errorCode(error) } }
  }
  if (after !== undefined) return { removed: false, failure: { id: key, error: 'row-still-present' } }
  return { removed: existed, failure: null }
}

/**
 * Remove the session's projection-cache row and verify every successful delete.
 *
 * @returns `{ removed, status, failures }` where `status` is one of
 *   `removed`, `absent`, `failed`, `partial` or `unknown`. A rejection and a
 *   resolved-but-no-op delete are both failures, never "absent".
 */
async function removeProjectionRows(ctx, sessionId, options = {}) {
  const { table, error } = projectionCache(ctx)
  if (error) return { removed: false, status: 'unknown', failures: [{ id: sessionId, error }] }
  if (!table) return { removed: false, status: 'absent', failures: [] }
  let removed = false
  const failures = []
  for (const variant of sessionIdVariants(sessionId)) {
    const outcome = await deleteProjectionRowVerified(table, variant, options)
    if (outcome.removed) removed = true
    if (outcome.failure) failures.push(outcome.failure)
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

function countWorkspaceMemberships(list, variants) {
  let count = 0
  for (const workspace of list || []) {
    let ids = []
    try {
      ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map(String) : []
    } catch {
      continue
    }
    for (const variant of variants) {
      if (ids.includes(variant)) count += 1
    }
  }
  return count
}

/**
 * Clear the session from its workspace accounting (ownership, pin and archive
 * sets). Returns whether anything actually changed — `unpinSession` on an absent
 * id is a silent no-op, so every step is verified against the registry state
 * instead of being assumed.
 */
async function cleanupWorkspaceAccounting(ctx, sessionId) {
  const variants = sessionIdVariants(sessionId)
  let registry
  try { registry = ctx.get('workspaceRegistry') } catch { registry = null }
  let removed = false

  if (registry) {
    // 1. Workspace ownership: detach the session from every workspace that lists it.
    const before = workspaceList(registry)
    const membershipCountBefore = countWorkspaceMemberships(before, variants)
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
    if (membershipCountBefore > countWorkspaceMemberships(workspaceList(registry), variants)) removed = true

    // DSH 0.4.0-rc.1 WorkspaceRegistry keeps an in-memory `headers` index that
    // `detachSession()` does not clear; evict deleted ids after detach so
    // `sessionKnown()` stops treating them as present until restart.
    try {
      if (registry.headers instanceof Map) {
        for (const variant of variants) registry.headers.delete(variant)
      }
    } catch {
      /* private index is optional and best-effort */
    }
  }

  // 3. Raw fallback for profiles without the registry service (or when nothing
  //    above registered a change): write the accounting rows directly.
  let storageDomain
  try { storageDomain = ctx.get('storageDomain') } catch { return removed }
  if (!storageDomain || typeof storageDomain.get !== 'function') return removed
  let domain
  try {
    domain = storageDomain.get('workspace')
  } catch {
    return removed
  }
  const variantSet = new Set(variants)
  try {
    if (domain && typeof domain.table === 'function') {
      const table = domain.table('workspaces')
      if (table && typeof table.entries === 'function') {
        for (const [workspaceId, record] of table.entries()) {
          const ids = record && Array.isArray(record.sessionIds) ? record.sessionIds : null
          if (!ids) continue
          const kept = ids.filter((id) => !variantSet.has(String(id)))
          if (kept.length === ids.length) continue
          await table.put(workspaceId, { ...record, sessionIds: kept })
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
          const kept = state.archivedSessionIds.filter((id) => !variantSet.has(String(id)))
          if (kept.length !== state.archivedSessionIds.length) { next.archivedSessionIds = kept; changed = true }
        }
        if (Array.isArray(state.pinnedSessionIds)) {
          const kept = state.pinnedSessionIds.filter((id) => !variantSet.has(String(id)))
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

export { projectionCache }
export { projectionRowExists }
export { deleteProjectionRowVerified }
export { removeProjectionRows }
export { asStrings }
export { cleanupWorkspaceAccounting }
