#!/usr/bin/env node
/**
 * Headless smoke test for the plugin ENTRY: the two HTTP routes that
 * `src/index.js` registers, and the absence of any model tools.
 *
 * `src/index.js` imports nothing from DSH, so the entry loads exactly as a
 * `link:` install would. Everything runs for real against a throwaway DSH home
 * inside the repo.
 *
 * What it proves:
 *   1. both routes register under the documented names;
 *   2. the entry does not depend on the `tools` service or register model tools;
 *   3. a successful delete answers 200 with the structured report, a repeat
 *      answers 404 + `not-found`, a missing id answers 400, an oversized body
 *      answers 413, and an agent that will not settle answers 409 + its code and
 *      details (with the log untouched, then a retry through the route succeeds);
 *   4. the list route answers `{ ok: true, sessions }`;
 *   5. the start-time probe is read-only and disposes cleanly.
 *
 *   node test/smoke-entry.mjs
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

const { encodeSegment } = await import('../src/host/core.js')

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
}

const { apply, inject } = await import('../src/index.js')

console.log('plugin entry: routes only')
apply(ctx)

// --- registration ------------------------------------------------------------
check('registers the list route', routes.has('/api/chameleon.session.list'))
check('registers the delete route', routes.has('/api/chameleon.session.delete'))
check('declares no tools dependency', Array.isArray(inject) && !inject.includes('tools'), JSON.stringify(inject))
check('startup probe is armed and disposable', typeof startupDisposer === 'function')
if (typeof startupDisposer === 'function') startupDisposer()

const deleteRoute = routes.get('/api/chameleon.session.delete')
const listRoute = routes.get('/api/chameleon.session.list')
check('delete route opts into streaming body mode', deleteRoute.requestBody === 'streaming', String(deleteRoute.requestBody))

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

// No Content-Length: the handler must count actual streamed bytes itself.
const oversizedStream = new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode('{"sessionId":"'))
    controller.enqueue(new Uint8Array(70 * 1024).fill(0x61))
    controller.enqueue(new TextEncoder().encode('"}'))
    controller.close()
  },
})
const oversizedRequest = new Request('http://localhost/api/chameleon.session.delete', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: oversizedStream,
  duplex: 'half',
})
check('oversized fixture has no content-length', oversizedRequest.headers.get('content-length') === null, String(oversizedRequest.headers.get('content-length')))
const oversized = await deleteRoute.fetch(oversizedRequest)
const oversizedBody = await oversized.json().catch(() => ({}))
check('oversized streamed body answers 413', oversized.status === 413 && oversizedBody.error === 'request body too large', `${oversized.status} ${JSON.stringify(oversizedBody)}`)
const declaredOversized = await post({ sessionId: TARGET, padding: 'x'.repeat(70 * 1024) })
check('oversized declared body answers 413', declaredOversized.status === 413, String(declaredOversized.status))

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

// A retry through the public HTTP route succeeds once the live agent is gone.
agents.delete(STUCK)
const retried = await post({ sessionId: STUCK })
const retriedBody = await retried.json()
check('retry through the route succeeds after the agent is gone', retried.status === 200 && retriedBody.ok === true && retriedBody.complete === true, JSON.stringify(retriedBody))
check('the successful retry removes the previously kept log', !existsSync(stuckDir))

rmSync(TMP, { recursive: true, force: true })
console.log(failures === 0 ? '\nsmoke-entry: all checks passed' : `\nsmoke-entry: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
