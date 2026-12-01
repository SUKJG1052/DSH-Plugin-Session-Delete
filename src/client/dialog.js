/**
 * The one delete confirmation dialog, rendered as a `shell.overlay` occupant.
 *
 * It is state-driven, not prop-driven: the header button and context-menu
 * contributions dispatch `chameleon:delete-session` with `{sessionId, title, running}`,
 * and this component owns target resolution, mandatory acknowledgement, busy
 * state, and post-delete navigation via public `sessions.list` (`retainedBy.mainView`)
 * and `uiWorkspace.openSession` / `uiWorkspace.startSession`.
 */
import React from 'react'
import { API_DELETE, API_LIST, EVENT } from './api.js'
import { translate, useLocaleRevision } from './locale.js'
import {
  contextMenusService,
  isMainSession,
  normalizeTitle,
  pickNextSessionId,
  resolveTargetFromStore,
  sessionsService,
  stripForkSuffix,
  uiWorkspaceService,
  workspacesService,
} from './services.js'
import { clearClientSessionState } from './storage.js'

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

/** Fall back to the host list when the client store does not know the title. */
function lookupOnHost(want, settle) {
  Promise.resolve(fetch(API_LIST))
    .then((response) => response.json())
    .then((data) => {
      let found = null
      if (data && data.ok && Array.isArray(data.sessions)) {
        const wantBase = stripForkSuffix(want)
        for (const session of data.sessions) {
          if (!session.title) continue
          const title = normalizeTitle(session.title)
          if (title === want
            || (wantBase && stripForkSuffix(title) === wantBase)
            || title.indexOf(want) >= 0
            || want.indexOf(title) >= 0) {
            found = session
            break
          }
        }
      }
      settle(found
        ? { sessionId: found.sessionId, title: found.title, running: found.running === true, notFound: false }
        : { sessionId: null, title: want, running: false, notFound: true })
    })
    .catch(() => {
      settle({ sessionId: null, title: want, running: false, notFound: true })
    })
}

export function DeleteSessionDialog(props) {
  const t = (props && props.t) || translate
  useLocaleRevision()
  const [target, setTarget] = useState(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const openWith = useCallback((resolved) => {
    setTarget(resolved)
    setAcknowledged(false)
    setError(null)
    setBusy(false)
  }, [])

  useEffect(() => {
    const handler = (event) => {
      const detail = event && event.detail ? event.detail : {}
      const resolved = resolveTargetFromStore(detail)
      if (resolved) {
        openWith(resolved)
        return
      }
      // Store miss: ask the host for projection-cache titles, and surface a
      // not-found dialog if that fails too — a click is never silent.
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
    if (busy || !acknowledged || !target || !target.sessionId) return
    setBusy(true)
    setError(null)
    fetch(API_DELETE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: target.sessionId }),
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
        const deletedCurrent = isMainSession(target.sessionId, beforeSnapshot, workspace)

        setTarget(null)
        try { clearClientSessionState(target.sessionId) } catch { /* best-effort */ }
        if (Array.isArray(data.cascade && data.cascade.deletedChildIds)) {
          for (const childId of data.cascade.deletedChildIds) {
            try { clearClientSessionState(childId) } catch { /* best-effort */ }
          }
        }
        try {
          if (menuService && typeof menuService.notify === 'function') {
            menuService.notify(t('toast.deleted'), true)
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
            const next = pickNextSessionId(target.sessionId, snapshot, archivedIds)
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
        setBusy(false)
        setError(reason && reason.message ? reason.message : String(reason))
      })
  }, [busy, acknowledged, target, t])

  if (!target) return null

  const name = target.title || t('dialog.untitled')
  const description = target.notFound
    ? t('dialog.notFoundDesc')
    : target.running
      ? t('dialog.runningDesc')
      : t('dialog.deleteDesc')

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
        disabled: busy || !acknowledged || !target.sessionId,
        onClick: confirm,
        style: { ...dangerBtnStyle, ...(busy || !acknowledged || !target.sessionId ? { opacity: 0.5, cursor: 'default' } : {}) },
      }, busy ? t('dialog.confirming') : t('dialog.confirm')),
    ],
  }, [
    h('div', { key: 'meta', style: metaStyle },
      t('dialog.session'), name,
      target.sessionId
        ? h(React.Fragment, null,
          h('br'),
          t('dialog.sessionId'), target.sessionId)
        : null),
    target.running
      ? h('div', { key: 'warn', style: warnStyle }, t('dialog.runningWarn'))
      : null,
    h('label', { key: 'ack', style: optStyle },
      h('input', {
        type: 'checkbox',
        checked: acknowledged,
        disabled: busy,
        onChange: (event) => setAcknowledged(event.target.checked),
      }),
      t('dialog.ack')),
    busy ? h('div', { key: 'busy', style: statusStyle }, t('dialog.deleting')) : null,
    error ? h('div', { key: 'err', style: errStyle, role: 'alert' }, error) : null,
  ])
}
