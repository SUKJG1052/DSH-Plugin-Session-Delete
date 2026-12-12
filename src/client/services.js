/**
 * Client services the entries depend on, plus target resolution.
 *
 *   sessions     — per-session list store (titles, running flags, retainedBy, refresh)
 *   uiWorkspace  — navigation (`openSession` / `startSession`)
 *   workspaces   — archive status (`archivedSessionIds`) for safe fallback selection
 *   contextMenus — structured session / sessionHeader context menus + notify toast
 *
 * Every service may be absent at apply time (minimal compositions, deferred
 * service graph), so each is grabbed eagerly and refreshed by a deferred inject;
 * components read through these getters, never through a captured variable.
 *
 * Target resolution never guesses. A title is a display label, not an identity:
 * it is only accepted when exactly ONE session matches, and several matches
 * become an explicit choice instead of an automatic pick.
 */

let sessions = null
let uiWorkspace = null
let workspaces = null
let contextMenus = null

/**
 * Read one optional service without assuming the current context declared it.
 *
 * In DSH 0.3 a provided service is a plain `ctx.provide()` entry, so a bare
 * `ctx.<name>` property read throws `cannot get property "<name>" without
 * inject` unless that name is in this plugin's `inject` declaration. `ctx.get()`
 * is the documented inject-free reader; the property read stays only as a
 * guarded fallback for older shells.
 */
export function serviceValue(ctx, name) {
  if (!ctx) return null
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch {
    /* fall through to the guarded property read */
  }
  try {
    const value = ctx[name]
    if (value !== undefined && value !== null) return value
  } catch {
    /* 0.3 rejects a service property read without a matching inject */
  }
  return null
}

export function sessionsService() {
  return sessions
}

export function uiWorkspaceService() {
  return uiWorkspace
}

export function workspacesService() {
  return workspaces
}

export function contextMenusService() {
  return contextMenus
}

/** Adopt optional services now when present, and again whenever they appear. */
export function adoptServices(ctx) {
  sessions = serviceValue(ctx, 'sessions')
  if (!sessions) {
    ctx.inject(['sessions'], (scope) => {
      sessions = serviceValue(scope, 'sessions')
    })
  }
  uiWorkspace = serviceValue(ctx, 'uiWorkspace')
  if (!uiWorkspace) {
    ctx.inject(['uiWorkspace'], (scope) => {
      uiWorkspace = serviceValue(scope, 'uiWorkspace')
    })
  }
  workspaces = serviceValue(ctx, 'workspaces')
  if (!workspaces) {
    ctx.inject(['workspaces'], (scope) => {
      workspaces = serviceValue(scope, 'workspaces')
    })
  }
  contextMenus = serviceValue(ctx, 'contextMenus')
  if (!contextMenus) {
    ctx.inject(['contextMenus'], (scope) => {
      contextMenus = serviceValue(scope, 'contextMenus')
    })
  }
}

export function normalizeTitle(title) {
  return String(title || '').trim().replace(/\s+/g, ' ')
}

/** '标题 (1)' → '标题' (the display suffix a forked session carries). */
export function stripForkSuffix(title) {
  return normalizeTitle(title).replace(/\s*\(\d+\)\s*$/, '')
}

const UNSAFE_ID_CHARS = /[\\/:*?"<>|\u0000-\u001f]/

/**
 * The id the host would accept as ONE path segment (same rules as the host).
 * Anything else is never sent: a malformed target can only fail server-side.
 */
export function validSessionId(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > 200) return null
  if (id === '.' || id === '..') return null
  if (UNSAFE_ID_CHARS.test(id)) return null
  if (id.endsWith('.') || id.endsWith(' ')) return null
  return id
}

function summaryRunning(summary) {
  return Boolean(summary && summary.running === true)
}

function summaryTitle(summary) {
  if (!summary) return null
  return summary.title || summary.displayTitle || null
}

function candidateOf(id, summary) {
  return { sessionId: id, title: summaryTitle(summary), running: summaryRunning(summary) }
}

/**
 * Collect title matches in three buckets — exact, fork-stripped exact, and
 * substring — so the caller can take the tightest bucket that has any match.
 * Every id appears at most once.
 */
export function titleCandidates(byId, want) {
  const buckets = { exact: [], base: [], partial: [] }
  const title = normalizeTitle(want)
  if (!title) return buckets
  const wantBase = stripForkSuffix(title)
  const seen = new Set()
  for (const id of Object.keys(byId || {})) {
    if (typeof id !== 'string' || id === '') continue
    if (seen.has(id)) continue
    const summary = byId[id]
    const normalized = normalizeTitle(summaryTitle(summary))
    if (!normalized) continue
    if (normalized === title) {
      seen.add(id)
      buckets.exact.push(candidateOf(id, summary))
      continue
    }
    if (wantBase && stripForkSuffix(normalized) === wantBase) {
      seen.add(id)
      buckets.base.push(candidateOf(id, summary))
      continue
    }
    if (normalized.indexOf(title) >= 0 || title.indexOf(normalized) >= 0) {
      seen.add(id)
      buckets.partial.push(candidateOf(id, summary))
    }
  }
  return buckets
}

