#!/usr/bin/env node
/**
 * Headless smoke test for the client bundle.
 *
 * The bundle talks to the real shell only through `require(...)`, `window`
 * (localStorage, CustomEvent, addEventListener) and `fetch`, so all three are
 * stubbed here and the bundle is executed in a `vm` context exactly as the
 * browser would run it (classic script, `window.__ModuleLoader__.load`).
 *
 * What it proves:
 *   1. the bundle parses as a classic script and registers a factory;
 *   2. `apply` wires the slots with the ids/orders the shell expects (the stub
 *      `inject` is Cordis-shaped: a callback only runs once every dependency
 *      exists, so the legacy sidebar fallback really is exercised);
 *   3. the dialog renders from a dispatched event, refuses to confirm before the
 *      acknowledgement checkbox, then POSTs the delete and cleans localStorage;
 *   4. a title matching SEVERAL sessions opens a chooser and sends nothing until
 *      the user picks one — the chosen id, not the first match, is POSTed;
 *   5. a failed delete keeps the dialog open with the error visible;
 *   6. the storage helpers only touch keys that name the deleted session.
 *
 *   node test/smoke-client.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const BUNDLE = join(ROOT, 'src', 'client.js')

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures += 1
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

// --- a very small React ------------------------------------------------------
// State lives in a per-instance store keyed by render path, so setters trigger a
// synchronous re-render of the root — enough to drive the dialog end to end.
function createReact() {
  const store = new Map()
  let cursor = null
  let onUpdate = () => {}

  const slot = (init) => {
    const key = `${cursor.path}#${cursor.index++}`
    if (!store.has(key)) store.set(key, init)
    const set = (next) => {
      store.set(key, typeof next === 'function' ? next(store.get(key)) : next)
      onUpdate()
    }
    return [store.get(key), set]
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const merged = { ...(props || {}) }
      const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false)
      if (flat.length > 0) merged.children = flat.length === 1 ? flat[0] : flat
      return { type, props: merged }
    },
    useState: (init) => slot(init),
    useRef: (init) => {
      const key = `${cursor.path}#${cursor.index++}`
      if (!store.has(key)) store.set(key, { current: init })
      return store.get(key)
    },
    useCallback: (fn) => fn,
    useEffect: (fn) => { cursor.effects.push(fn) },
  }

  const ranEffects = new Set()

  function render(node, path = 'root') {
    if (node === null || node === undefined || typeof node === 'boolean') return node
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, index) => render(child, `${path}.${index}`))
    if (typeof node !== 'object') return node
    const { type, props } = node
    if (typeof type === 'function') {
      const previous = cursor
      cursor = { path, index: 0, effects: [] }
      try {
        return render(type(props), path)
      } finally {
        const effects = cursor.effects
        cursor = previous
        // Effects are dependency-free in this bundle, so they run once per
        // component instance — re-running them would stack listeners.
        if (!ranEffects.has(path)) {
          ranEffects.add(path)
          for (const effect of effects) effect()
        }
      }
    }
    return node
  }

  return {
    React,
    mount(component, props) {
      let tree = null
      const draw = () => { tree = render({ type: component, props: props || {} }) }
      onUpdate = draw
      draw()
      return () => tree
    },
  }
}

// --- stubs -------------------------------------------------------------------
function createLocalStorage() {
  const map = new Map()
  return {
    get length() { return map.size },
    key: (index) => Array.from(map.keys())[index] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    dump: () => Array.from(map.keys()).sort(),
  }
}

function createWindow() {
  const listeners = new Map()
  const window = {
    localStorage: createLocalStorage(),
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail }
    },
    addEventListener: (type, handler) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener: (type, handler) => listeners.get(type)?.delete(handler),
    dispatchEvent: (event) => {
      // Snapshot: a handler may register another listener for the same type.
      for (const handler of Array.from(listeners.get(event.type) || [])) handler(event)
      return true
    },
  }
  return { window, listeners }
}

const calls = []
const SESSION_LIST = [
  { sessionId: 'session-target', title: 'Target session', running: false },
  { sessionId: 'session-other', title: 'Other session', running: false },
  { sessionId: 'session-dup-1', title: 'Dup session', running: false },
  { sessionId: 'session-dup-2', title: 'Dup session', running: true },
]

/** Delete responses are scripted per scenario; list responses stay fast. */
let deleteReply = () => ({ status: 200, body: { ok: true, complete: true } })

const fetchStub = (url, init) => {
  calls.push({ url, init })
  if (url === '/api/chameleon.session.list' || url === 'api/chameleon.session.list') {
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ ok: true, sessions: SESSION_LIST.map((row) => ({ ...row })) }),
    })
  }
  if (url === 'api/chameleon.session.delete' || url === 'api/chameleon.session.delete') {
    const reply = deleteReply()
    return Promise.resolve({
      ok: reply.status < 400,
      status: reply.status,
      json: () => Promise.resolve(reply.body),
    })
  }
  return Promise.reject(new Error(`unexpected fetch ${url}`))
}

