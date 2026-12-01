/**
 * Client services the entries depend on.
 *
 *   sessions     — per-session list store (titles, running flags, retainedBy, refresh)
 *   uiWorkspace  — navigation (`openSession` / `startSession`)
 *   workspaces   — archive status (`archivedSessionIds`) for safe fallback selection
 *   contextMenus — structured session / sessionHeader context menus + notify toast
 *
 * Every service may be absent at apply time (minimal compositions, deferred
 * service graph), so each is grabbed eagerly and refreshed by a deferred inject;
 * components read through these getters, never through a captured variable.
 */

let sessions = null
let uiWorkspace = null
let workspaces = null
let contextMenus = null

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
  sessions = ctx.get('sessions') || null
  if (!sessions) {
    ctx.inject(['sessions'], (scope) => {
      sessions = scope.sessions
    })
  }
  uiWorkspace = ctx.get('uiWorkspace') || null
  if (!uiWorkspace) {
    ctx.inject(['uiWorkspace'], (scope) => {
      uiWorkspace = scope.uiWorkspace
    })
  }
  workspaces = ctx.get('workspaces') || null
  if (!workspaces) {
    ctx.inject(['workspaces'], (scope) => {
      workspaces = scope.workspaces
    })
  }
  contextMenus = ctx.get('contextMenus') || null
  if (!contextMenus) {
    ctx.inject(['contextMenus'], (scope) => {
      contextMenus = scope.contextMenus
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

function summaryRunning(summary) {
  return Boolean(summary && summary.running === true)
}

function summaryTitle(summary) {
  if (!summary) return null
  return summary.title || summary.displayTitle || null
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
 * Resolve the target session from the client's authoritative list store.
 * When `detail.sessionId` is supplied, enriches `title` and live `running`
 * state from `sessions.list` so sidebar/context-menu triggers never lose the
 * running-session warning.
 */
export function resolveTargetFromStore(detail) {
  const sessionId = detail.sessionId || null
  const title = detail.title || null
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

  if (sessionId) {
    const summary = byId[sessionId]
    return {
      sessionId,
      title: title || summaryTitle(summary),
      running: detail.running === true || summaryRunning(summary),
      notFound: false,
    }
  }

  const want = normalizeTitle(title)
  if (!want || !snapshot) return null
  const wantBase = stripForkSuffix(want)
  const ids = Object.keys(byId)
  for (const id of ids) {
    const session = byId[id]
    if (session && normalizeTitle(summaryTitle(session)) === want) {
      return { sessionId: id, title: summaryTitle(session), running: summaryRunning(session), notFound: false }
    }
  }
  if (wantBase) {
    for (const id of ids) {
      const session = byId[id]
      if (session && stripForkSuffix(summaryTitle(session)) === wantBase) {
        return { sessionId: id, title: summaryTitle(session), running: summaryRunning(session), notFound: false }
      }
    }
  }
  let best = null
  for (const id of ids) {
    const session = byId[id]
    const candText = summaryTitle(session)
    if (!candText) continue
    const candidate = normalizeTitle(candText)
    if (candidate && (candidate.indexOf(want) >= 0 || want.indexOf(candidate) >= 0)) {
      best = { sessionId: id, title: candText, running: summaryRunning(session), notFound: false }
    }
  }
  return best
}
