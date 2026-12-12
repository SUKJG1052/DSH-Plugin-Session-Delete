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
import React from 'react'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { EVENT } from './api.js'
import { ContextMenuTrashIcon, TrashIcon } from './icons.js'
import { translate, useLocaleRevision } from './locale.js'
import { serviceValue, sessionsService } from './services.js'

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

export function DeleteSessionButton(props) {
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

export function SidebarDeleteMenuItem(props) {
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
export function registerSessionContextMenus(scope, slots, t) {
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
