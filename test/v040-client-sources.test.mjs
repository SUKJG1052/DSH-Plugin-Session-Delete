/**
 * DSH 0.4.0 client-contract regression tests.
 *
 * Two facts about the 0.4.0 Client that the plugin must survive:
 *
 *   1. The main view is marked by *declaration-merged* retention keys, not by the
 *      base contract. `@deepseek-ai/dsh-client-ui-workspace` augments
 *      `SessionReferenceSourceMap` with `mainView` and is the only package that
 *      declares the `conversation` retain facet, so
 *      `retain(target, { source: 'mainView', facets: { conversation: true } })`
 *      is what the shell records for the Session on screen. Those keys are
 *      absent from the published base interface, so the plugin must read them
 *      defensively and must still behave when a store does not expose them.
 *
 *   2. `uiWorkspace` exposes `openSession` and `startSession`, but *not*
 *      `clearMain` and *not* `mainReference`; `clearMain()` is private to the
 *      Workspace navigation class and `mainReference` is internal state. Post-delete
 *      navigation may therefore only use the two public entry points.
 *
 *   node --test test/v040-client-sources.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import vm from 'node:vm'

const CLIENT_PATH = fileURLToPath(new URL('../src/client.js', import.meta.url))

function createMemoryStorage() {
  const entries = new Map()
  return {
    get length() { return entries.size },
    key(index) { return Array.from(entries.keys())[index] ?? null },
    getItem(key) { return entries.has(key) ? entries.get(key) : null },
    setItem(key, value) { entries.set(key, String(value)) },
    removeItem(key) { entries.delete(key) },
  }
}

/** Load the client bundle in a vm context and return its `__test` hooks. */
function loadClient() {
  let registration = null
  const window = {
    __ModuleLoader__: { load(value) { registration = value } },
    localStorage: createMemoryStorage(),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  }
  const context = vm.createContext({
    window,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    setTimeout() { return 0 },
    clearTimeout() {},
    fetch: async () => ({ ok: false, json: async () => ({}) }),
  })
  vm.runInContext(readFileSync(CLIENT_PATH, 'utf8'), context, { filename: 'src/client.js' })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } } },
    useState() {},
    useEffect() {},
    useCallback(fn) { return fn },
  }
  const exported = registration.factory((id) => (id === 'react' ? React : {
    Modal() {},
    MenuItemButton() {},
    IconTrashOutlineRegular() {},
  }))
  return exported.__test
}

const tests = loadClient()

/**
 * A store shaped like the real 0.4.0 one: `mainView` is present because the
 * ui-workspace augmentation is loaded. Also carries the retained facet the same
 * retain call sets.
 */
function snapshotWithMainView(currentId) {
  return {
    phase: 'ready',
    ids: ['session-main', 'session-other'],
    byId: {
      'session-main': currentId === 'session-main'
        ? { id: 'session-main', retainedBy: { mainView: 1 }, retainedFacets: { conversation: 1 } }
        : { id: 'session-main', retainedBy: {} },
      'session-other': currentId === 'session-other'
        ? { id: 'session-other', retainedBy: { mainView: 1 }, retainedFacets: { conversation: 1 } }
        : { id: 'session-other', retainedBy: {} },
    },
  }
}

/** A store where the declaration-merged keys are missing entirely (base contract only). */
function snapshotWithoutMainView() {
  return {
    phase: 'ready',
    ids: ['session-a', 'session-b'],
    byId: {
      'session-a': { id: 'session-a' },
      'session-b': { id: 'session-b' },
    },
  }
}

