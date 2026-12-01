/**
 * HTTP endpoints the client half talks to.
 *
 * The host registers them through `connection.fetch.register` (DSH 0.2.2-rc.5
 * gateway), which serves everything under `/api/<namespace>.<method>`. Paths are
 * document-relative here on purpose: DSH mounts web apps at a document base
 * (including reverse-proxy subpaths), so `api/...` resolves against the shell
 * document base without leaking out of subpath mounts.
 */
export const API_LIST = 'api/chameleon.session.list'
export const API_DELETE = 'api/chameleon.session.delete'

/**
 * In-page channel between the entry points and the single delete dialog: both
 * the header button and the context-menu / sidebar entries dispatch it, and the
 * `shell.overlay` occupant listens. Going through an event (instead of shared
 * state) keeps menu triggers from switching the active conversation when opening
 * the dialog.
 */
export const EVENT = 'chameleon:delete-session'
