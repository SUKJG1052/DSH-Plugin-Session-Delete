/**
 * HTTP endpoints the client half talks to.
 *
 * The host registers them through `connection.fetch.register` (DSH 0.2.2-rc.5
 * gateway), which serves everything under `/api/<namespace>.<method>`. Paths are
 * absolute here on purpose: a relative `api/…` would resolve against whatever
 * the shell's current route is.
 */
export const API_LIST = '/api/chameleon.session.list'
export const API_DELETE = '/api/chameleon.session.delete'

/**
 * In-page channel between the entry points and the single delete dialog: both
 * the header button and the sidebar row dispatch it, the `shell.overlay`
 * occupant listens. Going through an event (instead of shared state) is what
 * keeps the sidebar menu from switching the conversation when it opens the
 * dialog.
 */
export const EVENT = 'chameleon:delete-session'
