/**
 * Entry points.
 *
 *   DeleteSessionButton    — the session header trash button
 *                            (`conversation.session.header.actions`, order 30);
 *                            reads the row's running state from the sessions store
 *                            so the tooltip can warn before the click.
 *   SidebarDeleteMenuItem  — the sidebar session-row "…" menu row
 *                            (`sidebar.workspaces.session.menu.item`, order 500,
 *                            below the shipped pin 100 / rename 200 / fork 300 /
 *                            archive 400); the slot hands it the row's sessionId
 *                            and the `useMenuOpenState` hook that dismisses it.
 *
 * Neither one deletes: both dispatch `chameleon:delete-session`, so opening the
 * dialog from the sidebar never switches the conversation, and the confirm step
 * lives in exactly one place.
 */
import React from 'react'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { EVENT } from './api.js'
import { TrashIcon } from './icons.js'
import { translate, useLocaleRevision } from './locale.js'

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

export function DeleteSessionButton(props) {
  const { sessionId, useSessions } = props
  const t = (props && props.t) || translate
  useLocaleRevision()
  const sessions = useSessions ? useSessions((state) => state) : undefined
  const summary = sessions && sessions.byId ? sessions.byId[sessionId] : undefined
  const running = summary ? summary.running === true : false

  const openDialog = useCallback(() => {
    window.dispatchEvent(new CustomEvent(EVENT, {
      detail: {
        sessionId,
        title: summary && summary.title ? summary.title : null,
        running,
      },
    }))
  }, [sessionId, summary, running])

  return h('button', {
    type: 'button',
    title: running ? t('button.titleRunning') : t('button.title'),
    'aria-label': t('button.title'),
    style: btnStyle,
    onClick: openDialog,
  }, h(TrashIcon, { size: 16 }))
}

export function SidebarDeleteMenuItem(props) {
  const t = (props && props.t) || translate
  useLocaleRevision()
  const sessionId = props && props.sessionId ? props.sessionId : null
  const title = props && props.displayTitle ? props.displayTitle : null
  // Supplied by the slot's hook context; absent when a composition declares the
  // slot without the menu-open hook.
  const useMenuOpenState = props && typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState : null
  const menuState = useMenuOpenState ? useMenuOpenState() : null
  const setMenuOpen = menuState && typeof menuState[1] === 'function' ? menuState[1] : null

  const onSelect = useCallback(() => {
    if (setMenuOpen) setMenuOpen(false)
    window.dispatchEvent(new CustomEvent(EVENT, {
      detail: { sessionId, title, running: false },
    }))
  }, [sessionId, title, setMenuOpen])

  return h(MenuItemButton, {
    icon: h(TrashIcon, { size: 16 }),
    danger: true,
    separatorBefore: true,
    onSelect,
  }, t('menu.delete'))
}