describe('DSH 0.4.0: retainedBy.mainView is honoured', { concurrency: false }, () => {
  test('the Session holding mainView is the main Session', () => {
    const snapshot = snapshotWithMainView('session-main')
    assert.equal(tests.isMainSession('session-main', snapshot), true)
    assert.equal(tests.isMainSession('session-other', snapshot), false)
  })

  test('the main Session follows the retained count when the user navigates', () => {
    assert.equal(tests.isMainSession('session-other', snapshotWithMainView('session-other')), true)
    assert.equal(tests.isMainSession('session-main', snapshotWithMainView('session-other')), false)
  })

  test('a present mainView count is decisive, including an explicit zero', () => {
    const snapshot = {
      byId: {
        // The store knows the label and says this Session does not hold it, while a
        // stale legacy `current` would claim otherwise: the retention wins.
        'session-a': { retainedBy: { mainView: 0 } },
      },
      current: 'session-a',
    }
    assert.equal(tests.isMainSession('session-a', snapshot), false)
  })

  test('a non-number mainView is treated as absent, not as a truthy value', () => {
    for (const bogus of ['1', true, {}, [], Number.NaN]) {
      const snapshot = { byId: { 'session-a': { retainedBy: { mainView: bogus } } } }
      // NaN is a number but never > 0; the rest are not numbers at all.
      assert.equal(tests.isMainSession('session-a', snapshot), false, `bogus=${String(bogus)}`)
    }
  })
})

describe('DSH 0.4.0: the merged keys may be absent', { concurrency: false }, () => {
  test('a store without any retention keys degrades instead of throwing', () => {
    const snapshot = snapshotWithoutMainView()
    assert.doesNotThrow(() => tests.isMainSession('session-a', snapshot))
    // Nothing identifies the view, so nothing is the main Session.
    assert.equal(tests.isMainSession('session-a', snapshot), false)
    assert.equal(tests.isMainSession('session-b', snapshot), false)
  })

  test('the legacy current shape still answers when mainView is missing', () => {
    const snapshot = { ...snapshotWithoutMainView(), current: 'session-b' }
    assert.equal(tests.isMainSession('session-b', snapshot), true)
    assert.equal(tests.isMainSession('session-a', snapshot), false)
  })

  test('a retained conversation facet alone still identifies the view', () => {
    // A build where only the facet half of the ui-workspace merge survived.
    const snapshot = {
      byId: {
        'session-a': { retainedFacets: { conversation: 1 } },
        'session-b': { retainedFacets: {} },
      },
    }
    assert.equal(tests.isMainSession('session-a', snapshot), true)
    assert.equal(tests.isMainSession('session-b', snapshot), false)
  })

  test('garbage stores never throw', () => {
    const hostile = {
      get byId() { throw new Error('store unavailable') },
    }
    assert.doesNotThrow(() => tests.isMainSession('session-a', hostile))
    assert.equal(tests.isMainSession('session-a', hostile), false)
    assert.equal(tests.isMainSession('session-a', null), false)
    assert.equal(tests.isMainSession('session-a', undefined), false)
    assert.equal(tests.isMainSession('', { current: '' }), false)
    assert.equal(tests.isMainSession(null, { current: null }), false)
  })

  test('a summary whose retainedBy getter throws is skipped, not fatal', () => {
    const snapshot = {
      byId: {
        'session-a': { get retainedBy() { throw new Error('boom') } },
        'session-b': { retainedBy: { mainView: 1 } },
      },
    }
    assert.doesNotThrow(() => tests.isMainSession('session-a', snapshot))
    assert.equal(tests.isMainSession('session-b', snapshot), true)
  })
})