const { React, mount } = createReact()
const { window } = createWindow()

const primitives = {
  IconTrashOutlineRegular: function IconTrash(props) { return { type: 'svg', props: props || {} } },
  MenuItemButton: function MenuItemButton(props) { return { type: 'MenuItemButton', props: props || {} } },
  Modal: function Modal(props) { return { type: 'Modal', props: props || {} } },
}

const requireStub = (id) => {
  if (id === 'react') return React
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  throw new Error(`unexpected require('${id}')`)
}

const context = {
  window,
  navigator: { languages: ['zh-CN'], language: 'zh-CN' },
  console,
  setTimeout,
  clearTimeout,
  Promise,
  JSON,
  Object,
  Array,
  String,
  Number,
  Boolean,
  RegExp,
  Error,
  Date,
  Math,
  Symbol,
  fetch: fetchStub,
}
vm.createContext(context)

// --- load the bundle ---------------------------------------------------------
const source = readFileSync(BUNDLE, 'utf8')
let registration = null
window.__ModuleLoader__ = { load: (entry) => { registration = entry } }

try {
  vm.runInContext(source, context, { filename: 'src/client.js' })
} catch (error) {
  console.error(`bundle threw on load: ${error && error.message}`)
  process.exit(1)
}

console.log('client bundle')
check('registers a factory', registration !== null && typeof registration.factory === 'function')
check('uses the package id', registration?.id === '@sukjg1052/dsh-plugin-session-delete', registration?.id)

const exported = registration.factory(requireStub)
check('exports apply', typeof exported.apply === 'function')
check('declares inject slots', Array.isArray(exported.inject) && exported.inject.includes('slots'))

// --- apply(): slot wiring ----------------------------------------------------
const registered = []
const services = {
  sessions: {
    refreshed: 0,
    refresh() { this.refreshed += 1; return Promise.resolve() },
    list: {
      getSnapshot: () => ({
        current: 'session-target',
        ids: SESSION_LIST.map((row) => row.sessionId),
        byId: {
          'session-target': { title: 'Target session', running: false },
          'session-other': { title: 'Other session', running: false },
          'session-dup-1': { title: 'Dup session', running: false },
          'session-dup-2': { title: 'Dup session', running: true },
        },
      }),
    },
  },
  uiWorkspace: {
    mainReference: { sessionId: 'session-target' },
    opened: [],
    openSession(id) { this.opened.push(id) },
    clearMain() { this.opened.push(null) },
  },
}

const ctx = {
  get: (name) => services[name],
  // Cordis-shaped: run the callback only once every dependency is provided.
  inject(names, callback) {
    const scope = {}
    let ready = true
    for (const name of names) {
      if (!services[name]) ready = false
      scope[name] = services[name]
    }
    if (ready) callback(scope)
  },
  effect: (fn) => fn(),
  slots: {
    inject: (name, callback) => callback(),
    register: (descriptor, component) => {
      registered.push({ descriptor, component })
      return descriptor
    },
  },
}

// --- a strict Cordis context ------------------------------------------------
// DSH 0.3 registers a provided service as a plain `ctx.provide()` entry, so
// reading `ctx.<name>` without declaring it in `inject` throws
// `cannot get property "<name>" without inject`. This proxy reproduces that:
// the bundle must reach every optional service through `ctx.get()`.
const menuRegistrations = []
const strictServices = {
  ...services,
  contextMenus: {
    register(contribution) {
      menuRegistrations.push(contribution)
      return () => {}
    },
    notify() {},
  },
}
const strictTarget = {
  get: (name) => strictServices[name],
  inject(names, callback) {
    const scope = {}
    let ready = true
    for (const name of names) {
      if (!strictServices[name]) ready = false
      scope[name] = strictServices[name]
    }
    if (ready) callback(scope)
  },
  effect: (fn) => fn(),
  slots: {
    inject: (name, callback) => callback(),
    register: (descriptor) => descriptor,
  },
}
const strictCtx = new Proxy(strictTarget, {
  get(target, prop) {
    if (typeof prop !== 'string') return Reflect.get(target, prop)
    if (Reflect.has(target, prop)) return Reflect.get(target, prop)
    throw new Error(`cannot get property "${prop}" without inject`)
  },
})
let strictError = null
try {
  exported.apply(strictCtx)
} catch (error) {
  strictError = error
}
check('apply survives a strict context', strictError === null, String(strictError && strictError.message))
check('registers both context-menu targets',
  menuRegistrations.length === 2
    && menuRegistrations.some((entry) => entry.target === 'session')
    && menuRegistrations.some((entry) => entry.target === 'sessionHeader'),
  JSON.stringify(menuRegistrations.map((entry) => entry.target)))

