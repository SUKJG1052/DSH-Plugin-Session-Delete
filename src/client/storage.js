/**
 * Per-session browser state.
 *
 * Deleting a session on the host cannot reach the shell's localStorage, so the
 * client half removes it here:
 *   dsh.conversation.session-<id>              composer draft (core UI)
 *   dsh.conversation.<id>                      composer draft (raw UUID/id form)
 *   dsh.sidebar-right.v1.session-<id>          right sidebar state
 *   dsh.sidebar-right.v1.<id>                  right sidebar state (raw id form)
 *   dsh.user-questions.drafts.v1.session-<id>  pending question drafts
 *   dsh-sidebar:v1:session-<id>                bottom workbench layout
 *   dsh.schedule.taskTabs.v1.<id>              schedule task tab bindings
 *   dsh.genui.interaction                      JSON map keyed by "f:<id>:dom:…"
 *   dsh.sessions.current                       persisted main selection
 *
 * Both `clearClientSessionState` (targeted single-session delete) and
 * `sweepStaleClientState` (startup orphan sweep) support ALL session id shapes
 * (UUIDs, `session-N` counters, and custom ids). Known prefixes are matched
 * strictly after their prefix delimiter so unrelated keys are never touched.
 */
import { API_LIST } from './api.js'

const GENUI_KEY = 'dsh.genui.interaction'
const CURRENT_SESSION_KEY = 'dsh.sessions.current'

/** Known per-session key prefixes; the captured remainder is the raw or `session-` id. */
const KNOWN_SESSION_KEY_RE = /^(?:dsh\.conversation|dsh\.sidebar-right\.v1|dsh\.user-questions\.drafts\.v1|dsh\.schedule\.taskTabs\.v1|dsh-sidebar:v1)[.:](.+)$/i
/** Generic `session-<uuid>` fallback for unknown third-party plugins. */
const GENERIC_UUID_KEY_RE = /^(?:.*[.:])?session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
/** Extract a session id token from genui keys (`f:session-<id>:dom:…` or `f:<id>:dom:…`). */
const GENUI_SESSION_TOKEN_RE = /(?:^|:)(session-[^:]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::|$)/i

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

function idForms(rawSessionId) {
  const raw = String(rawSessionId || '').trim()
  const bare = bareSessionId(raw)
  const forms = new Set()
  if (raw) forms.add(raw.toLowerCase())
  if (bare) {
    forms.add(bare.toLowerCase())
    forms.add(`session-${bare}`.toLowerCase())
  }
  return forms
}

/**
 * Match ONE session by name, for every id shape the host accepts (UUIDs,
 * counter ids, custom ids). Keys match either a known prefix + exact id (bare
 * or `session-`) or any `.*[.:]session-<id>` suffix; values match bounded
 * `session-<id>` or raw `<id>` tokens in genui/selection records.
 */
function sessionIdMatcher(rawSessionId) {
  const bare = bareSessionId(rawSessionId)
  const forms = idForms(rawSessionId)
  const suffix = 'session-' + String(bare).toLowerCase()
  const token = new RegExp('(?:session-)?' + escapeRegExp(bare) + '(?![0-9a-z_-])', 'i')
  const prefixedToken = new RegExp('session-' + escapeRegExp(bare) + '(?![0-9a-z_-])', 'i')
  return {
    key: (key) => {
      if (typeof key !== 'string') return false
      const lower = key.toLowerCase()
      if (lower.endsWith(suffix)) {
        const prefixEnd = lower.length - suffix.length
        if (prefixEnd === 0 || lower[prefixEnd - 1] === '.' || lower[prefixEnd - 1] === ':') return true
      }
      const known = KNOWN_SESSION_KEY_RE.exec(key)
      return known ? forms.has(known[1].toLowerCase()) : false
    },
    genuiValue: (text) => typeof text === 'string' && (prefixedToken.test(text) || forms.has(text.toLowerCase()) || new RegExp('(?:^|:)(?:session-)?' + escapeRegExp(bare) + '(?::|$)', 'i').test(text)),
    selectionValue: (text) => typeof text === 'string' && token.test(text),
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

function extractKeySessionId(key) {
  const known = KNOWN_SESSION_KEY_RE.exec(key)
  if (known) return known[1]
  const generic = GENERIC_UUID_KEY_RE.exec(key)
  return generic ? generic[1] : null
}

/** Drop every localStorage entry naming one session; returns the removed key count. */
export function clearClientSessionState(rawSessionId) {
  const store = localStorageOrNull()
  const bare = bareSessionId(rawSessionId)
  if (!store || !bare) return 0
  const match = sessionIdMatcher(rawSessionId)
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
        const order = parsed.order.filter((entry) => !match.genuiValue(entry))
        if (order.length !== parsed.order.length) { parsed.order = order; changed = true }
      }
      for (const key of Object.keys(parsed)) {
        if (key !== 'order' && match.genuiValue(key)) { delete parsed[key]; changed = true }
      }
      if (changed) store.setItem(GENUI_KEY, JSON.stringify(parsed))
    }
  } catch {
    /* malformed or foreign value: leave it */
  }
  try {
    const current = store.getItem(CURRENT_SESSION_KEY)
    if (current) {
      let matchesCurrent = false
      try {
        const parsed = JSON.parse(current)
        if (parsed && typeof parsed === 'object') {
          matchesCurrent = idForms(rawSessionId).has(String(parsed.sessionId || '').toLowerCase())
            || Boolean(parsed.subagentAddress && idForms(rawSessionId).has(String(parsed.subagentAddress.childSessionId || '').toLowerCase()))
        }
      } catch {
        matchesCurrent = match.selectionValue(current)
      }
      if (matchesCurrent || match.selectionValue(current)) {
        store.removeItem(CURRENT_SESSION_KEY)
        removed += 1
      }
    }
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
  const live = new Set()
  for (const item of sessions) {
    if (!item || typeof item.sessionId !== 'string') continue
    for (const form of idForms(item.sessionId)) live.add(form)
  }
  const isLive = (candidate) => Boolean(candidate && live.has(String(candidate).toLowerCase()))

  let removed = 0
  for (const key of listStorageKeys(store)) {
    const extracted = extractKeySessionId(key)
    if (extracted && !isLive(extracted)) {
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
        const match = GENUI_SESSION_TOKEN_RE.exec(entry)
        return !match || isLive(match[1])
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
      let stale = false
      try {
        const parsed = JSON.parse(current)
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.sessionId === 'string' && parsed.sessionId && !isLive(parsed.sessionId)) stale = true
          if (parsed.subagentAddress && typeof parsed.subagentAddress.childSessionId === 'string'
            && !isLive(parsed.subagentAddress.childSessionId)) stale = true
        }
      } catch {
        const match = /^(?:session-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(current.trim())
        if (match && !isLive(match[1])) stale = true
      }
      if (stale) { store.removeItem(CURRENT_SESSION_KEY); removed += 1 }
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