describe('DSH 0.4.0: post-delete navigation only calls real uiWorkspace methods', { concurrency: false }, () => {
  /** The exact `uiWorkspace` surface of 0.4.0; `clearMain`/`mainReference` are NOT on it. */
  function realUiWorkspace() {
    const calls = []
    return {
      calls,
      openSession(target) { calls.push(['openSession', target]) },
      openWorkspace(workspaceId) { calls.push(['openWorkspace', workspaceId]); return Promise.resolve() },
      forkSession(sessionId) { calls.push(['forkSession', sessionId]); return Promise.resolve(sessionId) },
      connectWorkspace(workspaceId) { calls.push(['connectWorkspace', workspaceId]); return Promise.resolve('session-new') },
      startSession(workspaceId, options) { calls.push(['startSession', workspaceId, options]) },
      archiveSession(sessionId) { calls.push(['archiveSession', sessionId]); return Promise.resolve() },
      unarchiveSession(sessionId) { calls.push(['unarchiveSession', sessionId]); return Promise.resolve() },
      pickDirectory() { calls.push(['pickDirectory']); return Promise.resolve(null) },
      listDirectory(path) { calls.push(['listDirectory', path]); return Promise.resolve({ items: [] }) },
      createDirectory(path, name) { calls.push(['createDirectory', path, name]); return Promise.resolve(name) },
    }
  }

  test('a surviving Session is opened', () => {
    const workspace = realUiWorkspace()
    assert.equal(tests.navigateAfterDelete(workspace, 'session-next', null), 'openSession')
    assert.deepEqual(workspace.calls, [['openSession', 'session-next']])
  })

  test('no survivor starts a fresh Session instead of leaving a removed one on screen', () => {
    const workspace = realUiWorkspace()
    assert.equal(tests.navigateAfterDelete(workspace, null, null), 'startSession')
    assert.deepEqual(workspace.calls, [['startSession', undefined, undefined]])
  })

  test('never reaches for clearMain, which 0.4.0 does not expose', () => {
    const workspace = realUiWorkspace()
    assert.equal('clearMain' in workspace, false)
    assert.equal('mainReference' in workspace, false)
    // A trapping proxy proves no property outside the real surface is touched.
    const touched = []
    const trapped = new Proxy(workspace, {
      get(target, prop, receiver) {
        if (typeof prop === 'string') touched.push(prop)
        return Reflect.get(target, prop, receiver)
      },
    })
    tests.navigateAfterDelete(trapped, null, null)
    tests.navigateAfterDelete(trapped, 'session-next', null)
    const external = touched.filter((prop) => !(prop in workspace))
    assert.deepEqual(external, [], `touched unknown members: ${JSON.stringify(external)}`)
    for (const prop of touched) {
      assert.notEqual(prop, 'clearMain', 'a removed uiWorkspace method must never be probed')
    }
  })

  test('a partial workspace falls back to starting a Session rather than doing nothing', () => {
    const calls = []
    const partial = { startSession() { calls.push('startSession') } }
    assert.equal(tests.navigateAfterDelete(partial, null, null), 'startSession')
    assert.deepEqual(calls, ['startSession'])
    // No startSession and no survivor: it must report that it did nothing, not throw.
    assert.doesNotThrow(() => tests.navigateAfterDelete({}, null, null))
    assert.equal(tests.navigateAfterDelete({}, null, null), null)
  })

  test('without uiWorkspace the store open() is used, as before', () => {
    const opened = []
    const service = { open(id) { opened.push(id) } }
    assert.equal(tests.navigateAfterDelete(null, 'session-next', service), 'open')
    assert.deepEqual(opened, ['session-next'])
    assert.equal(tests.navigateAfterDelete(null, null, service), null)
    assert.deepEqual(opened, ['session-next'])
  })

  test('next-session selection still skips the deleted, archived and subagent rows', () => {
    const snapshot = {
      ids: ['session-old', 'session-archived', 'session-child', 'session-normal'],
      byId: {
        'session-archived': {},
        'session-child': { origin: 'subagent' },
        'session-normal': { origin: 'main' },
      },
    }
    assert.equal(tests.pickNextSessionId('old', snapshot, ['session-archived']), 'session-normal')
    assert.equal(tests.pickNextSessionId('old', snapshot, ['session-archived', 'session-normal']), null)
    // The composition the delete flow uses: nothing survives, so a fresh Session starts.
    const workspace = realUiWorkspace()
    const next = tests.pickNextSessionId('old', snapshot, ['session-archived', 'session-normal'])
    assert.equal(tests.navigateAfterDelete(workspace, next, null), 'startSession')
  })
})
