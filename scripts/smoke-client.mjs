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
 *   2. `apply` wires the three slots with the ids/orders the shell expects;
 *   3. the dialog renders from a dispatched event, refuses to confirm before the
 *      acknowledgement checkbox, then POSTs the delete and cleans localStorage;
 *   4. the storage helpers only touch keys that name the deleted session.
 *
 *   node scripts/smoke-client.mjs        (needs `node scripts/build-client.mjs` first)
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
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useEffect: (fn) => { cursor.effects.push(fn) },
  }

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

  const ranEffects = new Set()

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
const responses = {
  '/api/chameleon.session.list': { ok: true, sessions: [] },
  '/api/chameleon.session.delete': { ok: true },
}

const { React, mount } = createReact()
const { window, listeners } = createWindow()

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
  fetch: (url, init) => {
    calls.push({ url, init })
    const body = responses[url]
    if (!body) return Promise.reject(new Error(`unexpected fetch ${url}`))
    const payload = JSON.parse(JSON.stringify(body))
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(payload),
    })
  },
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
        ids: ['session-target', 'session-other'],
        byId: {
          'session-target': { title: 'Target session', running: false },
          'session-other': { title: 'Other session', running: false },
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
  inject(names, callback) {
    const scope = {}
    for (const name of names) scope[name] = services[name]
    callback(scope)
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

exported.apply(ctx)
const ids = registered.map((entry) => `${entry.descriptor.name}#${entry.descriptor.id}@${entry.descriptor.order}`)
console.log(`  registered: ${ids.join(', ')}`)
check('header action slot', ids.includes('conversation.session.header.actions#session-delete@30'))
check('overlay dialog slot', ids.includes('shell.overlay#session-delete-dialog@100'))
check('sidebar menu slot', ids.includes('sidebar.workspaces.session.menu.item#session-delete:sidebar-menu-item@500'))

// --- dialog flow -------------------------------------------------------------
const dialog = registered.find((entry) => entry.descriptor.name === 'shell.overlay')
const tree = mount(dialog.component, {})
check('dialog renders nothing before any event', tree() === null)

window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
  detail: { sessionId: 'session-target', title: 'Target session', running: false },
}))
const rendered = tree()
check('dialog opens on the event', rendered && rendered.type === 'Modal', rendered && rendered.type)
check('dialog shows the localized title', rendered?.props?.title === '删除会话', rendered?.props?.title)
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

const posted = calls.filter((call) => call.url === '/api/chameleon.session.delete')
check('POSTs the delete endpoint', posted.length === 1, JSON.stringify(calls.map((call) => call.url)))
check('POSTs the target session id', posted[0]?.init?.body === JSON.stringify({ sessionId: 'session-target' }), posted[0]?.init?.body)
check('refreshes the session list', services.sessions.refreshed === 1)
check('opens the next surviving session', services.uiWorkspace.opened.includes('session-other'), JSON.stringify(services.uiWorkspace.opened))
check('dialog closes after success', tree() === null)

// --- storage helpers ---------------------------------------------------------
const storageTest = exported.__test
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

const resolved = storageTest.resolveTargetFromStore({ sessionId: null, title: 'Other session' })
check('resolves a title-only dispatch through the store', resolved?.sessionId === 'session-other', JSON.stringify(resolved))

console.log(failures === 0 ? '\nsmoke-client: all checks passed' : `\nsmoke-client: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
