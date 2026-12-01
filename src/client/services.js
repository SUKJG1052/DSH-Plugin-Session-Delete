/**
 * Client services the entries depend on.
 *
 *   sessions     — per-session list store (titles, running flags, refresh)
 *   uiWorkspace  — current selection (`mainReference`) and navigation
 *                  (`openSession` / `clearMain`)
 *
 * Both may be absent at apply time (minimal compositions, deferred service
 * graph), so each is grabbed eagerly and refreshed by a deferred inject; the
 * components read through these getters, never through a captured variable.
 */

let sessions = null
let uiWorkspace = null

export function sessionsService() {
  return sessions
}

export function uiWorkspaceService() {
  return uiWorkspace
}

/** Adopt both services now when present, and again whenever they appear. */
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
}

export function normalizeTitle(title) {
  return String(title || '').trim().replace(/\s+/g, ' ')
}

/** '标题 (1)' → '标题' (the display suffix a forked session carries). */
export function stripForkSuffix(title) {
  return normalizeTitle(title).replace(/\s*\(\d+\)\s*$/, '')
}

/**
 * Resolve the target session from the client's authoritative list store. The
 * header entry dispatches by id; a title-only dispatch matches exact →
 * fork-suffix-stripped → contains. A store miss returns null and lets the
 * caller fall back to the host list endpoint.
 */
export function resolveTargetFromStore(detail) {
  const sessionId = detail.sessionId || null
  const title = detail.title || null
  const running = detail.running === true
  if (sessionId) return { sessionId, title, running, notFound: false }
  const want = normalizeTitle(title)
  if (!want) return null
  const wantBase = stripForkSuffix(want)
  const service = sessions
  if (!service || !service.list) return null
  try {
    const snapshot = service.list.getSnapshot()
    const byId = snapshot && snapshot.byId ? snapshot.byId : {}
    const ids = Object.keys(byId)
    for (const id of ids) {
      const session = byId[id]
      if (session && normalizeTitle(session.title) === want) {
        return { sessionId: id, title: session.title, running: session.running === true, notFound: false }
      }
    }
    if (wantBase) {
      for (const id of ids) {
        const session = byId[id]
        if (session && stripForkSuffix(session.title) === wantBase) {
          return { sessionId: id, title: session.title, running: session.running === true, notFound: false }
        }
      }
    }
    let best = null
    for (const id of ids) {
      const session = byId[id]
      if (!session || !session.title) continue
      const candidate = normalizeTitle(session.title)
      if (candidate && (candidate.indexOf(want) >= 0 || want.indexOf(candidate) >= 0)) {
        best = { sessionId: id, title: session.title, running: session.running === true, notFound: false }
      }
    }
    if (best) return best
  } catch {
    /* store unavailable: let the caller fall back */
  }
  return null
}
