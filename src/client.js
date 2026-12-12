/**
 * dsh-plugin-session-delete — CLIENT half (bundle).
 *
 * GENERATED FILE — do not edit. Edit src/client/*.js and run
 *   node scripts/build-client.mjs
 *
 * DSH loads this file as one classic script ("client-modules" protocol): the
 * factory receives `require` (react, react-dom, @deepseek-ai/dsh-client-ui-primitives
 * …) and returns the plugin's exports (`apply`, `inject`). No JSX; no top-level
 * import — that is why the module sources are inlined here.
 */
window.__ModuleLoader__.load({
  id: '@sukjg1052/dsh-plugin-session-delete',
  factory: (require) => {
    'use strict'

    const __mods = Object.create(null)
    const __def = (name, run) => {
      const exports = {}
      run(exports)
      __mods[name] = exports
      return exports
    }

    // ---- src/client/api.js ---------------------------------------------------------
    __def('api', function (exports) {
  /**
   * HTTP endpoints the client half talks to.
   *
   * The host registers them through `connection.fetch.register` (DSH 0.2.2-rc.5
   * gateway), which serves everything under `/api/<namespace>.<method>`. Paths are
   * document-relative here on purpose: DSH mounts web apps at a document base
   * (including reverse-proxy subpaths), so `api/...` resolves against the shell
   * document base without leaking out of subpath mounts.
   */
  const API_LIST = 'api/chameleon.session.list'
  const API_DELETE = 'api/chameleon.session.delete'

  /**
   * In-page channel between the entry points and the single delete dialog: both
   * the header button and the context-menu / sidebar entries dispatch it, and the
   * `shell.overlay` occupant listens. Going through an event (instead of shared
   * state) keeps menu triggers from switching the active conversation when opening
   * the dialog.
   */
  const EVENT = 'chameleon:delete-session'
    Object.assign(exports, { API_LIST: API_LIST, API_DELETE: API_DELETE, EVENT: EVENT })
    })

    // ---- src/client/icons.js -------------------------------------------------------
    __def('icons', function (exports) {
  /**
   * Icon components.
   *
   * DSH 0.2.x renamed the primitives icon set (`…16` → `…Regular` / `…Medium`), so
   * the trash glyph is resolved through a fallback chain at load time; a runtime
   * that ships none of them still gets a working button because of the inline SVG
   * below. Never throw on an undefined icon — a missing glyph must not take the
   * whole slot down.
   */
  const React = require('react')
  const { IconTrashOutlineRegular, IconTrashOutlineMedium, IconTrashOutline16 } = require('@deepseek-ai/dsh-client-ui-primitives')

  const h = React.createElement

  function InlineTrashIcon({ size = 16 }) {
    return h('svg', {
      viewBox: '0 0 16 16',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
    },
      h('path', { d: 'M1.28149 3.88831H14.7187' }),
      h('path', { d: 'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833' }),
      h('path', { d: 'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831' }),
      h('path', { d: 'M6.44946 6.98926V11.1238' }),
      h('path', { d: 'M9.55054 6.98926V11.1238' })
    )
  }

  const TrashIcon = IconTrashOutlineRegular || IconTrashOutlineMedium || IconTrashOutline16 || InlineTrashIcon

  /** Wrapper for `contextMenu.icon` slot (receives `{ icon }` owner props). */
  function ContextMenuTrashIcon() {
    return h(TrashIcon, { size: 16 })
  }
    Object.assign(exports, { TrashIcon: TrashIcon, ContextMenuTrashIcon: ContextMenuTrashIcon })
    })

    // ---- src/client/locale.js ------------------------------------------------------
    __def('locale', function (exports) {
  /**
   * Copy + locale plumbing.
   *
   * The dictionaries are registered with the client `locale` service under our
   * namespace; slot entries declare `locale: NS` so the renderer hands each
   * component a live `t` seat. A composition without the service still renders:
   * `translate()` falls back to the dictionaries, chosen by browser language, and
   * `useLocaleRevision()` re-renders when the service arrives late or the user
   * switches language.
   */
  const React = require('react')

  const { useState, useEffect } = React

  const NS = 'session-delete'

  const zh = {
    'dialog.title': '删除会话',
    'dialog.cancel': '取消',
    'dialog.confirm': '删除',
    'dialog.confirming': '删除中…',
    'dialog.deleting': '正在删除…',
    'dialog.untitled': '未命名会话',
    'dialog.session': '会话：',
    'dialog.sessionId': '序列号：',
    'dialog.runningWarn': '⚠ 会话正在运行',
    'dialog.runningBadge': '运行中',
    'dialog.ack': '我已了解后果，确认删除',
    'dialog.ambiguousDesc': '找到多个同名或相似标题的会话，无法确定要删哪一个。请从下面选择具体会话（删除只针对选中的那一个）。',
    'dialog.notFoundDesc': '未能在会话列表中找到该会话（可能已被删除或列表尚未刷新），请刷新后重试。',
    'dialog.listUnavailable': '无法读取会话列表，暂时不能确定要删除哪一个会话。请刷新页面后重试。',
    'dialog.staleTarget': '目标会话已失效或已不在列表中，请关闭后重新选择。',
    'dialog.runningDesc': '该会话正在运行，删除会立即停止其任务（含关联子智能体与后台任务）并永久删除，正在进行的操作将中断且无法恢复。',
    'dialog.deleteDesc': '将永久删除该会话及其本地记录（会话日志、投影缓存、工作区记账、子智能体、定时任务，以及本机临时文件与不再被其它会话引用的附件）；此操作不可恢复。',
    'button.title': '删除会话',
    'button.titleRunning': '删除会话（运行中，删除将停止任务）',
    'menu.delete': '删除会话',
    'toast.deleted': '会话已永久删除',
    'toast.partial': '会话已删除，但部分子项未能清理（详情见删除结果）',
  }

  const en = {
    'dialog.title': 'Delete session',
    'dialog.cancel': 'Cancel',
    'dialog.confirm': 'Delete',
    'dialog.confirming': 'Deleting…',
    'dialog.deleting': 'Deleting…',
    'dialog.untitled': 'Untitled session',
    'dialog.session': 'Session: ',
    'dialog.sessionId': 'Session ID: ',
    'dialog.runningWarn': '⚠ Session is running',
    'dialog.runningBadge': 'running',
    'dialog.ack': 'I understand the consequences. Confirm deletion',
    'dialog.ambiguousDesc': 'Several sessions share this title (or a similar one), so the target is ambiguous. Choose the exact session below — only that one is deleted.',
    'dialog.notFoundDesc': 'Could not find this session in the session list (it may have been deleted or the list has not refreshed yet). Please refresh and try again.',
    'dialog.listUnavailable': 'The session list could not be read, so the target cannot be determined. Please refresh the page and try again.',
    'dialog.staleTarget': 'The target session is no longer valid or no longer listed. Close this dialog and choose it again.',
    'dialog.runningDesc': 'This session is running. Deleting it will stop its task (including subagents and background jobs) immediately and remove it permanently; any work in progress will be interrupted and cannot be recovered.',
    'dialog.deleteDesc': 'This will permanently delete the session and its local records (session log, projection cache, workspace accounting, subagents, scheduled tasks, temporary files and attachments no other session still references). This action cannot be undone.',
    'button.title': 'Delete session',
    'button.titleRunning': 'Delete session (running — deleting will stop the task)',
    'menu.delete': 'Delete session',
    'toast.deleted': 'Session permanently deleted',
    'toast.partial': 'Session deleted, but some items could not be cleaned up (see the delete report)',
  }

  /** Module-level handle to the client LocaleRuntime; refreshed by a deferred inject. */
  let service = null
  /** Translator bound to our namespace, rebuilt when the service instance changes. */
  let bound = null
  let boundFor = null

  function localeService() {
    return service
  }

  /** Register our dictionaries when the service exists; a no-op keeps the fallback live. */
  function adoptLocale(locale, ctx) {
    if (!locale) return
    service = locale
    bound = null
    boundFor = null
    try {
      if (typeof locale.register === 'function') {
        ctx.effect(() => locale.register(NS, { zh, en }))
      }
    } catch {
      /* namespace already registered: keep the existing copy */
    }
  }

  function fallbackLang() {
    if (typeof navigator === 'undefined') return 'zh'
    for (const tag of (navigator.languages || []).concat([navigator.language])) {
      const primary = String(tag || '').toLowerCase().split('-')[0]
      if (primary === 'zh' || primary === 'en') return primary
    }
    return 'zh'
  }

  /**
   * The namespace-bound translator (`locale.bind(ns)`), which is the current
   * LocaleRuntime shape. Older runtimes expose `translate(ns, key)` instead; both
   * are tried so neither a late service nor an older shell breaks the copy.
   */
  function boundTranslator() {
    if (!service) return null
    if (bound !== null && boundFor === service) return bound
    try {
      if (typeof service.bind === 'function') {
        const translator = service.bind(NS)
        if (typeof translator === 'function') {
          bound = translator
          boundFor = service
          return bound
        }
      }
    } catch {
      /* fall back to the two-argument form below */
    }
    return null
  }

  /** Resolve one key: bound translator → `translate(ns, key)` → built-in dict → key. */
  function translate(key, params) {
    const translator = boundTranslator()
    if (translator) {
      try {
        const text = translator(key, params)
        if (typeof text === 'string' && text !== key) return text
      } catch {
        /* fall through to the fallback chain */
      }
    }
    if (service && typeof service.translate === 'function') {
      const text = service.translate(NS, key)
      if (typeof text === 'string' && text !== key) return text
    }
    return (fallbackLang() === 'en' ? en : zh)[key] || key
  }

  /** Re-render on locale snapshot changes (late service arrival, language switch). */
  function useLocaleRevision() {
    const [, setRevision] = useState(0)
    useEffect(() => {
      if (!service || typeof service.subscribe !== 'function') return undefined
      return service.subscribe(() => setRevision((value) => value + 1))
    }, [])
  }
    Object.assign(exports, { NS: NS, zh: zh, en: en, localeService: localeService, adoptLocale: adoptLocale, fallbackLang: fallbackLang, translate: translate, useLocaleRevision: useLocaleRevision })
    })

    // ---- src/client/storage.js -----------------------------------------------------
    __def('storage', function (exports) {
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
  const { API_LIST } = __mods['api']

  const GENUI_KEY = 'dsh.genui.interaction'
  const CURRENT_SESSION_KEY = 'dsh.sessions.current'

  /** Known per-session key prefixes; the captured remainder is the raw or `session-` id. */
  const KNOWN_SESSION_KEY_RE = /^(?:dsh\.conversation|dsh\.sidebar-right\.v1|dsh\.user-questions\.drafts\.v1|dsh\.schedule\.taskTabs\.v1|dsh-sidebar:v1)[.:](.+)$/i
  /** Generic `session-<uuid>` fallback for unknown third-party plugins. */
  const GENERIC_UUID_KEY_RE = /^(?:.*[.:])?session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
  /** Extract a session id token from genui keys (`f:session-<id>:dom:…` or `f:<id>:dom:…`). */
  const GENUI_SESSION_TOKEN_RE = /(?:^|:)(session-[^:]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::|$)/i

  function localStorageOrNull() {
    try {
      return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
    } catch {
      return null
    }
  }

  function bareSessionId(value) {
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
  function clearClientSessionState(rawSessionId) {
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
  function sweepStaleClientState(sessions) {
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
  function scheduleStaleClientStateSweep() {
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
    Object.assign(exports, { localStorageOrNull: localStorageOrNull, bareSessionId: bareSessionId, clearClientSessionState: clearClientSessionState, sweepStaleClientState: sweepStaleClientState, scheduleStaleClientStateSweep: scheduleStaleClientStateSweep })
    })

    // ---- src/client/services.js ----------------------------------------------------
    __def('services', function (exports) {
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
  function serviceValue(ctx, name) {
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

  function sessionsService() {
    return sessions
  }

  function uiWorkspaceService() {
    return uiWorkspace
  }

  function workspacesService() {
    return workspaces
  }

  function contextMenusService() {
    return contextMenus
  }

  /** Adopt optional services now when present, and again whenever they appear. */
  function adoptServices(ctx) {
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

  function normalizeTitle(title) {
    return String(title || '').trim().replace(/\s+/g, ' ')
  }

  /** '标题 (1)' → '标题' (the display suffix a forked session carries). */
  function stripForkSuffix(title) {
    return normalizeTitle(title).replace(/\s*\(\d+\)\s*$/, '')
  }

  const UNSAFE_ID_CHARS = /[\\/:*?"<>|\u0000-\u001f]/

  /**
   * The id the host would accept as ONE path segment (same rules as the host).
   * Anything else is never sent: a malformed target can only fail server-side.
   */
  function validSessionId(value) {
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
  function titleCandidates(byId, want) {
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
  function pickCandidates(buckets) {
    if (buckets.exact.length > 0) return buckets.exact
    if (buckets.base.length > 0) return buckets.base
    return buckets.partial
  }

  /**
   * Determine whether `sessionId` is currently displayed in the main view using
   * public `retainedBy.mainView > 0` on `sessions.list`, falling back to
   * `snapshot.current` only on older mock/test stores.
   */
  function isMainSession(sessionId, snapshot, workspace) {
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
  function pickNextSessionId(deletedId, snapshot, archivedIds) {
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
  function resolveTargetFromStore(detail) {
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
    Object.assign(exports, { serviceValue: serviceValue, sessionsService: sessionsService, uiWorkspaceService: uiWorkspaceService, workspacesService: workspacesService, contextMenusService: contextMenusService, adoptServices: adoptServices, normalizeTitle: normalizeTitle, stripForkSuffix: stripForkSuffix, validSessionId: validSessionId, titleCandidates: titleCandidates, pickCandidates: pickCandidates, isMainSession: isMainSession, pickNextSessionId: pickNextSessionId, resolveTargetFromStore: resolveTargetFromStore })
    })

    // ---- src/client/dialog.js ------------------------------------------------------
    __def('dialog', function (exports) {
  /**
   * The one delete confirmation dialog, rendered as a `shell.overlay` occupant.
   *
   * It is state-driven, not prop-driven: the header button and context-menu
   * contributions dispatch `chameleon:delete-session` with `{sessionId, title, running}`,
   * and this component owns target resolution, mandatory acknowledgement, busy
   * state, and post-delete navigation via public `sessions.list` (`retainedBy.mainView`)
   * and `uiWorkspace.openSession` / `uiWorkspace.startSession`.
   *
   * Resolution is deliberately conservative:
   *   - an entry point always passes the stable `sessionId`; the title is display
   *     copy only;
   *   - a title-only (legacy) event that matches SEVERAL sessions opens a chooser —
   *     it never picks one for the user, and nothing is sent until the user selects
   *     a row and acknowledges;
   *   - the chosen id is re-validated immediately before the request, so a stale
   *     dialog cannot delete a different session.
   */
  const React = require('react')
  const { Modal } = require('@deepseek-ai/dsh-client-ui-primitives')
  const { API_DELETE, API_LIST, EVENT } = __mods['api']
  const { translate, useLocaleRevision } = __mods['locale']
  const { contextMenusService, isMainSession, normalizeTitle, pickCandidates, pickNextSessionId, resolveTargetFromStore, sessionsService, titleCandidates, uiWorkspaceService, validSessionId, workspacesService } = __mods['services']
  const { clearClientSessionState } = __mods['storage']

  const { createElement: h, useState, useEffect, useCallback } = React

  const metaStyle = {
    color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
    fontSize: 13,
    lineHeight: '20px',
    margin: '0 0 10px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }

  const warnStyle = {
    color: 'var(--dsw-alias-state-warn-primary, #f5a524)',
    fontSize: 13,
    lineHeight: '20px',
    margin: '0 0 10px',
  }

  const errStyle = {
    color: 'var(--dsw-alias-state-error-primary, #e5484d)',
    fontSize: 12,
    lineHeight: '16px',
    marginTop: 8,
  }

  const statusStyle = {
    color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
    fontSize: 12,
    lineHeight: '16px',
    marginTop: 8,
  }

  const optStyle = {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    fontSize: 13,
    lineHeight: '20px',
    color: 'var(--dsw-alias-label-primary, inherit)',
    marginTop: 10,
  }

  const choiceListStyle = {
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    margin: '2px 0 10px',
    maxHeight: 220,
    overflowY: 'auto',
  }

  const choiceRowStyle = {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 8,
    fontSize: 13,
    lineHeight: '20px',
    cursor: 'pointer',
  }

  const choiceTitleStyle = {
    color: 'var(--dsw-alias-label-primary, inherit)',
  }

  const choiceIdStyle = {
    display: 'block',
    color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
    fontSize: 12,
    wordBreak: 'break-all',
  }

  const badgeStyle = {
    marginLeft: 8,
    padding: '0 6px',
    borderRadius: 8,
    fontSize: 11,
    color: 'var(--dsw-alias-state-warn-primary, #f5a524)',
    border: '1px solid var(--dsw-alias-state-warn-primary, #f5a524)',
  }

  const cancelBtnStyle = {
    padding: '6px 14px',
    borderRadius: 8,
    border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))',
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary, inherit)',
    fontSize: 13,
    cursor: 'pointer',
    marginRight: 8,
  }

  const dangerBtnStyle = {
    padding: '6px 14px',
    borderRadius: 8,
    border: '1px solid var(--dsw-alias-state-error-primary, #e5484d)',
    background: 'var(--dsw-alias-state-error-primary, #e5484d)',
    color: '#fff',
    fontSize: 13,
    cursor: 'pointer',
  }

  /** Map a host session list into the same shape the store snapshot exposes. */
  function byIdFromHostList(sessions) {
    const byId = {}
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session || typeof session.sessionId !== 'string' || session.sessionId === '') continue
      byId[session.sessionId] = { title: session.title, running: session.running === true }
    }
    return byId
  }

  /**
   * Fall back to the host list when the client store does not know the title.
   * Every match is collected: one is a target, several are a choice, none is a
   * clear "not found".
   */
  function lookupOnHost(want, settle) {
    Promise.resolve(fetch(API_LIST))
      .then((response) => response.json())
      .then((data) => {
        if (!data || !data.ok || !Array.isArray(data.sessions)) {
          settle({ status: 'not-found', sessionId: null, title: want, running: false, candidates: [] })
          return
        }
        const candidates = pickCandidates(titleCandidates(byIdFromHostList(data.sessions), want))
        if (candidates.length === 0) {
          settle({ status: 'not-found', sessionId: null, title: want, running: false, candidates: [] })
        } else if (candidates.length === 1) {
          settle({
            status: 'resolved',
            sessionId: candidates[0].sessionId,
            title: candidates[0].title,
            running: candidates[0].running,
            candidates: [],
          })
        } else {
          settle({ status: 'ambiguous', sessionId: null, title: want, running: false, candidates })
        }
      })
      .catch(() => {
        settle({ status: 'unreachable', sessionId: null, title: want, running: false, candidates: [] })
      })
  }

  /** Whether the live store still knows the target (when it has any snapshot at all). */
  function stillKnown(sessionId) {
    try {
      const service = sessionsService()
      const snapshot = service && service.list && typeof service.list.getSnapshot === 'function'
        ? service.list.getSnapshot()
        : null
      const byId = snapshot && snapshot.byId ? snapshot.byId : null
      if (!byId) return true
      if (Object.keys(byId).length === 0) return true
      return byId[sessionId] !== undefined
    } catch {
      return true
    }
  }

  function DeleteSessionDialog(props) {
    const t = (props && props.t) || translate
    useLocaleRevision()
    const [target, setTarget] = useState(null)
    const [selectedId, setSelectedId] = useState(null)
    const [acknowledged, setAcknowledged] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)

    const openWith = useCallback((resolved) => {
      setTarget(resolved || null)
      setSelectedId(null)
      setAcknowledged(false)
      setError(null)
      setBusy(false)
    }, [])

    useEffect(() => {
      const handler = (event) => {
        const detail = event && event.detail ? event.detail : {}
        const resolved = resolveTargetFromStore(detail)
        // 'unknown' means the store has not loaded: the host list decides.
        if (resolved && resolved.status !== 'unknown') {
          openWith(resolved)
          return
        }
        const want = normalizeTitle(detail.title)
        if (!want) return
        lookupOnHost(want, openWith)
      }
      window.addEventListener(EVENT, handler)
      return () => window.removeEventListener(EVENT, handler)
    }, [openWith])

    const close = useCallback(() => {
      if (busy) return
      setTarget(null)
      setError(null)
    }, [busy])

    const confirm = useCallback(() => {
      if (busy || !acknowledged || !target) return
      let chosen = null
      if (target.status === 'ambiguous') {
        chosen = (target.candidates || []).find((entry) => entry.sessionId === selectedId) || null
      } else if (target.status === 'resolved') {
        chosen = target
      }
      const targetId = validSessionId(chosen && chosen.sessionId)
      // The id must be a valid path segment at the moment of the request; a
      // title-derived target must also still be listed, so a stale dialog cannot
      // delete a session the user did not mean. An explicitly-passed id comes from
      // a live entry point and may legitimately be ahead of the list snapshot.
      const explicit = Boolean(chosen && chosen.explicit)
      if (!targetId || (!explicit && !stillKnown(targetId))) {
        setError(t('dialog.staleTarget'))
        return
      }
      setBusy(true)
      setError(null)
      fetch(API_DELETE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: targetId }),
      })
        .then(async (response) => {
          let data = {}
          try { data = await response.json() } catch { /* keep {} */ }
          if (!response.ok || !data.ok) {
            throw new Error(data.error || `delete failed (HTTP ${response.status})`)
          }
          const service = sessionsService()
          const workspace = uiWorkspaceService()
          const wsListService = workspacesService()
          const menuService = contextMenusService()
          let beforeSnapshot = null
          try {
            beforeSnapshot = service && service.list && typeof service.list.getSnapshot === 'function'
              ? service.list.getSnapshot()
              : null
          } catch {
            beforeSnapshot = null
          }
          const deletedCurrent = isMainSession(targetId, beforeSnapshot, workspace)
          const partial = data.complete === false

          setTarget(null)
          try { clearClientSessionState(targetId) } catch { /* best-effort */ }
          if (Array.isArray(data.cascade && data.cascade.deletedChildIds)) {
            for (const childId of data.cascade.deletedChildIds) {
              try { clearClientSessionState(childId) } catch { /* best-effort */ }
            }
          }
          try {
            if (menuService && typeof menuService.notify === 'function') {
              // A partial cleanup must never look like a clean delete.
              menuService.notify(partial ? t('toast.partial') : t('toast.deleted'), !partial)
            }
          } catch {
            /* notice is best-effort */
          }

          let done = null
          try {
            if (service) {
              if (typeof service.refresh === 'function') done = service.refresh()
              else if (typeof service.refreshList === 'function') done = service.refreshList()
            }
          } catch {
            /* refresh is best-effort */
          }
          if (!deletedCurrent) return
          const openNext = () => {
            try {
              const snapshot = service && service.list && typeof service.list.getSnapshot === 'function'
                ? service.list.getSnapshot()
                : null
              let archivedIds = []
              try {
                archivedIds = wsListService && wsListService.list && typeof wsListService.list.getSnapshot === 'function'
                  ? wsListService.list.getSnapshot().archivedSessionIds
                  : []
              } catch {
                archivedIds = []
              }
              const next = pickNextSessionId(targetId, snapshot, archivedIds)
              if (workspace) {
                if (next && typeof workspace.openSession === 'function') workspace.openSession(next)
                else if (!next && typeof workspace.startSession === 'function') workspace.startSession()
                else if (!next && typeof workspace.clearMain === 'function') workspace.clearMain()
              } else if (next && service && typeof service.open === 'function') {
                service.open(next)
              }
            } catch {
              /* best-effort */
            }
          }
          Promise.resolve(done).then(openNext, openNext)
        })
        .catch((reason) => {
          // Keep the dialog open so the user sees the failure and can retry.
          setBusy(false)
          setError(reason && reason.message ? reason.message : String(reason))
        })
    }, [busy, acknowledged, target, selectedId, t])

    if (!target) return null

    const ambiguous = target.status === 'ambiguous'
    const candidates = ambiguous ? (target.candidates || []) : []
    const chosenId = ambiguous ? validSessionId(selectedId) : validSessionId(target.sessionId)
    const deletable = target.status === 'resolved' || ambiguous
    const canConfirm = deletable && !busy && acknowledged && Boolean(chosenId)

    const description = target.status === 'not-found'
      ? t('dialog.notFoundDesc')
      : target.status === 'unreachable'
        ? t('dialog.listUnavailable')
        : ambiguous
          ? t('dialog.ambiguousDesc')
          : target.running
            ? t('dialog.runningDesc')
            : t('dialog.deleteDesc')

    const body = []
    body.push(h('div', { key: 'desc', style: metaStyle },
      t('dialog.session'), target.title || t('dialog.untitled')))
    body.push(h('div', { key: 'descText', style: metaStyle }, description))

    if (ambiguous) {
      body.push(h('div', { key: 'choices', style: choiceListStyle },
        candidates.map((candidate) => h('label', { key: candidate.sessionId, style: choiceRowStyle },
          h('input', {
            type: 'radio',
            name: 'chameleon-delete-target',
            value: candidate.sessionId,
            checked: selectedId === candidate.sessionId,
            disabled: busy,
            onChange: () => setSelectedId(candidate.sessionId),
          }),
          h('span', { style: choiceTitleStyle },
            candidate.title || t('dialog.untitled'),
            candidate.running ? h('span', { style: badgeStyle }, t('dialog.runningBadge')) : null,
            h('span', { style: choiceIdStyle }, `${t('dialog.sessionId')}${candidate.sessionId}`))))))
    } else if (target.status === 'resolved' && target.sessionId) {
      body.push(h('div', { key: 'sessionId', style: metaStyle }, `${t('dialog.sessionId')}${target.sessionId}`))
    }

    if (deletable && (ambiguous ? candidates.some((candidate) => candidate.running && candidate.sessionId === selectedId) : target.running)) {
      body.push(h('div', { key: 'warn', style: warnStyle }, t('dialog.runningWarn')))
    }

    if (deletable) {
      body.push(h('label', { key: 'ack', style: optStyle },
        h('input', {
          type: 'checkbox',
          checked: acknowledged,
          disabled: busy,
          onChange: (event) => setAcknowledged(event.target.checked),
        }),
        t('dialog.ack')))
    }

    if (busy) body.push(h('div', { key: 'busy', style: statusStyle }, t('dialog.deleting')))
    if (error) body.push(h('div', { key: 'err', style: errStyle, role: 'alert' }, error))

    return h(Modal, {
      open: true,
      onClose: close,
      title: t('dialog.title'),
      closeLabel: t('dialog.cancel'),
      description,
      footer: [
        h('button', {
          key: 'cancel',
          type: 'button',
          disabled: busy,
          onClick: close,
          style: { ...cancelBtnStyle, ...(busy ? { opacity: 0.5, cursor: 'default' } : {}) },
        }, t('dialog.cancel')),
        h('button', {
          key: 'confirm',
          type: 'button',
          disabled: !canConfirm,
          onClick: confirm,
          style: { ...dangerBtnStyle, ...(canConfirm ? {} : { opacity: 0.5, cursor: 'default' }) },
        }, busy ? t('dialog.confirming') : t('dialog.confirm')),
      ],
    }, body)
  }
    Object.assign(exports, { DeleteSessionDialog: DeleteSessionDialog })
    })

    // ---- src/client/buttons.js -----------------------------------------------------
    __def('buttons', function (exports) {
  /**
   * Entry points.
   *
   *   DeleteSessionButton    — the session header trash button
   *                            (`conversation.session.header.actions`, order 30);
   *                            reads the row's running state from the sessions store
   *                            so the tooltip can warn before the click.
   *   registerSessionMenus   — registers structured actions via `ctx.contextMenus`
   *                            for both `session` (sidebar row "…" & right-click,
   *                            header breadcrumb right-click, order 700 after Archive)
   *                            and `sessionHeader` (header "…" menu, order 700),
   *                            plus `contextMenu.icon` (`chameleon.session-delete`).
   *                            DSH 0.3 still declares `sessionHeader` in
   *                            ui-conversation, so both targets keep working.
   *   SidebarDeleteMenuItem  — legacy `sidebar.workspaces.session.menu.item` fallback
   *                            when `ctx.contextMenus` is unavailable (older or
   *                            minimal compositions).
   */
  const React = require('react')
  const { MenuItemButton } = require('@deepseek-ai/dsh-client-ui-primitives')
  const { EVENT } = __mods['api']
  const { ContextMenuTrashIcon, TrashIcon } = __mods['icons']
  const { translate, useLocaleRevision } = __mods['locale']
  const { serviceValue, sessionsService } = __mods['services']

  const { createElement: h, useCallback } = React

  const btnStyle = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    padding: 0,
    border: 'none',
    borderRadius: 6,
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary, #8a8a8e)',
    cursor: 'pointer',
    flex: 'none',
  }

  function dispatchDeleteEvent(sessionId, title, running) {
    window.dispatchEvent(new CustomEvent(EVENT, {
      detail: {
        sessionId,
        title: title || null,
        running: Boolean(running),
      },
    }))
  }

  function lookupRunningState(sessionId) {
    try {
      const service = sessionsService()
      const byId = service && service.list && typeof service.list.getSnapshot === 'function'
        ? service.list.getSnapshot().byId
        : null
      return Boolean(byId && byId[sessionId] && byId[sessionId].running === true)
    } catch {
      return false
    }
  }

  function DeleteSessionButton(props) {
    const { sessionId, useSessions } = props
    const t = (props && props.t) || translate
    useLocaleRevision()
    const sessions = useSessions ? useSessions((state) => state) : undefined
    const summary = sessions && sessions.byId ? sessions.byId[sessionId] : undefined
    const running = summary ? summary.running === true : false

    const openDialog = useCallback(() => {
      dispatchDeleteEvent(sessionId, summary && (summary.title || summary.displayTitle), running)
    }, [sessionId, summary, running])

    return h('button', {
      type: 'button',
      title: running ? t('button.titleRunning') : t('button.title'),
      'aria-label': t('button.title'),
      style: btnStyle,
      onClick: openDialog,
    }, h(TrashIcon, { size: 16 }))
  }

  function SidebarDeleteMenuItem(props) {
    const t = (props && props.t) || translate
    useLocaleRevision()
    const sessionId = props && props.sessionId ? props.sessionId : null
    const title = props && props.displayTitle ? props.displayTitle : null
    const useMenuOpenState = props && typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState : null
    const menuState = useMenuOpenState ? useMenuOpenState() : null
    const setMenuOpen = menuState && typeof menuState[1] === 'function' ? menuState[1] : null

    const onSelect = useCallback(() => {
      if (setMenuOpen) setMenuOpen(false)
      dispatchDeleteEvent(sessionId, title, lookupRunningState(sessionId))
    }, [sessionId, title, setMenuOpen])

    return h(MenuItemButton, {
      icon: h(TrashIcon, { size: 16 }),
      danger: true,
      separatorBefore: true,
      onSelect,
    }, t('menu.delete'))
  }

  const CONTEXT_MENU_ICON_KEY = 'chameleon.session-delete'

  /** Register structured `session` and `sessionHeader` context-menu actions. */
  function registerSessionContextMenus(scope, slots, t) {
    // `scope` is the plugin context here, not one of the inject callbacks: read the
    // service through `ctx.get()` so 0.3 does not reject an undeclared property.
    const menus = serviceValue(scope, 'contextMenus')
    if (!menus || typeof menus.register !== 'function') return

    if (slots && typeof slots.inject === 'function') {
      slots.inject('contextMenu.icon', () => slots.register({
        name: 'contextMenu.icon',
        key: CONTEXT_MENU_ICON_KEY,
      }, ContextMenuTrashIcon))
    }

    const locale = scope.get && scope.get('locale')
    const observe = () => (locale ? [locale] : [])

    scope.effect(() => menus.register({
      id: 'chameleon.session.delete',
      target: 'session',
      order: 700,
      observe,
      resolve: (target) => [{
        id: 'delete',
        label: t('menu.delete'),
        icon: { key: CONTEXT_MENU_ICON_KEY },
        danger: true,
        separatorBefore: true,
        afterContent: true,
        run: () => {
          dispatchDeleteEvent(target.sessionId, target.displayTitle, lookupRunningState(target.sessionId))
        },
      }],
    }), 'session-delete: session context menu')

    // The header "…" menu is its own target family (`sessionHeader`), declared by
    // `@deepseek-ai/dsh-client-ui-conversation` in 0.3; the sidebar row and the
    // title breadcrumb share the `session` family registered above.
    scope.effect(() => menus.register({
      id: 'chameleon.sessionHeader.delete',
      target: 'sessionHeader',
      order: 700,
      observe,
      resolve: (target) => [{
        id: 'delete',
        label: t('menu.delete'),
        icon: { key: CONTEXT_MENU_ICON_KEY },
        danger: true,
        separatorBefore: true,
        run: () => {
          dispatchDeleteEvent(target.sessionId, null, lookupRunningState(target.sessionId))
        },
      }],
    }), 'session-delete: sessionHeader context menu')
  }
    Object.assign(exports, { DeleteSessionButton: DeleteSessionButton, SidebarDeleteMenuItem: SidebarDeleteMenuItem, registerSessionContextMenus: registerSessionContextMenus })
    })

    // ---- src/client/entry.js -------------------------------------------------------
    __def('entry', function (exports) {
  /**
   * Plugin entry (client half).
   *
   * `apply` wires the header button, the single overlay dialog, and the session
   * context-menu actions (`ctx.contextMenus` for `session` + `sessionHeader`,
   * falling back to `sidebar.workspaces.session.menu.item` when `contextMenus`
   * is absent), adopts optional services (`locale`, `sessions`, `uiWorkspace`,
   * `workspaces`, `contextMenus`) and schedules one delayed stale-state sweep.
   */
  const { DeleteSessionButton, SidebarDeleteMenuItem, registerSessionContextMenus } = __mods['buttons']
  const { DeleteSessionDialog } = __mods['dialog']
  const { adoptLocale, localeService, translate } = __mods['locale']
  const { adoptServices, isMainSession, pickCandidates, pickNextSessionId, resolveTargetFromStore, serviceValue, titleCandidates, validSessionId } = __mods['services']
  const { scheduleStaleClientStateSweep, clearClientSessionState, sweepStaleClientState } = __mods['storage']

  const SLOT = 'conversation.session.header.actions'
  const ROW_ID = 'session-delete'
  const OVERLAY_SLOT = 'shell.overlay'
  const DIALOG_ID = 'session-delete-dialog'
  const SIDEBAR_MENU_SLOT = 'sidebar.workspaces.session.menu.item'
  const SIDEBAR_MENU_ID = 'session-delete:sidebar-menu-item'
  const SIDEBAR_MENU_ORDER = 500
  const NS = 'session-delete'

  function apply(ctx) {
    adoptServices(ctx)

    adoptLocale(serviceValue(ctx, 'locale'), ctx)
    if (!localeService()) {
      ctx.inject(['locale'], (scope) => {
        adoptLocale(serviceValue(scope, 'locale'), ctx)
      })
    }

    // 0.3 still supports the `locale` seat on a slot registration: it hands every
    // component a live `t`. Without the service the seat is omitted and components
    // fall back to the dictionaries in locale.js.
    const seats = () => (localeService() ? { locale: NS } : {})
    const t = (key) => translate(key)

    ctx.slots.inject(SLOT, () => ctx.slots.register({
      name: SLOT,
      id: ROW_ID,
      order: 30,
      ...seats(),
    }, DeleteSessionButton))

    ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
      name: OVERLAY_SLOT,
      id: DIALOG_ID,
      order: 100,
      ...seats(),
    }, DeleteSessionDialog))

    const contextMenus = serviceValue(ctx, 'contextMenus')
    if (contextMenus && typeof contextMenus.register === 'function') {
      registerSessionContextMenus(ctx, ctx.slots, t)
    } else {
      // Wait for `contextMenus` in case it activates after us, and mount the
      // legacy sidebar row slot only when `contextMenus` never becomes active.
      let modernMounted = false
      ctx.inject(['contextMenus'], (scope) => {
        modernMounted = true
        registerSessionContextMenus(scope, ctx.slots, t)
      })
      ctx.slots.inject(SIDEBAR_MENU_SLOT, () => {
        if (modernMounted || serviceValue(ctx, 'contextMenus')) return () => {}
        return ctx.slots.register({
          name: SIDEBAR_MENU_SLOT,
          id: SIDEBAR_MENU_ID,
          order: SIDEBAR_MENU_ORDER,
          ...seats(),
        }, SidebarDeleteMenuItem)
      })
    }

    scheduleStaleClientStateSweep()
  }

  const inject = ['slots']

  /** Test-only hook (ignored by the loader): exercises the helpers headlessly. */
  const __test = {
    clearClientSessionState,
    sweepStaleClientState,
    resolveTargetFromStore,
    isMainSession,
    pickNextSessionId,
    pickCandidates,
    titleCandidates,
    validSessionId,
  }
    Object.assign(exports, { apply: apply, inject: inject, __test: __test })
    })

    // ---- entry -----------------------------------------------------------------
    const __entry = __mods.entry
    return {
      apply: __entry.apply,
      inject: __entry.inject,
      __test: __entry.__test,
    }
  },
})
