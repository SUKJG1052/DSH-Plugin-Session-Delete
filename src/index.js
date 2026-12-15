/**
 * dsh-plugin-session-delete — host entry.
 *
 * Registers the two HTTP routes and two model tools and owns the read-only
 * startup probe. Host implementation lives in responsibility-focused native ESM
 * modules under ./host/; this entry is the composition root. No build step.
 */
import { DeleteError, encodeSegment, messageOf } from './host/core.js'
import { deleteSessionCore } from './host/delete-session.js'
import { listSessions, sweepOrphans } from './host/sessions.js'
import { formatDeleteFailure, formatDeleteReport, formatGcReport } from './host/presentation.js'

/** Largest delete request body accepted (the payload is one session id). */
const MAX_REQUEST_BYTES = 64 * 1024

// ============================================================================
// 7. Plugin entry: routes, tools and start probe
// ============================================================================

/**
 * Plugin entry (host half).
 *
 * Registers
 *   GET/HEAD /api/chameleon.session.list   — session list for the client's title→id
 *                                            resolution and its stale-state sweep
 *   POST     /api/chameleon.session.delete — the delete the dialog calls
 * and two model tools:
 *   workbench_session_delete               — delete one session (with cascade)
 *   workbench_session_gc                   — clean residue, dry run by default
 * plus one read-only residue probe per start.
 *
 * The routes go through `connection.fetch`, which serves exact routes under
 * `/api/` with the host's own admission checks (origin fence + cookie/token, and
 * owner-only). A profile without the connection carrier simply has no HTTP
 * surface: the tools keep working.
 *
 * Nothing destructive runs on its own: the start-time probe only reports what a
 * user-initiated `workbench_session_gc` would clean, keeping the dry-run → apply
 * two-step flow in human hands.
 */

/**
 * Tool definitions are registered as plain `ToolDefinition` objects.
 *
 * DSH 0.3 resolves a plugin's bare `@deepseek-ai/*` imports from the plugin's
 * own module path, and a `link:` install has no such path — that made an
 * `import { defineTool } from '@deepseek-ai/dsh-tools'` fail the whole host half
 * with ERR_MODULE_NOT_FOUND. `defineTool` only converts a parameter spec into
 * JSON Schema and rejects invalid arguments, so both are done here instead: the
 * plugin stays dependency-free and loads from any install layout.
 */
function defineModelTool({ name, description, parameters, execute }) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters || {})) {
    properties[key] = { type: spec.type, description: spec.description }
    if (spec.required === true) required.push(key)
  }
  // Same shape DSH's own `defineTool` compiles a parameter spec into: an
  // object-rooted schema with no extra required keys when nothing is required.
  const schema = { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
  return {
    name,
    description,
    parameters: schema,
    output: {
      schema: { type: 'string' },
      render: (args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const value = await execute(args || {})
      return typeof value === 'string' ? value : String(value)
    },
  }
}

/** The argument violations the host would have rejected, in one plain sentence. */
function invalidArgs(name, violations) {
  return `${name} rejected its arguments: ${violations.join('; ')}`
}

const name = 'chameleon-session-delete'
const inject = ['tools']

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

const statusOf = (error) => (error instanceof DeleteError && typeof error.status === 'number' ? error.status : 500)

/** Reject an oversized body before it is buffered. */
function bodyTooLarge(request) {
  const header = request.headers.get('content-length')
  if (header === null) return false
  const length = Number(header)
  return Number.isFinite(length) && length > MAX_REQUEST_BYTES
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
      requestBody: 'buffered',
      fetch: async (request) => {
        if (bodyTooLarge(request)) return json({ ok: false, error: 'request body too large' }, 413)
        let sessionId
        try {
          const body = await request.json()
          sessionId = body && body.sessionId
        } catch {
          return json({ ok: false, error: 'invalid JSON body' }, 400)
        }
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

  ctx.tools.register(defineModelTool({
    name: 'workbench_session_delete',
    description: 'Permanently delete one session: stops its agent (aborting if it cannot be proven idle), deletes its subagent sessions, removes scheduled tasks that target it, and clears the session log, projection cache and workspace accounting, plus spill files and attachments only that session referenced. Returns complete or PARTIAL with per-item failures; there is no undo.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target session ID (bare or session- prefixed).' },
    },
    async execute({ sessionId }) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        return invalidArgs('workbench_session_delete', ['sessionId must be a non-empty string'])
      }
      try {
        return formatDeleteReport(await deleteSessionCore(ctx, sessionId))
      } catch (error) {
        return formatDeleteFailure(error)
      }
    },
  }))

  ctx.tools.register(defineModelTool({
    name: 'workbench_session_gc',
    description: 'Clean residue of half-deleted sessions: ghost ids in the workspace accounting, projection rows without a log, empty project directories, and (attachments=true) attachment blobs no session log references any more. Reports candidates, actual removals and failures separately; skipped entirely when the sessions root cannot be read. Dry run unless dryRun:false.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Report only (default true).' },
      attachments: { type: 'boolean', description: 'Also sweep orphaned attachment blobs (slower; default false).' },
    },
    async execute({ dryRun = true, attachments = false }) {
      if (typeof dryRun !== 'boolean' || typeof attachments !== 'boolean') {
        return invalidArgs('workbench_session_gc', ['dryRun and attachments must be booleans'])
      }
      try {
        return formatGcReport(await sweepOrphans(ctx, { dryRun, attachments }), dryRun)
      } catch (error) {
        return `GC failed: ${messageOf(error)}`
      }
    },
  }))

  // One read-only probe per start: residue from older versions or manual cleanup
  // is invisible to the user until something lists it. It never applies changes —
  // cleanup stays a user-initiated, dry-run-first tool call.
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
              scope.logger.info(`chameleon-session-delete: ${total} residue item(s) found; run workbench_session_gc (dry run first, then dryRun:false) to clean them`)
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

// Internal exports remain available to the local regression harness; the plugin
// loader only reads name / inject / apply. They are the same public module API
// as v2.4.0.
export { name, inject, apply, deleteSessionCore, listSessions, sweepOrphans, encodeSegment }
