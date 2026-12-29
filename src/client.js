/**
 * dsh-plugin-session-delete — client half (single classic script).
 *
 * DSH loads this file directly as one classic script: the factory below
 * receives `require` (react, plus the optional host UI primitives when present)
 * and returns the plugin's exports (`apply`, `inject`, `__test`). No build step,
 * no JSX.
 *
 * Sections, top to bottom:
 *   1. Constants and icon components
 *   2. Locale dictionaries + translator
 *   3. Optional client services and target resolution
 *   4. Per-session localStorage cleanup
 *   5. The delete confirmation dialog (`shell.overlay`)
 *   6. Entry points: header button, context menus, legacy sidebar row
 *   7. Plugin entry (`apply`)
 */
window.__ModuleLoader__.load({
  id: '@sukjg1052/dsh-plugin-session-delete',
  factory: (require) => {
    'use strict'

    const React = require('react')
    const { useState, useEffect, useCallback, useRef } = React
    const h = React.createElement

    /**
     * DSH's private `ui-primitives` package is a visual enhancement here, never
     * a load-time requirement. It is not a public third-party plugin contract:
     * a renamed export or a changed package entry must leave the delete UI
     * usable, not blank the slot or abort this client bundle at factory load.
     * The local fallbacks below use React and inline styles: current DSH theme
     * variables where available, with built-in fallback colors otherwise.
     */
    function optionalHostPrimitives() {
      try {
        const loaded = require('@deepseek-ai/dsh-client-ui-primitives')
        return loaded && (typeof loaded === 'object' || typeof loaded === 'function') ? loaded : {}
      } catch {
        return {}
      }
    }

    const hostPrimitives = optionalHostPrimitives()

    // ============================================================================
    // 1. Constants, icons
    // ============================================================================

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
    /**
     * Icon components.
     *
     * DSH 0.2.x renamed the primitives icon set (`…16` → `…Regular` / `…Medium`), so
     * the trash glyph is resolved through a fallback chain at load time; a runtime
     * that ships none of them still gets a working button because of the inline SVG
     * below. Never throw on an undefined icon — a missing glyph must not take the
     * whole slot down.
     */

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

    const hostTrashIcon = [
      hostPrimitives.IconTrashOutlineRegular,
      hostPrimitives.IconTrashOutlineMedium,
      hostPrimitives.IconTrashOutline16,
    ].find((candidate) => typeof candidate === 'function')
    const TrashIcon = hostTrashIcon || InlineTrashIcon

    /**
     * Self-contained modal used when the optional host primitive is absent or
     * no longer a component. `shell.overlay` already lives at the application
     * root, so this needs no portal dependency. It keeps the same modal semantics
     * (dialog role, Escape, backdrop dismissal, focus return) with local styles.
     */
    const fallbackOverlayStyle = {
      position: 'fixed',
      inset: 0,
      zIndex: 1000,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px',
      boxSizing: 'border-box',
      background: 'var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.45))',
    }

    const fallbackDialogStyle = {
      boxSizing: 'border-box',
      width: 'min(420px, 100%)',
      maxHeight: 'calc(100vh - 48px)',
      overflow: 'auto',
      borderRadius: 'var(--dsw-radius-panel, 16px)',
      background: 'var(--dsw-alias-bg-layer-2, Canvas)',
      color: 'var(--dsw-alias-label-primary, CanvasText)',
      boxShadow: 'var(--dsw-elevation-prominent, 0 12px 40px rgba(0, 0, 0, 0.28))',
      outline: 'none',
      fontFamily: 'inherit',
    }

    const fallbackCloseStyle = {
      flex: 'none',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      border: 'none',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
      cursor: 'pointer',
      fontSize: 20,
      lineHeight: 1,
    }

    /**
     * The shell.overlay slot's `useDocumentPortal` standard prop returns the
     * host's document-level portal component. It is required here because the
     * overlay slot itself sits in a lower stacking context than an open drawer:
     * a fixed child alone would still be painted behind the drawer mask. The
     * identity default keeps the component mountable outside the DSH renderer.
     */
    function IdentityPortal({ children }) {
      return children === undefined ? null : children
    }

    function defaultDocumentPortalHook() {
      return IdentityPortal
    }

    function FallbackModal({ open, onClose, title, closeLabel, children, footer, useDocumentPortal = defaultDocumentPortalHook }) {
      const dialog = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      const Portal = (typeof useDocumentPortal === 'function' ? useDocumentPortal() : null) || IdentityPortal

      useEffect(() => {
        if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const previousFocus = document.activeElement
        const node = dialog.current
        if (node && typeof node.focus === 'function') node.focus()
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            closeRef.current()
            return
          }
          if (event.key !== 'Tab' || !node || typeof node.querySelectorAll !== 'function') return
          const focusable = Array.from(node.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          )).filter((element) => element !== node)
          if (focusable.length === 0) {
            event.preventDefault()
            if (typeof node.focus === 'function') node.focus()
            return
          }
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && (document.activeElement === last || (typeof node.contains === 'function' && !node.contains(document.activeElement)))) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('keydown', onKeyDown)
          if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus()
        }
      }, [open])

      if (!open) return null
      const content = h('div', {
        style: fallbackOverlayStyle,
        'data-session-delete-fallback': 'modal',
        onMouseDown: (event) => {
          if (event && event.target === event.currentTarget) closeRef.current()
        },
      },
      h('div', {
        ref: dialog,
        tabIndex: -1,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        style: fallbackDialogStyle,
      },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '22px 24px 12px' } },
        h('h2', { style: { margin: 0, fontSize: 16, lineHeight: '24px', fontWeight: 500 } }, title),
        h('button', {
          type: 'button',
          'aria-label': closeLabel,
          onClick: () => closeRef.current(),
          style: fallbackCloseStyle,
        }, '×')),
      h('div', { style: { display: 'flex', flexDirection: 'column', minWidth: 0, padding: '0 24px' } }, children),
      footer === undefined ? null : h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, padding: '20px 24px 24px' },
      }, footer)))
      return h(Portal, null, content)
    }

    /** Local menu row used by the legacy sidebar slot when the optional primitive is unavailable. */
    function FallbackMenuItemButton({ icon, danger, separatorBefore, onSelect, children }) {
      return h('button', {
        type: 'button',
        role: 'menuitem',
        onClick: () => { if (typeof onSelect === 'function') onSelect() },
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          width: '100%',
          boxSizing: 'border-box',
          padding: '8px 12px',
          border: 'none',
          borderTop: separatorBefore ? '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3))' : 'none',
          background: 'transparent',
          color: danger ? 'var(--dsw-alias-state-error-primary, #e5484d)' : 'var(--dsw-alias-label-primary, inherit)',
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
        },
      }, icon, h('span', null, children))
    }

    const Modal = typeof hostPrimitives.Modal === 'function' ? hostPrimitives.Modal : FallbackModal
    const MenuItemButton = typeof hostPrimitives.MenuItemButton === 'function' ? hostPrimitives.MenuItemButton : FallbackMenuItemButton

    /** Wrapper for `contextMenu.icon` slot (receives `{ icon }` owner props). */
    function ContextMenuTrashIcon() {
      return h(TrashIcon, { size: 16 })
    }

    // ============================================================================
    // 2. Locale dictionaries and translator
    // ============================================================================

    /**
     * Copy + locale plumbing.
     *
     * The dictionaries are registered with the client `locale` service under our
     * namespace; slot entries declare `locale: NS` so the renderer hands each
     * component a live `t` seat. A composition without the service still renders:
     * the runtime's `translate()` falls back to the dictionaries, chosen by browser
     * language, and `useLocaleRevision(rt)` re-renders when the service arrives late
     * or the user switches language.
     */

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
      'error.agentIdleTimeout': '等待会话停止超时，未删除任何内容，请稍后重试。',
      'error.agentIdleError': '无法确认会话已停止，未删除任何内容，请稍后重试。',
      'error.agentIdleUnavailable': '当前会话不支持停止确认，未删除任何内容。',
      'error.agentScopeTimeout': '释放会话运行时超时，未删除任何内容，请稍后重试。',
      'error.agentScopeError': '释放会话运行时失败，未删除任何内容，请稍后重试。',
      'error.deleteInProgress': '该会话正在删除中，请勿重复操作。',
      'error.persistenceUnsupported': '当前会话存储后端不支持删除会话。',
      'error.persistenceUnknown': '无法读取会话存储后端能力，已中止删除。',
      'error.releaseUnconfirmed': '未能确认会话写入锁已释放，未删除日志，请稍后重试。',
      'error.detachUnsupported': '无法从运行中的会话列表安全分离该会话，目标日志未被删除。',
      'error.scanIncomplete': '会话目录扫描不完整，已中止删除以避免误删。',
      'error.logRemovalFailed': '会话日志文件未能完全删除，请检查文件占用或权限后重试。',
      'error.notFound': '未找到该会话（可能已被删除）。',
      'error.requestTimeout': '请求超时，请检查 DSH 是否繁忙后重试。',
      'error.invalidId': '会话 ID 格式无效，无法删除。',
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
      'error.agentIdleTimeout': 'Timed out waiting for the session to stop. Nothing was deleted — please try again.',
      'error.agentIdleError': 'Could not confirm the session stopped. Nothing was deleted — please try again.',
      'error.agentIdleUnavailable': 'This session does not expose stop confirmation. Nothing was deleted.',
      'error.agentScopeTimeout': 'Timed out releasing the session runtime. Nothing was deleted — please try again.',
      'error.agentScopeError': 'Failed to release the session runtime. Nothing was deleted — please try again.',
      'error.deleteInProgress': 'A deletion for this session is already running.',
      'error.persistenceUnsupported': 'The active session persistence backend does not support deletion.',
      'error.persistenceUnknown': 'Could not verify session persistence capabilities. Deletion was aborted.',
      'error.releaseUnconfirmed': 'Could not confirm the session write lease was released. Its log was not deleted — please try again.',
      'error.detachUnsupported': 'Could not safely detach this live session. The target log was not deleted.',
      'error.scanIncomplete': 'The session directory scan was incomplete. Deletion was aborted to prevent data loss.',
      'error.logRemovalFailed': 'Session log files could not be fully removed. Check file locks or permissions and retry.',
      'error.notFound': 'Session not found (it may already have been deleted).',
      'error.requestTimeout': 'The request timed out. Check if DSH is busy and retry.',
      'error.invalidId': 'Invalid session ID.',
    }

    function fallbackLang() {
      if (typeof navigator === 'undefined') return 'zh'
      for (const tag of (navigator.languages || []).concat([navigator.language])) {
        const primary = String(tag || '').toLowerCase().split('-')[0]
        if (primary === 'zh' || primary === 'en') return primary
      }
      return 'zh'
    }

    // ============================================================================
    // 3. Optional client services and target resolution
    // ============================================================================

    /**
     * Client services the entries depend on, plus target resolution.
     *
     *   sessions     — per-session list store (titles, running flags, retainedBy, refresh)
     *   uiWorkspace  — navigation (`openSession` / `startSession`)
     *   workspaces   — archive status (`archivedSessionIds`) for safe fallback selection
     *   contextMenus — structured session / sessionHeader context menus + notify toast
     *
     * Every service may be absent at apply time (minimal compositions, deferred
     * service graph). Each `apply` owns one runtime object; components close over
     * that object, never over a module-level cache shared with another apply.
     *
     * Target resolution never guesses. A title is a display label, not an identity:
     * it is only accepted when exactly ONE session matches, and several matches
     * become an explicit choice instead of an automatic pick.
     */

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

    /** Read the live list snapshot without letting a missing store throw into rendering. */
    function sessionSnapshotOf(service) {
      try {
        return service && service.list && typeof service.list.getSnapshot === 'function'
          ? service.list.getSnapshot()
          : null
      } catch {
        return null
      }
    }

    /**
     * Per-apply state. Locale is observable on this object from the first render,
     * even when the real locale service arrives later. Components subscribe to
     * this runtime rather than reaching for a mutable module-level singleton.
     */
    function createRuntime(ctx) {
      const services = { sessions: null, uiWorkspace: null, workspaces: null, contextMenus: null }
      const localeListeners = new Set()
      let locale = null
      let bound = null
      let boundFor = null
      let unsubscribeLocale = null
      let disposed = false

      for (const name of ['sessions', 'uiWorkspace', 'workspaces']) {
        services[name] = serviceValue(ctx, name)
        if (!services[name]) {
          ctx.inject([name], (scope) => {
            const next = serviceValue(scope, name)
            services[name] = next
            if (scope && typeof scope.effect === 'function') {
              scope.effect(() => () => {
                if (services[name] === next) services[name] = null
              })
            }
          })
        }
      }

      function notifyLocale() {
        for (const listener of Array.from(localeListeners)) listener()
      }

      function boundTranslator() {
        if (!locale) return null
        if (bound !== null && boundFor === locale) return bound
        try {
          if (typeof locale.bind === 'function') {
            const translator = locale.bind(NS)
            if (typeof translator === 'function') {
              bound = translator
              boundFor = locale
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
        if (locale && typeof locale.translate === 'function') {
          try {
            const text = locale.translate(NS, key)
            if (typeof text === 'string' && text !== key) return text
          } catch {
            /* fall through to the built-in dictionary */
          }
        }
        return (fallbackLang() === 'en' ? en : zh)[key] || key
      }

      /** Register dictionaries and bridge the real locale service into this runtime. */
      function setLocale(next) {
        if (!next || disposed || next === locale) return
        if (unsubscribeLocale) {
          try { unsubscribeLocale() } catch { /* old runtime already gone */ }
          unsubscribeLocale = null
        }
        locale = next
        bound = null
        boundFor = null
        const adopted = next
        try {
          if (typeof adopted.register === 'function') {
            ctx.effect(() => adopted.register(NS, { zh, en }))
          }
        } catch {
          /* namespace already registered: keep the existing copy */
        }
        try {
          if (typeof adopted.subscribe === 'function') {
            const off = adopted.subscribe(notifyLocale)
            if (typeof off === 'function') unsubscribeLocale = off
            else if (off && typeof off.dispose === 'function') unsubscribeLocale = () => off.dispose()
          }
        } catch {
          /* a non-observable locale still translates through bind/translate */
        }
        notifyLocale()
      }

      function subscribeLocale(listener) {
        if (disposed) return () => {}
        localeListeners.add(listener)
        return () => localeListeners.delete(listener)
      }

      function dispose() {
        if (disposed) return
        disposed = true
        localeListeners.clear()
        if (unsubscribeLocale) {
          try { unsubscribeLocale() } catch { /* already disposed */ }
          unsubscribeLocale = null
        }
      }

      let iconRegistered = false

      return {
        services,
        setLocale,
        translate,
        subscribeLocale,
        dispose,
        locale: () => locale,
        markIconRegistered: () => {
          if (iconRegistered) return false
          iconRegistered = true
          return true
        },
      }
    }

    /** Re-render on runtime locale changes (late service arrival, language switch). */
    function useLocaleRevision(rt) {
      const [, setRevision] = useState(0)
      useEffect(() => rt.subscribeLocale(() => setRevision((value) => value + 1)), [rt])
    }

    function normalizeTitle(title) {
      return String(title || '').trim().replace(/\s+/g, ' ')
    }

    /** '标题 (1)' → '标题' (the display suffix a forked session carries). */
    function stripForkSuffix(title) {
      return normalizeTitle(title).replace(/\s*\(\d+\)\s*$/, '')
    }

    const UNSAFE_ID_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/
    const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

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
      if (WINDOWS_RESERVED_NAME_RE.test(id)) return null
      return id
    }

    /**
     * Look up a session summary across exact, bare, and `session-` prefixed
     * spellings without throwing on malformed stores.
     */
    function lookupSummaryById(byId, sessionId) {
      if (!byId || typeof byId !== 'object' || !sessionId) return undefined
      try {
        if (byId[sessionId] !== undefined) return byId[sessionId]
        const raw = String(sessionId)
        const bare = bareSessionId(raw)
        if (!bare) return undefined
        if (bare !== raw && byId[bare] !== undefined) return byId[bare]
        const prefixed = `session-${bare}`
        if (prefixed !== raw && byId[prefixed] !== undefined) return byId[prefixed]
      } catch {
        /* ignore getter errors */
      }
      return undefined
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
     * Read a positive retention count, tolerating anything a store may hand back.
     *
     * Both keys the shell uses to mark the main view are contributed by
     * declaration merging rather than by the base contract: `ui-workspace` adds
     * `mainView` to `SessionReferenceSourceMap`, and it is the only package that
     * declares the `conversation` retain facet. A store that lacks them — an
     * older build, a foreign composition, or any mock — must degrade instead of
     * throwing, so every read is guarded and a non-number counts as absent.
     */
    function positiveCount(source, key) {
      try {
        const count = source ? source[key] : undefined
        return typeof count === 'number' && count > 0 ? count : 0
      } catch {
        return 0
      }
    }

    /** `retainedBy.mainView` — the source label the 0.4.0 main view retains under. */
    function mainViewCount(summary) {
      return positiveCount(summary && summary.retainedBy, 'mainView')
    }

    /** `retainedFacets.conversation` — the facet the 0.4.0 main view retains. */
    function mainFacetCount(summary) {
      return positiveCount(summary && summary.retainedFacets, 'conversation')
    }

    /**
     * Determine whether `sessionId` is currently displayed in the main view.
     *
     * The authoritative signal is the retention the shell's own navigation
     * records for the viewed Session. DSH 0.4.0 marks it with
     * `retain(target, { source: 'mainView', facets: { conversation: true } })`,
     * so `retainedBy.mainView > 0` is read first and the retained facet answers
     * for a build where only that half of the merge survived. Both keys are
     * declaration-merged, so their absence is normal and falls through to the
     * legacy shapes (`snapshot.current`, then `workspace.mainReference`) that
     * older stores and test harnesses still expose.
     */
    function isMainSession(sessionId, snapshot, workspace) {
      if (!sessionId) return false
      try {
        const byId = snapshot && snapshot.byId ? snapshot.byId : null
        const summary = lookupSummaryById(byId, sessionId)
        const retained = summary && summary.retainedBy ? summary.retainedBy : null
        if (retained && typeof retained.mainView === 'number') {
          // A present count is decisive even when it is zero: the store knows the
          // label and says this Session does not hold it.
          return retained.mainView > 0
        }
        if (byId) {
          const rows = Object.values(byId)
          if (rows.some((item) => mainViewCount(item) > 0)) return false
          // No `mainView` label anywhere: the facet still identifies the view.
          if (rows.some((item) => mainFacetCount(item) > 0)) return mainFacetCount(summary) > 0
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
     * Move the main view after a delete: open the next survivor, or start a fresh
     * Session when none is left.
     *
     * DSH 0.4.0's `uiWorkspace` exposes exactly those two entry points. Its
     * `clearMain()` is private to the Workspace navigation class and
     * `mainReference` is internal state, so neither is callable and neither may
     * be invented here. Doing nothing when no survivor is left would be wrong:
     * the shell only clears the main view on *archive*, so `mainReference` would
     * keep pointing at the removed Session and leave it on screen. `startSession()`
     * is the public call that replaces that view.
     *
     * @returns the name of the method that ran, or `null` when none was available.
     */
    function navigateAfterDelete(workspace, next, service) {
      if (workspace) {
        if (next && typeof workspace.openSession === 'function') {
          workspace.openSession(next)
          return 'openSession'
        }
        if (!next && typeof workspace.startSession === 'function') {
          workspace.startSession()
          return 'startSession'
        }
        return null
      }
      if (next && service && typeof service.open === 'function') {
        service.open(next)
        return 'open'
      }
      return null
    }

    /**
     * Pick the next navigable ordinary session after deleting `deletedId` (skipping
     * `deletedId`, archived sessions, and subagent child sessions).
     */
    function pickNextSessionId(deletedId, snapshot, archivedIds, extraExcluded = []) {
      if (!snapshot || !Array.isArray(snapshot.ids)) return null
      const byId = snapshot.byId || {}
      const archived = new Set(Array.isArray(archivedIds) ? archivedIds : [])
      const excluded = new Set()
      for (const candidate of [deletedId, ...(Array.isArray(extraExcluded) ? extraExcluded : [])]) {
        if (!candidate) continue
        const raw = String(candidate)
        const bare = bareSessionId(raw)
        excluded.add(raw)
        if (bare) {
          excluded.add(bare)
          excluded.add(`session-${bare}`)
        }
      }
      for (const id of snapshot.ids) {
        if (!id || excluded.has(id) || archived.has(id)) continue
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
    function resolveTargetFromStore(detail, snapshot) {
      const input = detail || {}
      const rawId = validSessionId(input.sessionId)
      const title = input.title || null
      const byId = snapshot && snapshot.byId ? snapshot.byId : {}

      if (rawId) {
        const summary = lookupSummaryById(byId, rawId)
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

    // ============================================================================
    // 4. Per-session localStorage cleanup
    // ============================================================================

    /**
     * Per-session browser state.
     *
     * Deleting a session on the host cannot reach the shell's localStorage, so the
     * client half removes it here:
     *   dsh.conversation.session-<id>                 composer draft (core UI)
     *   dsh.conversation.<id>                         composer draft (raw UUID/id form)
     *   dsh.composer-draft-attachments-unloaded.<id>  unload draft-attachment marker (0.4.0-rc.1)
     *   dsh.sidebar-right.v1.session-<id>             right sidebar state
     *   dsh.sidebar-right.v1.<id>                     right sidebar state (raw id form)
     *   dsh.user-questions.drafts.v1.session-<id>     pending question drafts
     *   dsh-sidebar:v1:session-<id>                   bottom workbench layout
     *   dsh.schedule.task-tab.v1.<id>                 schedule task tab bindings (0.4.0-rc.1)
     *   dsh.schedule.taskTabs.v1.<id>                 legacy schedule task tab bindings
     *   dsh.terminal.binding.v1.<id>                  terminal session binding (0.4.0-rc.1)
     *   dsh.genui.interaction                         JSON map keyed by "f:<id>:dom:…"
     *   dsh.sessions.current                          persisted main selection
     *
     * Global preferences sharing a session-key prefix (such as
     * `dsh.conversation.contentWidth`, added in 0.4.x) are excluded via
     * `NON_SESSION_KEYS` so targeted clears and stale sweeps never touch them.
     *
     * Both `clearClientSessionState` (targeted single-session delete) and
     * `sweepStaleClientState` (startup orphan sweep) support ALL session id shapes
     * (UUIDs, `session-N` counters, and custom ids). Known prefixes are matched
     * strictly after their prefix delimiter so unrelated keys are never touched.
     */

    const GENUI_KEY = 'dsh.genui.interaction'
    const CURRENT_SESSION_KEY = 'dsh.sessions.current'

    /** Global preference keys that share a session-key prefix and must never be swept. */
    const NON_SESSION_KEYS = new Set(['dsh.conversation.contentwidth'])

    /** Known per-session key prefixes; the captured remainder is the raw or `session-` id. */
    const KNOWN_SESSION_KEY_RE = /^(?:dsh\.conversation|dsh\.composer-draft-attachments-unloaded|dsh\.sidebar-right\.v1|dsh\.user-questions\.drafts\.v1|dsh\.schedule\.task-tab\.v1|dsh\.schedule\.taskTabs\.v1|dsh\.terminal\.binding\.v1|dsh-sidebar:v1)[.:](.+)$/i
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
      const trimmed = String(value || '').trim()
      if (!trimmed) return ''
      return trimmed.startsWith('session-') && trimmed.length > 'session-'.length
        ? trimmed.slice('session-'.length)
        : trimmed
    }

    function escapeRegExp(text) {
      return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }

    function idForms(rawSessionId) {
      const raw = String(rawSessionId || '').trim()
      const forms = new Set()
      if (!raw) return forms
      forms.add(raw.toLowerCase())
      const withoutPrefix = raw.startsWith('session-') ? raw.slice('session-'.length) : raw
      if (withoutPrefix) {
        forms.add(withoutPrefix.toLowerCase())
        forms.add(`session-${withoutPrefix}`.toLowerCase())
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
      const raw = String(rawSessionId || '').trim()
      const withoutPrefix = raw.startsWith('session-') ? raw.slice('session-'.length) : raw
      const forms = idForms(raw)
      const suffix = withoutPrefix ? 'session-' + withoutPrefix.toLowerCase() : ''
      const token = withoutPrefix
        ? new RegExp('(?:^|[^0-9a-z_-])(?:session-)?' + escapeRegExp(withoutPrefix) + '(?![0-9a-z_-])', 'i')
        : null
      const prefixedToken = withoutPrefix
        ? new RegExp('(?:^|[^0-9a-z_-])session-' + escapeRegExp(withoutPrefix) + '(?![0-9a-z_-])', 'i')
        : null
      return {
        key: (key) => {
          if (typeof key !== 'string') return false
          const lower = key.toLowerCase()
          if (NON_SESSION_KEYS.has(lower)) return false
          if (suffix && lower.endsWith(suffix)) {
            const prefixEnd = lower.length - suffix.length
            if (prefixEnd === 0 || lower[prefixEnd - 1] === '.' || lower[prefixEnd - 1] === ':') return true
          }
          const known = KNOWN_SESSION_KEY_RE.exec(key)
          return known ? forms.has(known[1].toLowerCase()) : false
        },
        genuiValue: (text) => {
          if (typeof text !== 'string') return false
          if (forms.has(text.toLowerCase())) return true
          if (prefixedToken && prefixedToken.test(text)) return true
          const parts = text.split(':')
          const candidate = parts.length >= 2 && parts[0].toLowerCase() === 'f' ? parts[1] : parts[0]
          return Boolean(candidate && forms.has(candidate.toLowerCase()))
        },
        selectionValue: (text) => {
          if (typeof text !== 'string') return false
          if (!token) return forms.has(text.trim().toLowerCase())
          return token.test(text)
        },
        hasForm: (value) => Boolean(value && forms.has(String(value).toLowerCase())),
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
      if (typeof key !== 'string' || NON_SESSION_KEYS.has(key.toLowerCase())) return null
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
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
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
              matchesCurrent = match.hasForm(parsed.sessionId)
                || Boolean(parsed.subagentAddress && match.hasForm(parsed.subagentAddress.childSessionId))
            } else {
              matchesCurrent = match.selectionValue(current)
            }
          } catch {
            matchesCurrent = match.selectionValue(current)
          }
          if (matchesCurrent) {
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
     * never read as "everything is gone". A malformed non-empty list also fails
     * closed: a partially parsed authoritative list could delete live state for
     * the entries it failed to understand.
     */
    function sweepStaleClientState(sessions) {
      const store = localStorageOrNull()
      if (!store || !Array.isArray(sessions) || sessions.length === 0) return 0
      const live = new Set()
      for (const item of sessions) {
        if (!item || typeof item.sessionId !== 'string' || item.sessionId.trim() === '') return 0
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
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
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
                && parsed.subagentAddress.childSessionId && !isLive(parsed.subagentAddress.childSessionId)) stale = true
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

    const FETCH_LIST_TIMEOUT_MS = 15000
    const FETCH_DELETE_TIMEOUT_MS = 90000

    /**
     * Fetch wrapper with an AbortController timeout (when available in the host
     * environment). Always clears the timeout timer in `finally`.
     */
    async function fetchWithTimeout(url, init, timeoutMs) {
      const canAbort = typeof AbortController === 'function' && typeof setTimeout === 'function'
      const controller = canAbort ? new AbortController() : null
      let timer = null
      let timedOut = false
      const requestInit = controller ? { ...(init || {}), signal: controller.signal } : init
      if (controller && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true
          try { controller.abort() } catch { /* ignore */ }
        }, timeoutMs)
      }
      try {
        return await fetch(url, requestInit)
      } catch (error) {
        if (timedOut) {
          const timeoutError = new Error('request timed out')
          timeoutError.code = 'request-timeout'
          throw timeoutError
        }
        throw error
      } finally {
        if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer)
      }
    }

    /**
     * One delayed sweep per page load (never blocks the UI). A failed host call
     * leaves client state untouched — deletion of drafts is only based on an
     * authoritative, non-empty session list.
     */
    function scheduleStaleClientStateSweep() {
      if (typeof setTimeout !== 'function') return () => {}
      let cancelled = false
      let controller = null
      const timer = setTimeout(() => {
        if (cancelled) return
        try {
          controller = typeof AbortController === 'function' ? new AbortController() : null
          const req = controller ? fetch(API_LIST, { signal: controller.signal }) : fetch(API_LIST)
          Promise.resolve(req)
            .then((response) => (response && response.ok ? response.json() : null))
            .then((data) => {
              if (cancelled) return
              if (data && data.ok && Array.isArray(data.sessions)) sweepStaleClientState(data.sessions)
            })
            .catch(() => { /* host unavailable or aborted: keep client state */ })
        } catch {
          /* fetch unavailable */
        }
      }, 4000)
      return () => {
        cancelled = true
        if (typeof clearTimeout === 'function') clearTimeout(timer)
        if (controller) {
          try { controller.abort() } catch { /* already settled */ }
        }
      }
    }

    // ============================================================================
    // 5. The delete confirmation dialog
    // ============================================================================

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

    const metaStyle = {
      color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
      fontSize: 13,
      lineHeight: '20px',
      margin: '0 0 10px',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    }

    const targetCardStyle = {
      padding: '10px 12px',
      margin: '0 0 12px',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      background: 'var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.08))',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18))',
      color: 'var(--dsw-alias-label-primary, inherit)',
      fontSize: 13,
      lineHeight: '20px',
      fontWeight: 500,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    }

    const sessionIdPillStyle = {
      color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
      fontSize: 12,
      lineHeight: '18px',
      margin: '0 0 10px',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      wordBreak: 'break-all',
    }

    const warnStyle = {
      padding: '8px 10px',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      background: 'rgba(245, 165, 36, 0.12)',
      border: '1px solid rgba(245, 165, 36, 0.35)',
      color: 'var(--dsw-alias-state-warn-primary, #f5a524)',
      fontSize: 13,
      lineHeight: '20px',
      margin: '0 0 10px',
    }

    const errStyle = {
      padding: '8px 10px',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      background: 'rgba(229, 72, 77, 0.10)',
      border: '1px solid rgba(229, 72, 77, 0.35)',
      color: 'var(--dsw-alias-state-error-primary, #e5484d)',
      fontSize: 12,
      lineHeight: '18px',
      marginTop: 10,
      wordBreak: 'break-word',
    }

    const errDetailStyle = {
      display: 'block',
      marginTop: 4,
      opacity: 0.85,
      fontSize: 11,
      lineHeight: '16px',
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
      padding: '8px 10px',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))',
      cursor: 'pointer',
    }

    const optCheckedStyle = {
      ...optStyle,
      border: '1px solid var(--dsw-alias-state-error-primary, #e5484d)',
      background: 'rgba(229, 72, 77, 0.06)',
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
      padding: '8px 10px',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22))',
    }

    const choiceRowSelectedStyle = {
      ...choiceRowStyle,
      border: '1px solid var(--dsw-alias-state-error-primary, #e5484d)',
      background: 'rgba(229, 72, 77, 0.06)',
    }

    const ERROR_CODE_KEYS = {
      'agent-idle-timeout': 'error.agentIdleTimeout',
      'agent-idle-error': 'error.agentIdleError',
      'agent-idle-unavailable': 'error.agentIdleUnavailable',
      'agent-scope-timeout': 'error.agentScopeTimeout',
      'agent-scope-error': 'error.agentScopeError',
      'delete-in-progress': 'error.deleteInProgress',
      'persistence-delete-unsupported': 'error.persistenceUnsupported',
      'persistence-capabilities-unknown': 'error.persistenceUnknown',
      'session-release-unconfirmed': 'error.releaseUnconfirmed',
      'detach-unsupported': 'error.detachUnsupported',
      'scan-incomplete': 'error.scanIncomplete',
      'log-removal-failed': 'error.logRemovalFailed',
      'log-verify-failed': 'error.logRemovalFailed',
      'not-found': 'error.notFound',
      'request-timeout': 'error.requestTimeout',
      'invalid-id': 'error.invalidId',
    }

    /** Map a host/network delete error into localized guidance plus diagnostic detail. */
    function formatDeleteError(error, t) {
      const code = error && typeof error.code === 'string' ? error.code : null
      const rawMessage = error && error.message ? String(error.message) : String(error || '')
      const key = code && ERROR_CODE_KEYS[code] ? ERROR_CODE_KEYS[code] : null
      if (!key) return { summary: rawMessage, detail: null }
      const summary = t(key)
      return {
        summary,
        detail: rawMessage && rawMessage !== summary ? rawMessage : null,
      }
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
      fetchWithTimeout(API_LIST, undefined, FETCH_LIST_TIMEOUT_MS)
        .then((response) => {
          if (!response || !response.ok) throw new Error('list unavailable')
          return response.json()
        })
        .then((data) => {
          if (!data || !data.ok || !Array.isArray(data.sessions)) {
            settle({ status: 'unreachable', sessionId: null, title: want, running: false, candidates: [] })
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
    function stillKnown(sessionId, service) {
      try {
        const snapshot = sessionSnapshotOf(service)
        const byId = snapshot && snapshot.byId ? snapshot.byId : null
        if (!byId) return true
        if (Object.keys(byId).length === 0) return true
        return lookupSummaryById(byId, sessionId) !== undefined
      } catch {
        return true
      }
    }

    /** The user-selected candidate that a confirmation would act on. */
    function chosenCandidate(target, selectedId) {
      if (!target) return null
      if (target.status === 'ambiguous') {
        return (target.candidates || []).find((entry) => entry.sessionId === selectedId) || null
      }
      return target.status === 'resolved' ? target : null
    }

    /**
     * Run the irreversible client-side flow as a plain async function.
     *
     * `onAccepted` is called once the host confirmed the delete and immediately
     * before local cleanup, so the dialog can close while notifications, refresh
     * and next-session navigation continue independently. Those post-delete steps
     * stay best-effort and can never turn a successful host delete into a retry.
     */
    async function performDelete(rt, targetId, t, onAccepted) {
      const response = await fetchWithTimeout(API_DELETE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: targetId }),
      }, FETCH_DELETE_TIMEOUT_MS)
      let data = {}
      try { data = await response.json() } catch { /* keep {} */ }
      if (!response.ok || !data.ok) {
        const err = new Error(data.error || `delete failed (HTTP ${response.status})`)
        if (typeof data.code === 'string') err.code = data.code
        err.status = response.status
        if (data.details !== undefined) err.details = data.details
        throw err
      }
      const service = rt.services.sessions
      const workspace = rt.services.uiWorkspace
      const wsListService = rt.services.workspaces
      const menuService = rt.services.contextMenus
      const beforeSnapshot = sessionSnapshotOf(service)
      const deletedChildIds = Array.isArray(data.cascade && data.cascade.deletedChildIds)
        ? data.cascade.deletedChildIds
        : []
      const deletedCurrent = [targetId, ...deletedChildIds].some((id) => isMainSession(id, beforeSnapshot, workspace))
      const partial = data.complete === false

      onAccepted()
      try { clearClientSessionState(targetId) } catch { /* best-effort */ }
      for (const childId of deletedChildIds) {
        try { clearClientSessionState(childId) } catch { /* best-effort */ }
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
      if (!deletedCurrent) return data
      const openNext = () => {
        try {
          const snapshot = sessionSnapshotOf(service)
          let archivedIds = []
          try {
            archivedIds = wsListService && wsListService.list && typeof wsListService.list.getSnapshot === 'function'
              ? wsListService.list.getSnapshot().archivedSessionIds
              : []
          } catch {
            archivedIds = []
          }
          const next = pickNextSessionId(targetId, snapshot, archivedIds, deletedChildIds)
          navigateAfterDelete(workspace, next, service)
        } catch {
          /* best-effort */
        }
      }
      Promise.resolve(done).then(openNext, openNext)
      return data
    }

    function makeDeleteSessionDialog(rt) {
      return function DeleteSessionDialog(props) {
        const t = (props && props.t) || rt.translate
        useLocaleRevision(rt)
        const [target, setTarget] = useState(null)
        const [selectedId, setSelectedId] = useState(null)
        const [acknowledged, setAcknowledged] = useState(false)
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState(null)
        const busyRef = useRef(false)
        busyRef.current = busy
        const requestSeqRef = useRef(0)
        const mountedRef = useRef(true)

        useEffect(() => {
          mountedRef.current = true
          return () => { mountedRef.current = false }
        }, [])

        const openWith = useCallback((resolved) => {
          busyRef.current = false
          setTarget(resolved || null)
          setSelectedId(null)
          setAcknowledged(false)
          setError(null)
          setBusy(false)
        }, [])

        useEffect(() => {
          const handler = (event) => {
            // Never clobber an in-flight delete; its completion would close or
            // report errors against the newly opened target.
            if (busyRef.current) return
            const detail = event && event.detail ? event.detail : {}
            const seq = requestSeqRef.current + 1
            requestSeqRef.current = seq
            const resolved = resolveTargetFromStore(detail, sessionSnapshotOf(rt.services.sessions))
            // 'unknown' means the store has not loaded: the host list decides.
            if (resolved && resolved.status !== 'unknown') {
              openWith(resolved)
              return
            }
            const want = normalizeTitle(detail.title)
            if (!want) return
            lookupOnHost(want, (result) => {
              if (!mountedRef.current || busyRef.current || requestSeqRef.current !== seq) return
              openWith(result)
            })
          }
          window.addEventListener(EVENT, handler)
          return () => window.removeEventListener(EVENT, handler)
        }, [openWith])

        const close = useCallback(() => {
          if (busyRef.current || busy) return
          requestSeqRef.current += 1
          setTarget(null)
          setError(null)
        }, [busy])

        const confirm = useCallback(() => {
          if (busyRef.current || busy || !acknowledged || !target) return
          const chosen = chosenCandidate(target, selectedId)
          const targetId = validSessionId(chosen && chosen.sessionId)
          // The id must be a valid path segment at the moment of the request; a
          // title-derived target must also still be listed, so a stale dialog cannot
          // delete a session the user did not mean. An explicitly-passed id comes from
          // a live entry point and may legitimately be ahead of the list snapshot.
          const explicit = Boolean(chosen && chosen.explicit)
          if (!targetId || (!explicit && !stillKnown(targetId, rt.services.sessions))) {
            setError({ summary: t('dialog.staleTarget'), detail: null })
            return
          }
          const seq = requestSeqRef.current + 1
          requestSeqRef.current = seq
          busyRef.current = true
          setBusy(true)
          setError(null)
          performDelete(rt, targetId, t, () => {
            if (mountedRef.current && requestSeqRef.current === seq) {
              busyRef.current = false
              setBusy(false)
              setTarget(null)
            }
          }).catch((reason) => {
            // Keep the dialog open so the user sees the failure and can retry.
            if (!mountedRef.current || requestSeqRef.current !== seq) return
            busyRef.current = false
            setBusy(false)
            setError(formatDeleteError(reason, t))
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
        body.push(h('div', { key: 'desc', style: targetCardStyle },
          t('dialog.session'), target.title || t('dialog.untitled')))
        body.push(h('div', { key: 'descText', style: metaStyle }, description))

        if (ambiguous) {
          body.push(h('div', { key: 'choices', style: choiceListStyle },
            candidates.map((candidate) => h('label', {
              key: candidate.sessionId,
              style: selectedId === candidate.sessionId ? choiceRowSelectedStyle : choiceRowStyle,
            },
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
          body.push(h('div', { key: 'sessionId', style: sessionIdPillStyle }, `${t('dialog.sessionId')}${target.sessionId}`))
        }

        if (deletable && (ambiguous ? candidates.some((candidate) => candidate.running && candidate.sessionId === selectedId) : target.running)) {
          body.push(h('div', { key: 'warn', style: warnStyle }, t('dialog.runningWarn')))
        }

        if (deletable) {
          body.push(h('label', { key: 'ack', style: acknowledged ? optCheckedStyle : optStyle },
            h('input', {
              type: 'checkbox',
              checked: acknowledged,
              disabled: busy,
              onChange: (event) => setAcknowledged(event.target.checked),
            }),
            t('dialog.ack')))
        }

        if (busy) body.push(h('div', { key: 'busy', style: statusStyle }, t('dialog.deleting')))
        if (error) {
          const summary = typeof error === 'string' ? error : error.summary
          const detail = error && typeof error === 'object' ? error.detail : null
          body.push(h('div', { key: 'err', style: errStyle, role: 'alert' },
            summary,
            detail ? h('span', { style: errDetailStyle }, detail) : null))
        }

        return h(Modal, {
          open: true,
          onClose: close,
          title: t('dialog.title'),
          closeLabel: t('dialog.cancel'),
          // The body below renders the description once. The host Modal's
          // separate `description` prop would render a second copy.
          useDocumentPortal: (props && typeof props.useDocumentPortal === 'function')
            ? props.useDocumentPortal
            : undefined,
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
    }

    // ============================================================================
    // 6. Entry points (header button, context menus, legacy sidebar row)
    // ============================================================================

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
      window.dispatchEvent(new window.CustomEvent(EVENT, {
        detail: {
          sessionId,
          title: title || null,
          running: Boolean(running),
        },
      }))
    }

    function lookupRunningState(sessionId, rt) {
      try {
        const snapshot = sessionSnapshotOf(rt.services.sessions)
        const byId = snapshot ? snapshot.byId : null
        const summary = lookupSummaryById(byId, sessionId)
        return Boolean(summary && summary.running === true)
      } catch {
        return false
      }
    }

    function makeDeleteSessionButton(rt) {
      return function DeleteSessionButton(props) {
        const { sessionId, useSessions } = props
        const t = (props && props.t) || rt.translate
        useLocaleRevision(rt)
        const [hovered, setHovered] = useState(false)
        const selected = useSessions
          ? useSessions((state) => (state && state.byId ? lookupSummaryById(state.byId, sessionId) : undefined))
          : undefined
        const summary = selected && selected.byId ? lookupSummaryById(selected.byId, sessionId) : selected
        const running = summary ? summary.running === true : false

        const openDialog = useCallback(() => {
          dispatchDeleteEvent(sessionId, summary && (summary.title || summary.displayTitle), running)
        }, [sessionId, summary, running])

        const style = hovered
          ? {
            ...btnStyle,
            color: 'var(--dsw-alias-state-error-primary, #e5484d)',
            background: 'rgba(229, 72, 77, 0.08)',
          }
          : btnStyle

        return h('button', {
          type: 'button',
          title: running ? t('button.titleRunning') : t('button.title'),
          'aria-label': t('button.title'),
          style,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onClick: openDialog,
        }, h(TrashIcon, { size: 16 }))
      }
    }

    function makeSidebarDeleteMenuItem(rt) {
      return function SidebarDeleteMenuItem(props) {
        const t = (props && props.t) || rt.translate
        useLocaleRevision(rt)
        const sessionId = props && props.sessionId ? props.sessionId : null
        const title = props && props.displayTitle ? props.displayTitle : null
        const useMenuOpenState = props && typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState : null
        const menuState = useMenuOpenState ? useMenuOpenState() : null
        const setMenuOpen = menuState && typeof menuState[1] === 'function' ? menuState[1] : null

        const onSelect = useCallback(() => {
          if (setMenuOpen) setMenuOpen(false)
          dispatchDeleteEvent(sessionId, title, lookupRunningState(sessionId, rt))
        }, [sessionId, title, setMenuOpen])

        return h(MenuItemButton, {
          icon: h(TrashIcon, { size: 16 }),
          danger: true,
          separatorBefore: true,
          onSelect,
        }, t('menu.delete'))
      }
    }

    const CONTEXT_MENU_ICON_KEY = 'chameleon.session-delete'

    /** Register structured `session` and `sessionHeader` context-menu actions. */
    function registerSessionContextMenus(rt, scope, slots) {
      // `scope` is the plugin context here, not one of the inject callbacks: read the
      // service through `ctx.get()` so 0.3 does not reject an undeclared property.
      const menus = serviceValue(scope, 'contextMenus')
      if (!menus || typeof menus.register !== 'function') return

      if (slots && typeof slots.inject === 'function' && rt.markIconRegistered()) {
        slots.inject('contextMenu.icon', () => slots.register({
          name: 'contextMenu.icon',
          key: CONTEXT_MENU_ICON_KEY,
        }, ContextMenuTrashIcon))
      }

      // Resolve the locale on every observation: the service may arrive after this
      // registration, and replacing it must invalidate the menu just the same.
      const observe = () => {
        const locale = serviceValue(scope, 'locale')
        return locale ? [locale] : []
      }

      scope.effect(() => menus.register({
        id: 'chameleon.session.delete',
        target: 'session',
        order: 700,
        observe,
        resolve: (target) => (!target ? [] : [{
          id: 'delete',
          label: rt.translate('menu.delete'),
          icon: { key: CONTEXT_MENU_ICON_KEY },
          danger: true,
          separatorBefore: true,
          afterContent: true,
          run: () => {
            dispatchDeleteEvent(target.sessionId, target.displayTitle, lookupRunningState(target.sessionId, rt))
          },
        }]),
      }), 'session-delete: session context menu')

      // The header "…" menu is its own target family (`sessionHeader`), declared by
      // `@deepseek-ai/dsh-client-ui-conversation` in 0.3; the sidebar row and the
      // title breadcrumb share the `session` family registered above.
      scope.effect(() => menus.register({
        id: 'chameleon.sessionHeader.delete',
        target: 'sessionHeader',
        order: 700,
        observe,
        resolve: (target) => (!target ? [] : [{
          id: 'delete',
          label: rt.translate('menu.delete'),
          icon: { key: CONTEXT_MENU_ICON_KEY },
          danger: true,
          separatorBefore: true,
          run: () => {
            dispatchDeleteEvent(target.sessionId, null, lookupRunningState(target.sessionId, rt))
          },
        }]),
      }), 'session-delete: sessionHeader context menu')
    }

    // ============================================================================
    // 7. Plugin entry (apply / inject)
    // ============================================================================

    /**
     * Plugin entry (client half).
     *
     * `apply` wires the header button, the single overlay dialog, and the session
     * context-menu actions (`ctx.contextMenus` for `session` + `sessionHeader`,
     * falling back to `sidebar.workspaces.session.menu.item` when `contextMenus`
     * is absent), adopts optional services (`locale`, `sessions`, `uiWorkspace`,
     * `workspaces`, `contextMenus`) and schedules one delayed stale-state sweep.
     */

    const SLOT = 'conversation.session.header.actions'
    const ROW_ID = 'session-delete'
    const OVERLAY_SLOT = 'shell.overlay'
    const DIALOG_ID = 'session-delete-dialog'
    const SIDEBAR_MENU_SLOT = 'sidebar.workspaces.session.menu.item'
    const SIDEBAR_MENU_ID = 'session-delete:sidebar-menu-item'
    const SIDEBAR_MENU_ORDER = 500

    function apply(ctx) {
      const rt = createRuntime(ctx)
      ctx.effect(() => () => rt.dispose())

      rt.setLocale(serviceValue(ctx, 'locale'))
      if (!rt.locale()) {
        ctx.inject(['locale'], (scope) => {
          rt.setLocale(serviceValue(scope, 'locale'))
        })
      }

      // 0.3 still supports the `locale` seat on a slot registration: it hands every
      // component a live `t`. Without the service the seat is omitted and components
      // fall back to the dictionaries in this file.
      const seats = () => (rt.locale() ? { locale: NS } : {})

      ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        id: ROW_ID,
        order: 30,
        ...seats(),
      }, makeDeleteSessionButton(rt)))

      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: DIALOG_ID,
        order: 100,
        ...seats(),
      }, makeDeleteSessionDialog(rt)))

      rt.services.contextMenus = serviceValue(ctx, 'contextMenus')
      if (rt.services.contextMenus && typeof rt.services.contextMenus.register === 'function') {
        registerSessionContextMenus(rt, ctx, ctx.slots)
      } else {
        // Wait for `contextMenus` in case it activates after us, and mount the
        // legacy sidebar row slot only when `contextMenus` never becomes active.
        let modernMounted = false
        let disposeLegacySidebar = null
        const disposeEntry = (handle) => {
          try {
            if (typeof handle === 'function') handle()
            else if (handle && typeof handle.dispose === 'function') handle.dispose()
          } catch {
            /* already disposed */
          }
        }
        ctx.inject(['contextMenus'], (scope) => {
          rt.services.contextMenus = serviceValue(scope, 'contextMenus')
          modernMounted = true
          disposeEntry(disposeLegacySidebar)
          disposeLegacySidebar = null
          registerSessionContextMenus(rt, scope, ctx.slots)
        })
        ctx.slots.inject(SIDEBAR_MENU_SLOT, () => {
          if (modernMounted || serviceValue(ctx, 'contextMenus')) return () => {}
          disposeLegacySidebar = ctx.slots.register({
            name: SIDEBAR_MENU_SLOT,
            id: SIDEBAR_MENU_ID,
            order: SIDEBAR_MENU_ORDER,
            ...seats(),
          }, makeSidebarDeleteMenuItem(rt))
          return () => {
            disposeEntry(disposeLegacySidebar)
            disposeLegacySidebar = null
          }
        })
      }

      ctx.effect(() => scheduleStaleClientStateSweep())
    }

    const inject = ['slots']

    /** Test-only hook (ignored by the loader): exercises the helpers headlessly. */
    const __test = {
      clearClientSessionState,
      sweepStaleClientState,
      resolveTargetFromStore,
      isMainSession,
      navigateAfterDelete,
      pickNextSessionId,
      pickCandidates,
      titleCandidates,
      validSessionId,
      formatDeleteError,
      lookupSummaryById,
      fetchWithTimeout,
    }

    return { apply, inject, __test }
  },
})
