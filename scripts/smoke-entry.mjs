#!/usr/bin/env node
/**
 * Headless smoke test for the plugin ENTRY: the two HTTP routes and the two model
 * tools that `src/index.js` registers.
 *
 * `src/index.js` imports nothing from DSH: tool definitions are built as plain
 * `ToolDefinition` objects (JSON Schema parameters plus an output renderer), so
 * the entry loads exactly as a `link:` install would — no host package has to be
 * resolvable from the plugin path. Everything runs for real against a throwaway
 * DSH home inside the repo.
 *
 * What it proves:
 *   1. both routes and both tools register under the documented names, with
 *      machine-readable JSON Schema parameters and a text output renderer;
 *   2. a successful delete answers 200 with the structured report, a repeat
 *      answers 404 + `not-found`, a missing id answers 400, an oversized body
 *      answers 413, and an agent that will not settle answers 409 + its code and
 *      details (with the log untouched);
 *   3. the list route answers `{ ok: true, sessions }`;
 *   4. `workbench_session_delete` renders complete, the failure code and where it
 *      stopped; `workbench_session_gc` defaults to a dry run and lists
 *      candidates;
 *   5. the start-time probe is read-only and disposes cleanly.
 *
 *   node scripts/smoke-entry.mjs
 */
import { existsSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const TMP = join(ROOT, '.tmp-test')
const HOME = join(TMP, 'entry-home')
const PROJECT = '--C-Users-entry-project--'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    failures += 1
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

rmSync(TMP, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
process.env.DSH_HOME = HOME

// --- fixture -----------------------------------------------------------------
const OLD = new Date(Date.now() - 40 * 60 * 1000)
const TARGET = 'aaaaaaaa-1111-2222-3333-444444444444'
const STUCK = 'bbbbbbbb-1111-2222-3333-444444444444'

function encodeLog(lines) {
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
  const half = Math.max(1, Math.floor(text.length / 2))
  const parts = [text.slice(0, half), text.slice(half)].filter(Boolean)
  if (typeof zlib.zstdCompressSync !== 'function') return Buffer.from(text, 'utf8')
  return Buffer.concat(parts.map((part) => zlib.zstdCompressSync(Buffer.from(part, 'utf8'))))
}

const { encodeSegment } = await import('../src/host/util.js')

function writeSession(id, lines = [{ type: 'message' }]) {
  const dir = join(HOME, 'sessions', PROJECT, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, encodeLog(lines))
  utimesSync(file, OLD, OLD)
  return dir
}

const targetDir = writeSession(TARGET)
const stuckDir = writeSession(STUCK)
// One surviving session keeps the residue sweep a real scan instead of "no dirs".
writeSession('cccccccc-1111-2222-3333-444444444444')

// --- fake plugin context -----------------------------------------------------
const routes = new Map()
const tools = new Map()
const log = { info: [] }
const pinned = new Set([TARGET, STUCK])
const agents = new Map()

const services = {
  connection: {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
      },
    },
  },
  storageDomain: {
    get: (domain) => (domain === 'session_projcache'
      ? { table: () => ({ entries: () => [], get: () => undefined, delete: () => {} }) }
      : null),
  },
  workspaceRegistry: {
    get pinnedSessionIds() { return [...pinned] },
    get archivedSessionIds() { return [] },
    list: () => [],
    unpinSession: (id) => { pinned.delete(id); return Promise.resolve() },
    unarchiveSession: () => Promise.resolve(),
  },
  agents: { get: (id) => agents.get(id) },
}

let startupDisposer = null
const effectOf = (fn) => {
  const disposer = fn()
  if (typeof disposer === 'function') startupDisposer = disposer
  return disposer || (() => {})
}
const ctx = {
  get: (name) => services[name],
  inject(names, callback) {
    if (!names.every((name) => Boolean(services[name]))) return
    // A Cordis inject scope is a live context: services plus the effect/logger API.
    const scope = { effect: effectOf, logger: { info: (message) => { log.info.push(String(message)) } } }
    for (const name of names) scope[name] = services[name]
    callback(scope)
  },
  effect: effectOf,
  logger: { info: (message) => { log.info.push(String(message)) } },
  tools: {
    register: (definition) => {
      tools.set(definition.name, definition)
      return () => {}
    },
  },
}

const { apply } = await import('../src/index.js')

console.log('plugin entry: routes + tools')
apply(ctx)

// --- registration ------------------------------------------------------------
check('registers the list route', routes.has('/api/chameleon.session.list'))
check('registers the delete route', routes.has('/api/chameleon.session.delete'))
check('registers workbench_session_delete', tools.has('workbench_session_delete'))
check('registers workbench_session_gc', tools.has('workbench_session_gc'))
check('startup probe is armed and disposable', typeof startupDisposer === 'function')
if (typeof startupDisposer === 'function') startupDisposer()

const deleteRoute = routes.get('/api/chameleon.session.delete')
const listRoute = routes.get('/api/chameleon.session.list')

// The registered shape must be a plain DSH ToolDefinition: JSON Schema
// parameters (the host validates with them) and a text output renderer.
const deleteDefinition = tools.get('workbench_session_delete')
const gcDefinition = tools.get('workbench_session_gc')
check('delete tool parameters are JSON Schema',
  deleteDefinition?.parameters?.type === 'object'
    && deleteDefinition.parameters.properties?.sessionId?.type === 'string'
    && Array.isArray(deleteDefinition.parameters.required)
    && deleteDefinition.parameters.required.includes('sessionId'),
  JSON.stringify(deleteDefinition?.parameters))