exported.apply(ctx)
const ids = registered.map((entry) => `${entry.descriptor.name}#${entry.descriptor.id}@${entry.descriptor.order}`)
console.log(`  registered: ${ids.join(', ')}`)
check('header action slot', ids.includes('conversation.session.header.actions#session-delete@30'))
check('overlay dialog slot', ids.includes('shell.overlay#session-delete-dialog@100'))
check('sidebar menu slot (contextMenus absent)', ids.includes('sidebar.workspaces.session.menu.item#session-delete:sidebar-menu-item@500'))

const dialog = registered.find((entry) => entry.descriptor.name === 'shell.overlay')
const tree = mount(dialog.component, {})
check('dialog renders nothing before any event', tree() === null)

// --- a normal, unambiguous delete --------------------------------------------
window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
  detail: { sessionId: 'session-target', title: 'Target session', running: false },
}))
const rendered = tree()
check('dialog opens on the event', rendered && rendered.type === 'Modal', rendered && rendered.type)
check('dialog shows the localized title', rendered?.props?.title === '删除会话', rendered?.props?.title)
check('dialog body owns the description once', rendered?.props?.description === undefined
  && (JSON.stringify(rendered?.props?.children || []).split('将永久删除该会话').length - 1) === 1)
check('dialog carries the session id', JSON.stringify(rendered?.props?.children)?.includes('session-target'))

const footer = rendered?.props?.footer || []
check('confirm starts disabled (no acknowledgement)', footer[1]?.props?.disabled === true)

const children = rendered?.props?.children || []
const checkbox = children.find((child) => child?.type === 'label')?.props?.children?.[0]
check('acknowledgement checkbox present', checkbox?.props?.type === 'checkbox')
checkbox.props.onChange({ target: { checked: true } })

const acknowledged = tree()
const confirmButton = (acknowledged?.props?.footer || [])[1]
check('confirm enabled after acknowledgement', confirmButton?.props?.disabled === false)

confirmButton.props.onClick()
await new Promise((resolve) => setTimeout(resolve, 10))

const posted = calls.filter((call) => call.url === 'api/chameleon.session.delete')
check('POSTs the delete endpoint', posted.length === 1, JSON.stringify(calls.map((call) => call.url)))
check('POSTs the target session id', posted[0]?.init?.body === JSON.stringify({ sessionId: 'session-target' }), posted[0]?.init?.body)
check('refreshes the session list', services.sessions.refreshed === 1)
check('opens the next surviving session', services.uiWorkspace.opened.includes('session-other'), JSON.stringify(services.uiWorkspace.opened))
check('dialog closes after success', tree() === null)

// --- an ambiguous title must never pick by itself ----------------------------
const before = calls.filter((call) => call.url === 'api/chameleon.session.delete').length
window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
  detail: { sessionId: null, title: 'Dup session', running: false },
}))
const ambiguous = tree()
check('ambiguous title still opens the dialog', ambiguous && ambiguous.type === 'Modal')
const choices = (ambiguous?.props?.children || [])
  .filter((child) => child && typeof child === 'object' && Array.isArray(child.props?.children))
  .map((child) => child.props.children)
  .find((list) => list.some((entry) => entry?.props?.children?.[0]?.props?.type === 'radio'))
const radios = choices ? choices.map((entry) => entry.props.children[0]) : []
check('shows one radio per matching session', radios.length === 2, `radios=${radios.length}`)
check('no candidate is preselected', radios.every((radio) => radio.props.checked === false))
check('nothing is sent before a choice', calls.filter((call) => call.url === 'api/chameleon.session.delete').length === before)

const ambiguousCheckbox = (ambiguous?.props?.children || []).find((child) => child?.type === 'label')?.props?.children?.[0]
ambiguousCheckbox.props.onChange({ target: { checked: true } })
check('confirm stays disabled without a selection', (tree()?.props?.footer || [])[1]?.props?.disabled === true)

radios[1].props.onChange({ target: { checked: true } })
const selected = tree()
check('confirm enabled once a candidate is chosen', (selected?.props?.footer || [])[1]?.props?.disabled === false)
;(selected?.props?.footer || [])[1].props.onClick()
await new Promise((resolve) => setTimeout(resolve, 10))
const ambiguousPost = calls.filter((call) => call.url === 'api/chameleon.session.delete').slice(-1)[0]
check('POSTs the chosen session id, not the first match', ambiguousPost?.init?.body === JSON.stringify({ sessionId: 'session-dup-2' }), ambiguousPost?.init?.body)
check('ambiguous dialog closes after the chosen delete', tree() === null)

