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
 * plus one delayed residue sweep per start.
 *
 * The routes go through `connection.fetch`, which serves exact routes under
 * `/api/` with the host's own admission checks (origin fence + cookie/token, and
 * owner-only). A profile without the connection carrier simply has no HTTP
 * surface: the tools keep working.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { deleteSessionCore, listSessions, sweepOrphans } from './host/core.js'
import { DeleteError, MAX_REQUEST_BYTES } from './host/util.js'

export const name = 'chameleon-session-delete'
export const inject = ['tools']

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
          return json({ ok: false, error: error && error.message ? error.message : String(error) }, 500)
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
          return json({ ok: false, error: error && error.message ? error.message : String(error) }, statusOf(error))
        }
      },
    })
  })

  ctx.tools.register(defineTool({
    name: 'workbench_session_delete',
    description: 'Permanently delete one session: stops its agent, deletes its subagent sessions, removes scheduled tasks that target it, and clears the session log, projection cache and workspace accounting, plus spill files and attachments only that session referenced. There is no undo.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target session ID (bare or session- prefixed).' },
    },
    output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: value }] },
    async execute({ sessionId }) {
      try {
        const result = await deleteSessionCore(ctx, sessionId)
        const attachments = result.attachments
          ? `removed=${result.attachments.removed}, keptReferenced=${result.attachments.keptReferenced}, keptFresh=${result.attachments.keptFresh}${result.attachments.skipped ? ', skipped=incomplete-scan' : ''}`
          : 'not-scanned'
        return [
          `Deleted ${sessionId}.`,
          `Cascade: subagents=${result.cascade.subagents}, childSessions=${result.cascade.childSessions}, schedules=${result.cascade.schedules}`,
          `Storage: log=${result.dirRemoved}, projcache=${result.projRemoved}, workspace=${result.workspaceRemoved}`,
          `Agent: stopped=${result.stopped}, jobsStopped=${result.jobsStopped}, disposed=${result.agentDisposed}, flushed=${result.flushed}, detached=${result.detached}`,
          `Residue: spill=${result.spillRemoved}, attachments=${attachments}, emptyDirs=${result.emptyDirsRemoved}`,
        ].join('\n')
      } catch (error) {
        return `Delete failed: ${error && error.message ? error.message : String(error)}`
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'workbench_session_gc',
    description: 'Clean residue of half-deleted sessions: ghost ids in the workspace accounting, projection rows without a log, empty project directories, and (attachments=true) attachment blobs no session log references any more. Dry run unless dryRun:false.',
    parameters: {
      dryRun: { type: 'boolean', description: 'Report only (default true).' },
      attachments: { type: 'boolean', description: 'Also sweep orphaned attachment blobs (slower; default false).' },
    },
    output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: value }] },
    async execute({ dryRun = true, attachments = false }) {
      try {
        const result = await sweepOrphans(ctx, { dryRun, attachments })
        if (result.skipped) return `Skipped: ${result.reason || 'no session log directories found'}`
        const lines = [
          `${dryRun ? 'Dry run' : 'Applied'}: checked=${result.checked}, accounting=${result.accountingRemoved}, projRows=${result.projRowsRemoved}, emptyDirs=${result.emptyDirsRemoved}`,
        ]
        if (result.attachments) {
          lines.push(`Attachments: blobs=${result.attachments.blobs}, removed=${result.attachments.removed}, keptFresh=${result.attachments.keptFresh}, emptyDirs=${result.attachments.emptyDirs}${result.attachments.skipped ? ', skipped=incomplete-scan' : ''}`)
        }
        if (dryRun) lines.push('Run again with dryRun:false to apply.')
        return lines.join('\n')
      } catch (error) {
        return `GC failed: ${error && error.message ? error.message : String(error)}`
      }
    },
  }))

  // One delayed residue sweep per start: residue from older versions or manual
  // cleanup is invisible to the user until something lists it.
  ctx.inject(['storageDomain', 'workspaceRegistry'], (scope) => {
    scope.effect(() => {
      const timer = setTimeout(() => {
        sweepOrphans(scope, { dryRun: false }).catch(() => {})
      }, 10000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    })
  })
}