check('gc tool parameters are JSON Schema',
  gcDefinition?.parameters?.type === 'object'
    && gcDefinition.parameters.properties?.dryRun?.type === 'boolean'
    && gcDefinition.parameters.properties?.attachments?.type === 'boolean'
    && gcDefinition.parameters.required === undefined,
  JSON.stringify(gcDefinition?.parameters))
check('tools declare a text output renderer',
  deleteDefinition?.output?.schema?.type === 'string'
    && Array.isArray(deleteDefinition.output.render({ sessionId: TARGET }, 'text'))
    && deleteDefinition.output.render({ sessionId: TARGET }, 'text')[0]?.type === 'text',
  JSON.stringify(deleteDefinition?.output?.schema))
const rejected = await deleteDefinition.execute({ sessionId: 42 })
check('delete tool rejects a non-string sessionId without acting', /rejected its arguments/.test(rejected), rejected)

const post = (body) => deleteRoute.fetch(new Request('http://localhost/api/chameleon.session.delete', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
}))

// --- list route --------------------------------------------------------------
const listed = await listRoute.fetch(new Request('http://localhost/api/chameleon.session.list'))
const listedBody = await listed.json()
check('list route answers ok', listed.status === 200 && listedBody.ok === true && Array.isArray(listedBody.sessions), JSON.stringify(listedBody))

// --- delete route ------------------------------------------------------------
const missingId = await post({})
const missingBody = await missingId.json()
check('missing sessionId answers 400', missingId.status === 400 && missingBody.ok === false, `${missingId.status} ${JSON.stringify(missingBody)}`)

const badJson = await post('{not json')
check('invalid JSON answers 400', badJson.status === 400, String(badJson.status))

const oversized = await deleteRoute.fetch({
  headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(1024 * 1024) : null) },
  json: async () => ({ sessionId: TARGET }),
})
check('oversized body answers 413', oversized.status === 413, String(oversized.status))

const deleted = await post({ sessionId: TARGET })
const deletedBody = await deleted.json()
check('successful delete answers 200 + ok', deleted.status === 200 && deletedBody.ok === true, `${deleted.status} ${JSON.stringify(deletedBody)}`)
check('report carries complete and storage', deletedBody.complete === true && deletedBody.storage.logVerified === true, JSON.stringify(deletedBody.storage))
check('report carries the cascade shape', Boolean(deletedBody.cascade && deletedBody.cascade.subagents && deletedBody.cascade.schedules), JSON.stringify(deletedBody.cascade))
check('removes the log through the route', !existsSync(targetDir))

const repeated = await post({ sessionId: TARGET })
const repeatedBody = await repeated.json()
check('repeat delete answers 404 + not-found', repeated.status === 404 && repeatedBody.code === 'not-found', `${repeated.status} ${JSON.stringify(repeatedBody)}`)

// An agent that refuses to settle must abort before anything is deleted.
agents.set(STUCK, {
  cancel() {},
  whenIdle: () => Promise.reject(new Error('idle refused')),
  ctx: { fiber: { dispose: () => Promise.resolve() } },
})
const blocked = await post({ sessionId: STUCK })
const blockedBody = await blocked.json()
check('a stuck agent answers 409 + code', blocked.status === 409 && blockedBody.code === 'agent-idle-error', `${blocked.status} ${JSON.stringify(blockedBody)}`)
check('the 409 says nothing was deleted', /nothing was deleted/.test(blockedBody.error || ''), blockedBody.error)
check('the 409 carries structured details', Boolean(blockedBody.details && blockedBody.details.stage === 'stop'), JSON.stringify(blockedBody.details))
check('the 409 keeps the log', existsSync(stuckDir))

// --- model tools -------------------------------------------------------------
const deleteTool = tools.get('workbench_session_delete')
const gcTool = tools.get('workbench_session_gc')

const failedText = await deleteTool.execute({ sessionId: STUCK })
check('delete tool surfaces the failure code', /Code: agent-idle-error/.test(failedText), failedText.split('\n').slice(0, 3).join(' | '))
check('delete tool says where it stopped', /Stopped at: stop/.test(failedText), failedText)

agents.delete(STUCK)
const okText = await deleteTool.execute({ sessionId: STUCK })
check('delete tool reports a complete delete', /Deleted .*: complete\./.test(okText), okText.split('\n')[0])
check('delete tool lists the agent/cascade/storage stages', /Agent: matched=/.test(okText) && /Cascade: /.test(okText) && /Storage: /.test(okText), okText)

const missingText = await deleteTool.execute({ sessionId: TARGET })
check('delete tool reports a missing session instead of pretending', /Delete failed: session not found/.test(missingText), missingText.split('\n')[0])

const gcText = await gcTool.execute({})
check('gc tool defaults to a dry run', /^Dry run:/m.test(gcText), gcText.split('\n')[0])
check('gc tool lists candidates', /Candidates:/m.test(gcText), gcText)
check('gc tool tells the user how to apply', /dryRun:false/.test(gcText), gcText)

console.log(failures === 0 ? '\nsmoke-entry: all checks passed' : `\nsmoke-entry: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