// --- a failed delete keeps the dialog and shows the error --------------------
deleteReply = () => ({ status: 500, body: { ok: false, error: 'host refused the delete' } })
window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
  detail: { sessionId: 'session-other', title: 'Other session', running: false },
}))
const failing = tree()
const failingCheckbox = (failing?.props?.children || []).find((child) => child?.type === 'label')?.props?.children?.[0]
failingCheckbox.props.onChange({ target: { checked: true } })
;(tree()?.props?.footer || [])[1].props.onClick()
await new Promise((resolve) => setTimeout(resolve, 10))
const failedTree = tree()
check('dialog stays open when the delete fails', failedTree !== null && failedTree.type === 'Modal')
check('dialog shows the failure text', JSON.stringify(failedTree?.props?.children)?.includes('host refused the delete'))
check('confirm becomes usable again for a retry', (failedTree?.props?.footer || [])[1]?.props?.disabled === false)
deleteReply = () => ({ status: 200, body: { ok: true, complete: true } })
window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
  detail: { sessionId: null, title: 'No such session anywhere', running: false },
}))
await new Promise((resolve) => setTimeout(resolve, 10))
const notFoundTree = tree()
check('an unknown title opens a not-found dialog', notFoundTree !== null && JSON.stringify(notFoundTree?.props?.children)?.includes('未能在会话列表中找到该会话'))
check('not-found dialog cannot confirm', (notFoundTree?.props?.footer || [])[1]?.props?.disabled === true)

// --- resolver helpers --------------------------------------------------------
const storageTest = exported.__test
check('resolver rejects unsafe ids', storageTest.validSessionId('../etc') === null && storageTest.validSessionId('session-1') === 'session-1')
const resolverSnapshot = services.sessions.list.getSnapshot()
const dupResolved = storageTest.resolveTargetFromStore({ sessionId: null, title: 'Dup session' }, resolverSnapshot)
check('resolver reports ambiguity instead of a pick', dupResolved?.status === 'ambiguous' && dupResolved.candidates.length === 2, JSON.stringify(dupResolved))
const oneResolved = storageTest.resolveTargetFromStore({ sessionId: null, title: 'Other session' }, resolverSnapshot)
check('resolver resolves a unique title', oneResolved?.status === 'resolved' && oneResolved.sessionId === 'session-other', JSON.stringify(oneResolved))
const missingResolved = storageTest.resolveTargetFromStore({ sessionId: null, title: 'Nothing matches this' }, resolverSnapshot)
check('resolver reports not-found', missingResolved?.status === 'not-found', JSON.stringify(missingResolved))
const withId = storageTest.resolveTargetFromStore({ sessionId: 'session-dup-2', title: 'ignored', running: false }, resolverSnapshot)
check('resolver trusts an explicit id', withId?.status === 'resolved' && withId.sessionId === 'session-dup-2' && withId.running === true, JSON.stringify(withId))

// --- storage helpers ---------------------------------------------------------
const uuid = '11111111-2222-3333-4444-555555555555'
window.localStorage.setItem(`dsh.conversation.session-${uuid}`, 'draft')
window.localStorage.setItem(`dsh-sidebar:v1:session-${uuid}`, 'layout')
window.localStorage.setItem('dsh.sidebar-right.v1.session-keep', 'keep')
window.localStorage.setItem('unrelated-key', 'keep')
window.localStorage.setItem('dsh.genui.interaction', JSON.stringify({
  order: [`f:session-${uuid}:dom:1`, 'f:session-keep:dom:1'],
  [`f:session-${uuid}:dom:1`]: {},
  'f:session-keep:dom:1': {},
}))
window.localStorage.setItem('dsh.sessions.current', `session-${uuid}`)

const removed = storageTest.clearClientSessionState(`session-${uuid}`)
const left = window.localStorage.dump()
check('clears the deleted session keys', removed === 3, `removed=${removed}`)
check('keeps other sessions and unrelated keys', !left.some((key) => key.includes(uuid)) && left.includes('unrelated-key') && left.includes('dsh.sidebar-right.v1.session-keep'), JSON.stringify(left))
const genui = JSON.parse(window.localStorage.getItem('dsh.genui.interaction'))
check('strips the session from the genui map', !JSON.stringify(genui).includes(uuid) && genui.order.length === 1)

// short ids must never match by substring
window.localStorage.setItem('dsh.notes.1', 'x')
window.localStorage.setItem('dsh.conversation.session-1', 'draft-1')
storageTest.clearClientSessionState('1')
check('short id removes only its own key', window.localStorage.getItem('dsh.notes.1') === 'x' && window.localStorage.getItem('dsh.conversation.session-1') === null)

console.log(failures === 0 ? '\nsmoke-client: all checks passed' : `\nsmoke-client: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
