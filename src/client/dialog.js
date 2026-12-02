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
import React from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { API_DELETE, API_LIST, EVENT } from './api.js'
import { translate, useLocaleRevision } from './locale.js'
import {
  contextMenusService,
  isMainSession,
  normalizeTitle,
  pickCandidates,
  pickNextSessionId,
  resolveTargetFromStore,
  sessionsService,
  titleCandidates,
  uiWorkspaceService,
  validSessionId,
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

export function DeleteSessionDialog(props) {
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
