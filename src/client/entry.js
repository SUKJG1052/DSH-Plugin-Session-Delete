/**
 * Plugin entry (client half).
 *
 * `apply` wires the header button, the single overlay dialog, and the session
 * context-menu actions (`ctx.contextMenus` for `session` + `sessionHeader`,
 * falling back to `sidebar.workspaces.session.menu.item` when `contextMenus`
 * is absent), adopts optional services (`locale`, `sessions`, `uiWorkspace`,
 * `workspaces`, `contextMenus`) and schedules one delayed stale-state sweep.
 */
import { DeleteSessionButton, SidebarDeleteMenuItem, registerSessionContextMenus } from './buttons.js'
import { DeleteSessionDialog } from './dialog.js'
import { adoptLocale, localeService, translate } from './locale.js'
import {
  adoptServices,
  isMainSession,
  pickCandidates,
  pickNextSessionId,
  resolveTargetFromStore,
  serviceValue,
  titleCandidates,
  validSessionId,
} from './services.js'
import { scheduleStaleClientStateSweep, clearClientSessionState, sweepStaleClientState } from './storage.js'

const SLOT = 'conversation.session.header.actions'
const ROW_ID = 'session-delete'
const OVERLAY_SLOT = 'shell.overlay'
const DIALOG_ID = 'session-delete-dialog'
const SIDEBAR_MENU_SLOT = 'sidebar.workspaces.session.menu.item'
const SIDEBAR_MENU_ID = 'session-delete:sidebar-menu-item'
const SIDEBAR_MENU_ORDER = 500
const NS = 'session-delete'

export function apply(ctx) {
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

export const inject = ['slots']

/** Test-only hook (ignored by the loader): exercises the helpers headlessly. */
export const __test = {
  clearClientSessionState,
  sweepStaleClientState,
  resolveTargetFromStore,
  isMainSession,
  pickNextSessionId,
  pickCandidates,
  titleCandidates,
  validSessionId,
}
