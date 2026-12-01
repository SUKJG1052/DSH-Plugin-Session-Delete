/**
 * Per-session browser state.
 *
 * Deleting a session on the host cannot reach the shell's localStorage, so the
 * client half removes it here:
 *   dsh.conversation.session-<id>          composer draft (core UI)
 *   dsh.sidebar-right.v1.session-<id>      right sidebar state (better-sidebar)
 *   dsh.user-questions.drafts.v1.session-<id>  pending question drafts
 *   dsh-sidebar:v1:session-<id>            bottom workbench layout (colon namespace)
 *   dsh.genui.interaction                  JSON map keyed by "f:session-<id>:dom:…"
 *
 * The sweep matches ANY key that ends in `session-<id>`, so a per-session key
 * from another plugin is covered without listing its namespace. Matching is
 * suffix-anchored on purpose: a raw substring match is destructive for short or
 * custom ids (deleting session "1" once wiped every unrelated key containing "1").
 */
import { API_LIST } from './api.js'

const LS_SESSION_KEY_RE = /^(?:.*[.:])?session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const GENUI_KEY = 'dsh.genui.interaction'
const CURRENT_SESSION_KEY = 'dsh.sessions.current'
const SESSION_ID_IN_TEXT_RE = /session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

export function localStorageOrNull() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
  } catch {
    return null
  }
}

export function bareSessionId(value) {
  return String(value || '').replace(/^session-/, '')
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Match ONE session by name, for every id shape the host accepts (UUIDs,
 * counter ids, custom ids). Keys always END with the name; values may embed the
 * `session-<id>` token, which stops at the id boundary.
 */
function sessionIdMatcher(bare) {
  const suffix = 'session-' + String(bare).toLowerCase()
  const token = new RegExp('session-' + escapeRegExp(bare) + '(?![0-9a-z_-])', 'i')
  return {
    key: (key) => typeof key === 'string' && key.toLowerCase().endsWith(suffix),
    value: (text) => typeof text === 'string' && token.test(text),
  }
}

function listStorageKeys(store) {
  const keys = []
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index)
      if (typeof key === 'string') keys.push(key)
    }
  } catch {
    /* storage unavailable: nothing to list */
  }
  return keys
}

/** Drop every localStorage entry naming one session; returns the removed key count. */
export function clearClientSessionState(rawSessionId) {
  const store = localStorageOrNull()
  const bare = bareSessionId(rawSessionId)
  if (!store || !bare) return 0
  const match = sessionIdMatcher(bare)
  let removed = 0
  for (const key of listStorageKeys(store)) {
    if (match.key(key)) {
      try { store.removeItem(key); removed += 1 } catch { /* keep going */ }
    }
  }
  try {
    const raw = store.getItem(GENUI_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      let changed = false
      if (Array.isArray(parsed.order)) {
        const order = parsed.order.filter((entry) => !match.value(entry))
        if (order.length !== parsed.order.length) { parsed.order = order; changed = true }
      }
      for (const key of Object.keys(parsed)) {
        if (key !== 'order' && match.value(key)) { delete parsed[key]; changed = true }
      }
      if (changed) store.setItem(GENUI_KEY, JSON.stringify(parsed))
    }
  } catch {
    /* malformed or foreign value: leave it */
  }
  try {
    const current = store.getItem(CURRENT_SESSION_KEY)
    if (current && match.value(current)) { store.removeItem(CURRENT_SESSION_KEY); removed += 1 }
  } catch {
    /* ignore */
  }
  return removed
}

/**
 * Remove per-session entries whose session is no longer in the live list.
 * `sessions` is the host payload (each item has `sessionId`); an empty list is
 * never read as "everything is gone".
 */
export function sweepStaleClientState(sessions) {
  const store = localStorageOrNull()
  if (!store || !Array.isArray(sessions) || sessions.length === 0) return 0
  const live = {}
  for (const item of sessions) {
    if (item && typeof item.sessionId === 'string') live[bareSessionId(item.sessionId)] = true
  }
  let removed = 0
  for (const key of listStorageKeys(store)) {
    const match = LS_SESSION_KEY_RE.exec(key)
    if (match && !live[match[1]]) {
      try { store.removeItem(key); removed += 1 } catch { /* keep going */ }
    }
  }
  try {
    const raw = store.getItem(GENUI_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      let changed = false
      const keep = (entry) => {
        if (typeof entry !== 'string') return true
        const match = SESSION_ID_IN_TEXT_RE.exec(entry)
        return !match || !!live[match[1]]
      }
      if (Array.isArray(parsed.order)) {
        const order = parsed.order.filter(keep)
        if (order.length !== parsed.order.length) { parsed.order = order; changed = true }
      }
      for (const key of Object.keys(parsed)) {
        if (key === 'order') continue
        if (!keep(key)) { delete parsed[key]; changed = true }
      }
      if (changed) store.setItem(GENUI_KEY, JSON.stringify(parsed))
    }
  } catch {
    /* malformed value: leave it */
  }
  try {
    const current = store.getItem(CURRENT_SESSION_KEY)
    if (current) {
      const match = SESSION_ID_IN_TEXT_RE.exec(current)
      if (match && !live[match[1]]) { store.removeItem(CURRENT_SESSION_KEY); removed += 1 }
    }
  } catch {
    /* ignore */
  }
  return removed
}

/**
 * One delayed sweep per page load (never blocks the UI). A failed host call
 * leaves client state untouched — deletion of drafts is only based on an
 * authoritative, non-empty session list.
 */
export function scheduleStaleClientStateSweep() {
  if (typeof setTimeout !== 'function') return
  setTimeout(() => {
    try {
      Promise.resolve(fetch(API_LIST))
        .then((response) => (response && response.ok ? response.json() : null))
        .then((data) => {
          if (data && data.ok && Array.isArray(data.sessions)) sweepStaleClientState(data.sessions)
        })
        .catch(() => { /* host unavailable: keep client state */ })
    } catch {
      /* fetch unavailable */
    }
  }, 4000)
}
