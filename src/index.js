/**
 * dsh-plugin-session-delete — host entry.
 *
 * Registers the two HTTP routes used by the client UI and owns the read-only
 * startup probe. Host implementation lives in responsibility-focused native ESM
 * modules under ./host/; this entry is the composition root. No build step.
 */
import { DeleteError, messageOf } from './host/core.js'
import { deleteSessionCore } from './host/delete-session.js'
import { listSessions, sweepOrphans } from './host/sessions.js'

/** Largest delete request body accepted (the payload is one session id). */
const MAX_REQUEST_BYTES = 64 * 1024

/**
 * Plugin entry (host half): HTTP routes and start probe.
 *
 * Registers
 *   GET/HEAD /api/chameleon.session.list   — session list for the client's title→id
 *                                            resolution and its stale-state sweep
 *   POST     /api/chameleon.session.delete — the delete the dialog calls
 * plus one read-only residue probe per start.
 *
 * The routes go through `connection.fetch`, which serves exact routes under
 * `/api/` with the host's own admission checks (origin fence + cookie/token, and
 * owner-only). A profile without the connection carrier simply has no HTTP
 * surface. The plugin registers no model tools and does not depend on the
 * `tools` service.
 *
 * Nothing destructive runs on its own: the start-time probe only reads and logs.
 */

const name = 'chameleon-session-delete'
const inject = []

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

const statusOf = (error) => (error instanceof DeleteError && typeof error.status === 'number' ? error.status : 500)

/**
 * Read a JSON body with a real streaming byte ceiling. The delete route opts
 * into `connection.fetch`'s `streaming` requestBody mode, so DSH's HTTP bridge
 * hands us the raw request stream instead of first buffering it up to its own
 * 300 MiB cap. We count actual bytes while reading and stop as soon as the
 * 64 KiB budget is exceeded; Content-Length is only an early fast path (a
 * missing or false header cannot bypass the counted limit).
 *
 * @returns `{ ok: true, value }` or `{ ok: false, status: 400 | 413, error }`.
 */
async function readJsonLimited(request, maxBytes) {
  const header = request.headers.get('content-length')
  if (header !== null) {
    const declared = Number(header)
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: 'request body too large' }
    }
  }
  if (!request.body || typeof request.body.getReader !== 'function') {
    return { ok: false, status: 400, error: 'invalid JSON body' }
  }
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) {
        try { await reader.cancel() } catch { /* stream already closed */ }
        return { ok: false, status: 400, error: 'invalid request body' }
      }
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* stream already closed */ }
        return { ok: false, status: 413, error: 'request body too large' }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, status: 400, error: 'invalid request body' }
  }
  try {
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  } catch {
    return { ok: false, status: 400, error: 'invalid JSON body' }
  }
}

/** `{ ok:false, error, code, details }` so a caller can tell why and how far it got. */
function errorBody(error) {
  const body = { ok: false, error: messageOf(error) }
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') body.code = error.code
    if (error.details !== null && error.details !== undefined) body.details = error.details
  }
  return body
}

function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    scope.connection.fetch.register({
      path: '/api/chameleon.session.list',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return json({ ok: true, sessions: await listSessions(ctx) })
        } catch (error) {
          return json(errorBody(error), 500)
        }
      },
    })

    scope.connection.fetch.register({
      path: '/api/chameleon.session.delete',
      methods: ['POST'],
      // Streaming mode keeps DSH's bridge from buffering the body under its
      // 300 MiB global cap before this handler can enforce its 64 KiB limit.
      requestBody: 'streaming',
      fetch: async (request) => {
        const body = await readJsonLimited(request, MAX_REQUEST_BYTES)
        if (!body.ok) return json({ ok: false, error: body.error }, body.status)
        const sessionId = body.value && body.value.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return json({ ok: false, error: 'sessionId required' }, 400)
        }
        try {
          return json(await deleteSessionCore(ctx, sessionId))
        } catch (error) {
          return json(errorBody(error), statusOf(error))
        }
      },
    })
  })

  // One read-only probe per start: residue from older versions or manual cleanup
  // may otherwise go unnoticed. It only reads and logs and never applies changes.
  ctx.inject(['storageDomain', 'workspaceRegistry'], (scope) => {
    scope.effect(() => {
      const timer = setTimeout(() => {
        sweepOrphans(scope, { dryRun: true })
          .then((report) => {
            if (report.skipped || report.incomplete) return
            const total = report.candidates.projRows.length
              + report.candidates.accounting.length
              + report.candidates.emptyDirs.length
            if (total === 0) return
            try {
              scope.logger.info(`chameleon-session-delete: ${total} residue item(s) found during the read-only startup check`)
            } catch {
              /* logging is optional */
            }
          })
          .catch(() => { /* a probe never fails the plugin */ })
      }, 10000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    })
  })
}

// The loader only consumes these three exports. Tests import implementation
// modules directly; keeping this surface small stops entry helpers becoming an
// accidental second public API.
export { name, inject, apply }
