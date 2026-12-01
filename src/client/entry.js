/**
 * Plugin entry (client half).
 *
 * `apply` wires three slots, adopts the locale / sessions / uiWorkspace services
 * (now or whenever they appear) and schedules one delayed stale-state sweep.
 *
 * Slot ids and orders are the shell's contract:
 *   conversation.session.header.actions   order 30   header trash button
 *   shell.overlay                         order 100  the single delete dialog
 *   sidebar.workspaces.session.menu.item  order 500  session-row "…" menu row
 *
 * `inject: ['slots']` only — the other services are optional here (a minimal
 * composition without a sidebar still gets the header button and the dialog),
 * so they are adopted through `ctx.get` / `ctx.inject` instead of gating apply.
 * Slot entries declare `locale: NS` so the renderer injects the `t` seat.
 */
import { DeleteSessionButton, SidebarDeleteMenuItem } from './buttons.js'
import { DeleteSessionDialog } from './dialog.js'
import { adoptLocale, localeService } from './locale.js'
import { adoptServices, resolveTargetFromStore } from './services.js'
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

  // The locale service drives the zh/en copy. Absent a deferred inject (minimal
  // compositions), `translate()` falls back to the built-in dictionaries.
  adoptLocale(ctx.get('locale'), ctx)
  if (!localeService()) {
    ctx.inject(['locale'], (scope) => {
      adoptLocale(scope.locale, ctx)
    })
  }

  const seats = () => (localeService() ? { locale: NS } : {})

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

  // ui-workspace declares this slot from 0.2.x on; on a runtime without the
  // declaration the inject simply never fires and the other entry points keep
  // working.
  ctx.slots.inject(SIDEBAR_MENU_SLOT, () => ctx.slots.register({
    name: SIDEBAR_MENU_SLOT,
    id: SIDEBAR_MENU_ID,
    order: SIDEBAR_MENU_ORDER,
    ...seats(),
  }, SidebarDeleteMenuItem))

  // Delayed once-per-load sweep: drop localStorage entries of sessions that no
  // longer exist on the host (deleted by an older version, by hand, or in
  // another window).
  scheduleStaleClientStateSweep()
}

export const inject = ['slots']

/** Test-only hook (ignored by the loader): exercises the helpers headlessly. */
export const __test = { clearClientSessionState, sweepStaleClientState, resolveTargetFromStore }