/** The tightest non-empty bucket, or `[]` when nothing matches. */
export function pickCandidates(buckets) {
  if (buckets.exact.length > 0) return buckets.exact
  if (buckets.base.length > 0) return buckets.base
  return buckets.partial
}

/**
 * Determine whether `sessionId` is currently displayed in the main view using
 * public `retainedBy.mainView > 0` on `sessions.list`, falling back to
 * `snapshot.current` only on older mock/test stores.
 */
export function isMainSession(sessionId, snapshot, workspace) {
  if (!sessionId) return false
  try {
    const byId = snapshot && snapshot.byId ? snapshot.byId : null
    const summary = byId ? byId[sessionId] : null
    if (summary && summary.retainedBy && typeof summary.retainedBy.mainView === 'number') {
      return summary.retainedBy.mainView > 0
    }
    if (byId) {
      const anyMainView = Object.values(byId).some(
        (item) => item && item.retainedBy && typeof item.retainedBy.mainView === 'number' && item.retainedBy.mainView > 0,
      )
      if (anyMainView) return false
    }
    if (snapshot && snapshot.current !== undefined) return snapshot.current === sessionId
    if (workspace && workspace.mainReference && workspace.mainReference.sessionId !== undefined) {
      return workspace.mainReference.sessionId === sessionId
    }
  } catch {
    /* ignore */
  }
  return false
}

/**
 * Pick the next navigable ordinary session after deleting `deletedId` (skipping
 * `deletedId`, archived sessions, and subagent child sessions).
 */
export function pickNextSessionId(deletedId, snapshot, archivedIds) {
  if (!snapshot || !Array.isArray(snapshot.ids)) return null
  const byId = snapshot.byId || {}
  const archived = new Set(Array.isArray(archivedIds) ? archivedIds : [])
  const variants = new Set([deletedId, String(deletedId).replace(/^session-/, ''), `session-${String(deletedId).replace(/^session-/, '')}`])
  for (const id of snapshot.ids) {
    if (!id || variants.has(id) || archived.has(id)) continue
    const summary = byId[id]
    if (summary && summary.origin === 'subagent') continue
    return id
  }
  return null
}

/**
 * Resolve the delete target from an entry-point event.
 *
 * @param detail `{sessionId, title, running}` — the id is authoritative when
 *   present; the title is only a display label and a legacy fallback.
 * @returns `null` when the event carries nothing usable, otherwise
 *   `{ status, sessionId, title, running, candidates }` where `status` is
 *   `'resolved'` (exactly one session), `'ambiguous'` (several matches, the user
 *   must choose), `'not-found'` (no match) or `'unknown'` (the store has not
 *   loaded yet, so the host list decides).
 */
export function resolveTargetFromStore(detail) {
  const input = detail || {}
  const rawId = validSessionId(input.sessionId)
  const title = input.title || null
  const service = sessions
  let snapshot = null
  try {
    if (service && service.list && typeof service.list.getSnapshot === 'function') {
      snapshot = service.list.getSnapshot()
    }
  } catch {
    snapshot = null
  }
  const byId = snapshot && snapshot.byId ? snapshot.byId : {}

  if (rawId) {
    const summary = byId[rawId]
    return {
      status: 'resolved',
      // The entry point had the live session in hand: the id is authoritative,
      // and the list snapshot may legitimately lag behind it.
      explicit: true,
      sessionId: rawId,
      title: title || summaryTitle(summary),
      running: input.running === true || summaryRunning(summary),
      candidates: [],
    }
  }

  const want = normalizeTitle(title)
  if (!want) return null
  if (!snapshot) return { status: 'unknown', explicit: false, sessionId: null, title: want, running: false, candidates: [] }

  const candidates = pickCandidates(titleCandidates(byId, want))
  if (candidates.length === 0) {
    return { status: 'not-found', explicit: false, sessionId: null, title: want, running: false, candidates: [] }
  }
  if (candidates.length === 1) {
    return {
      status: 'resolved',
      explicit: false,
      sessionId: candidates[0].sessionId,
      title: candidates[0].title,
      running: candidates[0].running,
      candidates: [],
    }
  }
  return { status: 'ambiguous', explicit: false, sessionId: null, title: want, running: false, candidates }
}
