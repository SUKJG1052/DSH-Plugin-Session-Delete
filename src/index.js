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
import { deleteSessionCore, listSessions, sweepOrphans } from './host/core.js'
import { DeleteError, MAX_REQUEST_BYTES } from './host/util.js'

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

export const name = 'chameleon-session-delete'
export const inject = ['tools']

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })

const statusOf = (error) => (error instanceof DeleteError && typeof error.status === 'number' ? error.status : 500)

const messageOf = (error) => (error && error.message ? error.message : String(error))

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

function formatAttachments(report) {
  if (!report) return 'not-scanned'
  const base = `removed=${report.removed}, keptReferenced=${report.keptReferenced}, keptFresh=${report.keptFresh}`
  return report.skipped ? `${base}, skipped=incomplete-scan` : base
}

function formatSide(label, report) {
  const parts = [`${label}=${report.deleted}/${report.found}`]
  if (report.failed.length > 0) parts.push(`failed=${report.failed.length}`)
  if (report.skipped.length > 0) parts.push(`skipped=${report.skipped.length}`)
  if (!report.available) parts.push('service-unavailable')
  return parts.join(',')
}

/** Human summary: complete vs partial first, then each stage, then every failure. */
function formatDeleteReport(result) {
  const status = result.complete ? 'complete' : `PARTIAL — ${result.failures.length} item(s) failed`
  const lines = [
    `Deleted ${result.sessionId}: ${status}.`,
    `Agent: matched=${result.agent.matched}, cancel=${result.agent.cancelRequested}, idle=${result.agent.idle}, scope=${result.agent.scope}${result.agent.idleError ? ` (${result.agent.idleError})` : ''}${result.agent.scopeError ? ` (${result.agent.scopeError})` : ''}`,
    `Session: flushed=${result.flushed}, detached=${result.detached}, lease=${result.session.lease}`,
    `Cascade: ${formatSide('subagents', result.cascade.subagents)}; ${formatSide('schedules', result.cascade.schedules)}; childSessions=${result.cascade.childSessions}`,
    `Storage: log=${result.storage.logRemoved ? 'removed' : 'absent'}${result.storage.logVerified ? '+verified' : ' (unverified)'}, projcache=${result.storage.projRemoved ? 'removed' : 'absent'}, workspace=${result.storage.workspaceRemoved ? 'cleared' : 'unchanged'}`,
    `Residue: spill=${result.residue.spillRemoved}, attachments=${formatAttachments(result.residue.attachments)}, emptyDirs=${result.residue.emptyDirsRemoved}`,
  ]
  if (result.jobs.killed > 0 || result.jobs.failed.length > 0) {
    lines.push(`Jobs: killed=${result.jobs.killed}, failed=${result.jobs.failed.length}`)
  }
  if (result.warnings.length > 0) lines.push(`Warnings: ${result.warnings.join(', ')}`)
  if (result.skipped.length > 0) {
    lines.push(`Skipped: ${result.skipped.map((entry) => `${entry.stage}${entry.id ? `(${entry.id})` : ''}=${entry.reason}`).join(', ')}`)
  }
  if (result.failures.length > 0) {
    lines.push('Failures (rerun the delete to retry them; data already removed cannot be restored):')
    for (const failure of result.failures) {
      lines.push(`- ${failure.stage}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
    }
  }
  return lines.join('\n')
}

/** A thrown delete never means "fully deleted": say where it stopped. */
function formatDeleteFailure(error) {
  const lines = [`Delete failed: ${messageOf(error)}`]
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') lines.push(`Code: ${error.code}`)
    const details = error.details
    if (details && typeof details === 'object') {
      if (details.stage) lines.push(`Stopped at: ${details.stage} — no later step ran.`)
      if (details.agent) lines.push(`Agent: matched=${details.agent.matched}, idle=${details.agent.idle}, scope=${details.agent.scope}`)
      if (details.session && details.session.lease) lines.push(`Session lease: ${details.session.lease}`)
      if (details.cascade) {
        lines.push(`Cascade before the failure: childSessions=${details.cascade.childSessions}, schedules=${details.cascade.schedules ? details.cascade.schedules.deleted : 0}`)
      }
      if (Array.isArray(details.remaining) && details.remaining.length > 0) {
        lines.push(`Still on disk: ${details.remaining.join(', ')}`)
      }
      if (Array.isArray(details.failed) && details.failed.length > 0) {
        lines.push(`File errors: ${details.failed.map((entry) => `${entry.path || entry.id || '?'} (${entry.error})`).join(', ')}`)
      }
    }
  }
  return lines.join('\n')
}

function formatGcReport(result, dryRun) {
  if (result.skipped) return `Skipped: ${result.reason || 'nothing to sweep'}`
  const candidateProj = result.candidates.projRows.length
  const candidateAccounting = result.candidates.accounting.length
  const candidateDirs = result.candidates.emptyDirs.length
  const lines = [
    `${dryRun ? 'Dry run' : 'Applied'}: sessionDirs=${result.scan.sessionDirs}, checked=${result.candidates.checked}`,
    `Candidates: projRows=${candidateProj}, accounting=${candidateAccounting}, emptyDirs=${candidateDirs}`,
    `${dryRun ? 'Would remove' : 'Removed'}: projRows=${dryRun ? candidateProj : result.removed.projRows}, accounting=${dryRun ? candidateAccounting : result.removed.accounting}, emptyDirs=${dryRun ? candidateDirs : result.removed.emptyDirs}`,
  ]
  const attachments = result.candidates.attachments
  if (attachments) {
    const label = dryRun ? 'Attachment candidates' : 'Attachments'
    lines.push(`${label}: blobs=${attachments.blobs}, ${dryRun ? 'candidates' : 'removed'}=${dryRun ? attachments.candidates : attachments.removed}, keptFresh=${attachments.keptFresh}, emptyDirs=${attachments.emptyDirs}${attachments.skipped ? `, skipped=incomplete-scan (${attachments.reason || 'unknown'})` : ''}`)
  }
  if (result.incomplete) lines.push(`Incomplete: ${result.reason || 'part of the scan could not be verified; affected parts were skipped'}`)
  if (result.failures.length > 0) {
    lines.push('Failures:')
    for (const failure of result.failures) lines.push(`- ${failure.part}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
  }
  if (dryRun) lines.push('Run again with dryRun:false to apply.')
  return lines.join('\n')
}

export function apply(ctx) {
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
