import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { describe, test } from 'node:test'

import { encodeSegment } from '../src/host/core.js'
import { deleteSessionCore } from '../src/host/delete-session.js'
import { sweepOrphans } from '../src/host/sessions.js'

const CLIENT_PATH = fileURLToPath(new URL('../src/client.js', import.meta.url))
const PROJECT = '--C-Users-contracts-project--'
const OLD = new Date(Date.now() - 40 * 60 * 1000)

/** 每个宿主端用例独占一个临时 DSH_HOME，并在结束时恢复原值。 */
async function withTemporaryHome(run) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-session-delete-contracts-'))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

/** 与 v2.4.0 冒烟夹具一致：每写入一次就是一个独立 zstd 帧。 */
function encodeLog(lines) {
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
  const half = Math.max(1, Math.floor(text.length / 2))
  const parts = [text.slice(0, half), text.slice(half)].filter(Boolean)
  return Buffer.concat(parts.map((part) => zlib.zstdCompressSync(Buffer.from(part, 'utf8'))))
}

function writeSession(home, id, lines = [{ type: 'message' }]) {
  const dir = join(home, 'sessions', PROJECT, encodeSegment(id))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeLog(lines))
  return dir
}

function writeBlob(home, hash, { mtime = OLD, bucket = 'objects' } = {}) {
  const dir = join(home, 'attachments', 'v1', bucket, hash.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, hash)
  writeFileSync(file, 'blob')
  if (mtime !== null) utimesSync(file, mtime, mtime)
  return file
}

function createMemoryStorage(initial = {}) {
  const entries = new Map(Object.entries(initial))
  return {
    get length() { return entries.size },
    key(index) { return Array.from(entries.keys())[index] ?? null },
    getItem(key) { return entries.has(key) ? entries.get(key) : null },
    setItem(key, value) { entries.set(key, String(value)) },
    removeItem(key) { entries.delete(key) },
    keys() { return Array.from(entries.keys()) },
  }
}

/** 只加载 client bundle 以取得当前 __test 纯函数；不调用 apply。 */
function loadClientTestHooks(storage = createMemoryStorage()) {
  let registration = null
  const window = {
    __ModuleLoader__: { load(value) { registration = value } },
    localStorage: storage,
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
  return { exported, storage }
}

/** 有状态的极简 React：足以驱动当前 bundle 的 useState/useEffect 与同步重绘。 */
function createStatefulReact() {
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

function createClientWindow(storage) {
  const listeners = new Map()
  return {
    localStorage: storage,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init && init.detail
      }
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler)
    },
    dispatchEvent(event) {
      for (const handler of Array.from(listeners.get(event.type) || [])) handler(event)
      return true
    },
  }
}

/** 加载并 apply client bundle，捕获槽位供测试挂载真实弹窗组件。 */
function mountStatefulClient({ storage, services, fetch, primitives: primitivesMode = 'present' }) {
  let registration = null
  const window = createClientWindow(storage)
  window.__ModuleLoader__ = { load(entry) { registration = entry } }
  const context = vm.createContext({
    window,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    console,
    setTimeout() { return 0 },
    clearTimeout() {},
    fetch,
  })
  vm.runInContext(readFileSync(CLIENT_PATH, 'utf8'), context, { filename: 'src/client.js' })
  const { React, mount } = createStatefulReact()
  const primitives = {
    IconTrashOutlineRegular: function IconTrash(props) { return { type: 'svg', props: props || {} } },
    MenuItemButton: function MenuItemButton(props) { return { type: 'MenuItemButton', props: props || {} } },
    Modal: function Modal(props) { return { type: 'Modal', props: props || {} } },
  }
  const exported = registration.factory((id) => {
    if (id === 'react') return React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      if (primitivesMode === 'missing') throw new Error('module removed in this DSH release')
      if (primitivesMode === 'renamed') return { Modal: null, MenuItemButton: 42, IconTrashOutlineRegular: 'gone' }
      return primitives
    }
    throw new Error(`意外 require: ${id}`)
  })
  const registered = []
  const deferred = []
  const ctx = {
    get(name) { return services[name] },
    inject(names, callback) {
      const scope = {}
      let ready = true
      for (const name of names) {
        if (!services[name]) ready = false
        scope[name] = services[name]
      }
      if (ready) callback(scope)
      else deferred.push({ names, callback, scope })
    },
    effect(fn) { return fn() },
    slots: {
      inject(name, callback) { return callback() },
      register(descriptor, component) {
        registered.push({ descriptor, component })
        return descriptor
      },
    },
  }
  exported.apply(ctx)
  const provide = (name, value) => {
    services[name] = value
    for (const entry of deferred.splice(0)) {
      if (!entry.names.every((dependency) => Boolean(services[dependency]))) {
        deferred.push(entry)
        continue
      }
      for (const dependency of entry.names) entry.scope[dependency] = services[dependency]
      entry.callback(entry.scope)
    }
  }
  return { exported, window, registered, mount, storage, provide }
}

function dialogOf(registered) {
  return registered.find((entry) => entry.descriptor.name === 'shell.overlay')
}

/** 展开浅渲染结果，便于对真实 FallbackModal 的 DOM 形状做断言。 */
function nodesOf(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) nodesOf(child, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  out.push(node)
  if (node.props && node.props.children !== undefined) nodesOf(node.props.children, out)
  return out
}

describe('宿主端契约安全网', { concurrency: false }, () => {
  test('释放未被证实：删除在触碰日志、投影与工作区记账之前中止', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'aaaaaaaa-1111-4222-8333-444444444444'
      const keep = 'keep-me'
      const logDir = writeSession(home, target)
      const state = {
        projRows: new Map([[target, {}]]),
        workspaces: new Map([['w1', { sessionIds: [target, keep] }]]),
        pinned: new Set([target]),
        archived: new Set([target]),
        projDeleteCalls: 0,
      }
      const projTable = {
        entries: () => Array.from(state.projRows.entries()),
        get: (id) => state.projRows.get(id),
        delete: (id) => {
          state.projDeleteCalls += 1
          state.projRows.delete(id)
        },
      }
      const registry = {
        get pinnedSessionIds() { return [...state.pinned] },
        get archivedSessionIds() { return [...state.archived] },
        list() {
          return [...state.workspaces.entries()].map(([workspaceId, record]) => ({
            workspaceId,
            sessionIds: [...record.sessionIds],
            detachSession(id) {
              record.sessionIds = record.sessionIds.filter((value) => value !== id)
              return Promise.resolve()
            },
          }))
        },
        unpinSession(id) { state.pinned.delete(id); return Promise.resolve() },
        unarchiveSession(id) { state.archived.delete(id); return Promise.resolve() },
      }
      // detach() 看似成功但登记仍可 get 到：这是 DSH 0.3 的活会话释放未确认路径。
      const entry = { detach() {} }
      const sessions = {
        get: (id) => (id === target ? { id: target } : undefined),
        flush: async () => true,
        store: { get: (id) => (id === target ? entry : undefined) },
      }
      const ctx = {
        get(name) {
          if (name === 'sessions') return sessions
          if (name === 'storageDomain') {
            return { get: (domain) => (domain === 'session_projcache' ? { table: () => projTable } : null) }
          }
          if (name === 'workspaceRegistry') return registry
          return undefined
        },
      }

      let error = null
      try {
        await deleteSessionCore(ctx, target)
      } catch (caught) {
        error = caught
      }

      assert.ok(error, '未确认释放时必须拒绝')
      assert.equal(error.status, 409)
      assert.equal(error.code, 'session-release-unconfirmed')
      assert.equal(error.details?.stage, 'release')
      assert.equal(error.details?.session?.lease, 'unconfirmed')
      assert.equal(existsSync(logDir), true, '目标日志仍应保留')
      assert.equal(state.projRows.has(target), true, '投影行不应被动过')
      assert.equal(state.workspaces.get('w1').sessionIds.includes(target), true, '工作区归属应保留')
      assert.equal(state.workspaces.get('w1').sessionIds.includes(keep), true)
      assert.equal(state.pinned.has(target), true, '置顶状态应保留')
      assert.equal(state.archived.has(target), true, '归档状态应保留')
      assert.equal(state.projDeleteCalls, 0, '释放未确认前不得调用投影删除')
    })
  })

  test('目标日志有一帧不可读时：主删除完成，但独占附件的 GC 整体跳过', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'bbbbbbbb-1111-4222-8333-444444444444'
      const hash = 'a'.repeat(64)
      const logDir = writeSession(home, target, [
        { type: 'message', attachments: [`sha256:${hash}`] },
      ])
      // 只损坏第二份日志：目录扫描成功、第一份日志可读，仍不能把引用集合当作完整。
      writeFileSync(
        join(logDir, 'damaged.jsonl.zstd'),
        Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02, 0x03]),
      )
      const blob = writeBlob(home, hash)
      const ctx = { get() { return undefined } }

      const result = await deleteSessionCore(ctx, target)

      assert.equal(result.ok, true)
      assert.equal(existsSync(logDir), false, '主日志目录仍按主流程删除')
      assert.equal(result.residue.attachments?.skipped, true, '引用未知必须显式标 skipped')
      assert.equal(result.residue.attachments?.removed, 0)
      assert.equal(result.warnings.includes('attachment-gc-skipped'), true)
      assert.equal(existsSync(blob), true, '读不完整时不得删除任何附件')
    })
  })

  test('附件新鲜期：旧独占 blob 被删，当前 mtime 的独占 blob 即使无引用也保留', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'cccccccc-1111-4222-8333-444444444444'
      const oldHash = 'a'.repeat(64)
      const freshHash = 'b'.repeat(64)
      writeSession(home, target, [{
        type: 'message',
        attachments: [`sha256:${oldHash}`, `sha256:${freshHash}`],
      }])
      const oldBlob = writeBlob(home, oldHash, { mtime: OLD })
      const freshBlob = writeBlob(home, freshHash, { mtime: null })
      const ctx = { get() { return undefined } }

      const result = await deleteSessionCore(ctx, target)
      const attachments = result.residue.attachments

      assert.equal(existsSync(oldBlob), false, '超过 30 分钟的独占旧 blob 应被删')
      assert.equal(existsSync(freshBlob), true, '30 分钟内的 blob 可能仍被活跃写入使用')
      assert.equal(attachments?.candidates, 2)
      assert.equal(attachments?.removed, 1)
      assert.equal(attachments?.keptFresh, 1)
      assert.equal(attachments?.skipped, false)
    })
  })

  test('孤儿附件 apply：只删旧的无引用 blob，保留仍被引用的和新鲜的 blob', async () => {
    await withTemporaryHome(async (home) => {
      const live = 'dddddddd-1111-4222-8333-444444444444'
      const referencedHash = '1'.repeat(64)
      const orphanHash = '2'.repeat(64)
      const freshHash = '3'.repeat(64)
      writeSession(home, live, [{
        type: 'message',
        attachments: [`sha256:${referencedHash}`],
      }])
      const referencedBlob = writeBlob(home, referencedHash, { mtime: OLD })
      const orphanBlob = writeBlob(home, orphanHash, { mtime: OLD })
      const freshBlob = writeBlob(home, freshHash, { mtime: null })
      const ctx = { get() { return undefined } }

      const report = await sweepOrphans(ctx, { dryRun: false, attachments: true })

      assert.equal(existsSync(orphanBlob), false, '无引用且超过新鲜期的 blob 应被回收')
      assert.equal(existsSync(referencedBlob), true, '仍被会话引用的 blob 应保留')
      assert.equal(existsSync(freshBlob), true, '新鲜的无引用 blob 应保留')
      assert.equal(report.incomplete, false)
      assert.deepEqual(report.failures, [])
      assert.equal(report.applied, true)
      assert.equal(report.candidates.attachments.candidates, 1)
      assert.equal(report.candidates.attachments.keptFresh, 1)
      assert.equal(report.removed.attachments.removed, 1)
    })
  })

  test('残留清扫逐项报告投影删除被拒或静默未生效，不计作已删除', async () => {
    async function runCase(deleteBehavior) {
      return withTemporaryHome(async (home) => {
        const real = 'real-session'
        mkdirSync(join(home, 'sessions', PROJECT, encodeSegment(real)), { recursive: true })
        const ghost = 'ghost-projection'
        const rows = new Map([[ghost, { rows: {} }]])
        const table = {
          entries: () => Array.from(rows.entries()),
          get: (id) => rows.get(id),
          delete: (id) => deleteBehavior(id, rows),
        }
        const ctx = {
          get(name) {
            if (name === 'storageDomain') {
              return { get: (domain) => (domain === 'session_projcache' ? { table: () => table } : null) }
            }
            return undefined
          },
        }

        const report = await sweepOrphans(ctx, { dryRun: false })

        assert.equal(report.skipped, false)
        assert.deepEqual(Array.from(report.candidates.projRows), [ghost])
        assert.equal(report.removed.projRows, 0)
        assert.equal(report.applied, false)
        assert.equal(rows.has(ghost), true, '失败/未生效的投影行必须仍在')
        assert.equal(report.failures.length, 1)
        assert.equal(report.failures[0].part, 'projcache')
        assert.equal(report.failures[0].id, ghost)
        return report.failures[0]
      })
    }

    const rejected = await runCase(() => {
      const error = new Error('access denied')
      error.code = 'EACCES'
      throw error
    })
    assert.equal(rejected.error, 'EACCES')

    const silentNoop = await runCase(() => undefined)
    assert.equal(silentNoop.error, 'row-still-present')
  })

  test('无 workspaceRegistry 时，raw storageDomain 仍清掉工作区归属、置顶与归档', async () => {
    await withTemporaryHome(async (home) => {
      const target = 'raw-workspace-target'
      const keep = 'keep-me'
      writeSession(home, target)
      const state = {
        workspaces: new Map([
          ['w1', { sessionIds: [target, keep] }],
          ['w2', { sessionIds: [keep] }],
        ]),
        pinned: new Set([target, 'keep-pin']),
        archived: new Set([target, 'keep-archive']),
      }
      const workspaceTable = {
        entries: () => Array.from(state.workspaces.entries()),
        put: (id, record) => { state.workspaces.set(id, record) },
      }
      const globalHandle = {
        get: () => ({
          workspaceIds: [...state.workspaces.keys()],
          pinnedSessionIds: [...state.pinned],
          archivedSessionIds: [...state.archived],
          initialized: true,
        }),
        set: (next) => {
          if (Array.isArray(next.pinnedSessionIds)) state.pinned = new Set(next.pinnedSessionIds)
          if (Array.isArray(next.archivedSessionIds)) state.archived = new Set(next.archivedSessionIds)
        },
      }
      const ctx = {
        get(name) {
          if (name !== 'storageDomain') return undefined
          return {
            get(domain) {
              if (domain === 'workspace') return { table: () => workspaceTable, global: globalHandle }
              return null
            },
          }
        },
      }

      const result = await deleteSessionCore(ctx, target)

      assert.equal(result.ok, true)
      assert.equal(result.complete, true, JSON.stringify(result.failures))
      assert.equal(result.storage.workspaceRemoved, true)
      assert.deepEqual(state.workspaces.get('w1').sessionIds, [keep])
      assert.deepEqual(state.workspaces.get('w2').sessionIds, [keep])
      assert.equal(state.pinned.has(target), false)
      assert.equal(state.pinned.has('keep-pin'), true)
      assert.equal(state.archived.has(target), false)
      assert.equal(state.archived.has('keep-archive'), true)
    })
  })
})

describe('客户端契约安全网', { concurrency: false }, () => {
  test('权威非空会话列表下，陈旧浏览器状态只清已不在列表中的会话', () => {
    const storage = createMemoryStorage({
      'dsh.conversation.session-live': 'live draft',
      'dsh.conversation.session-dead': 'dead draft',
      'dsh.sidebar-right.v1.session-live': 'live sidebar',
      'dsh.sidebar-right.v1.session-dead': 'dead sidebar',
      'dsh.schedule.taskTabs.v1.session-dead': 'dead task tab',
      'dsh.genui.interaction': JSON.stringify({
        order: ['f:session-live:dom:1', 'f:session-dead:dom:2'],
        'f:session-live:dom:1': { open: true },
        'f:session-dead:dom:2': { open: false },
      }),
      'dsh.sessions.current': JSON.stringify({ sessionId: 'session-live' }),
      'unrelated-key': 'keep',
      'dsh.notes.1': 'keep',
    })
    const { exported } = loadClientTestHooks(storage)
    const { sweepStaleClientState } = exported.__test

    const removed = sweepStaleClientState([{ sessionId: 'live' }])

    assert.ok(removed > 0)
    assert.equal(storage.getItem('dsh.conversation.session-live'), 'live draft')
    assert.equal(storage.getItem('dsh.conversation.session-dead'), null)
    assert.equal(storage.getItem('dsh.sidebar-right.v1.session-live'), 'live sidebar')
    assert.equal(storage.getItem('dsh.sidebar-right.v1.session-dead'), null)
    assert.equal(storage.getItem('dsh.schedule.taskTabs.v1.session-dead'), null)
    assert.equal(storage.getItem('unrelated-key'), 'keep')
    assert.equal(storage.getItem('dsh.notes.1'), 'keep')
    assert.equal(storage.getItem('dsh.sessions.current'), JSON.stringify({ sessionId: 'session-live' }))
    const genui = JSON.parse(storage.getItem('dsh.genui.interaction'))
    assert.deepEqual(genui.order, ['f:session-live:dom:1'])
    assert.equal(Object.hasOwn(genui, 'f:session-live:dom:1'), true)
    assert.equal(Object.hasOwn(genui, 'f:session-dead:dom:2'), false)

    const keysAfterFirstSweep = storage.keys().sort()
    assert.equal(sweepStaleClientState([]), 0, '空列表绝不能当作所有会话都已消失')
    assert.deepEqual(storage.keys().sort(), keysAfterFirstSweep)
    assert.equal(storage.getItem('dsh.conversation.session-live'), 'live draft')
  })

  test('标题推导出的目标在确认前消失：弹窗保留并报目标失效，不发送删除请求', () => {
    const storage = createMemoryStorage()
    const snapshot = {
      current: 'session-target',
      ids: ['session-target', 'session-other', 'session-keep'],
      byId: {
        'session-target': { title: 'Target session', running: false, retainedBy: { mainView: 1 } },
        'session-other': { title: 'Other session', running: false, retainedBy: { mainView: 0 } },
        'session-keep': { title: 'Keep session', running: false },
      },
    }
    const calls = []
    const notifications = []
    const services = {
      sessions: {
        list: { getSnapshot: () => snapshot },
        refresh() { return Promise.resolve() },
      },
      contextMenus: {
        register() { return () => {} },
        notify(...args) { notifications.push(args) },
      },
    }
    const fetch = (url, init) => {
      calls.push({ url, init })
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) })
    }
    const { window, registered, mount } = mountStatefulClient({ storage, services, fetch })
    const dialog = dialogOf(registered)
    assert.ok(dialog, '应注册 shell.overlay 弹窗')
    const tree = mount(dialog.component, {})

    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
      detail: { sessionId: null, title: 'Other session', running: false },
    }))
    const opened = tree()
    assert.equal(opened?.type, 'Modal')
    const checkbox = (opened?.props?.children || [])
      .find((child) => child?.type === 'label')?.props?.children?.[0]
    assert.equal(checkbox?.props?.type, 'checkbox')
    checkbox.props.onChange({ target: { checked: true } })
    assert.equal(tree()?.props?.footer?.[1]?.props?.disabled, false)

    // 标题推导出的目标不是显式 live id：确认前从非空快照中消失就必须拒绝。
    delete snapshot.byId['session-other']
    tree()?.props?.footer?.[1]?.props?.onClick()

    const afterConfirm = tree()
    assert.equal(afterConfirm?.type, 'Modal', '失效后弹窗仍应保留')
    assert.match(JSON.stringify(afterConfirm?.props?.children || []), /目标会话已失效/)
    assert.equal(calls.some((call) => call.url.endsWith('chameleon.session.delete')), false, '不得发送删除请求')
    assert.deepEqual(notifications, [], '没有删除，不应发成功/部分成功通知')
    assert.equal(storage.length, 0, '没有删除，不应清理本地存储')
  })

  test('部分成功响应显示 partial 提示并清理目标与子会话本地状态，同时关闭弹窗', async () => {
    const storage = createMemoryStorage({
      'dsh.conversation.session-target': '目标草稿',
      'dsh.conversation.session-child': '子会话草稿',
      'dsh.conversation.session-other': '其它会话草稿',
      'unrelated-key': '保留',
    })
    const snapshot = {
      current: 'session-target',
      ids: ['session-target', 'session-other'],
      byId: {
        'session-target': { title: 'Target session', running: false, retainedBy: { mainView: 1 } },
        'session-other': { title: 'Other session', running: false, retainedBy: { mainView: 0 } },
      },
    }
    const calls = []
    const notifications = []
    let refreshed = 0
    const services = {
      sessions: {
        list: { getSnapshot: () => snapshot },
        refresh() { refreshed += 1; return Promise.resolve() },
      },
      contextMenus: {
        register() { return () => {} },
        notify(...args) { notifications.push(args) },
      },
    }
    const fetch = (url, init) => {
      calls.push({ url, init })
      if (url.endsWith('chameleon.session.list')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) })
      }
      if (url.endsWith('chameleon.session.delete')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            complete: false,
            partial: true,
            cascade: { childSessions: 1, deletedChildIds: ['session-child'] },
          }),
        })
      }
      return Promise.reject(new Error(`意外 URL: ${url}`))
    }
    const { window, registered, mount } = mountStatefulClient({ storage, services, fetch })
    const dialog = dialogOf(registered)
    const tree = mount(dialog.component, {})
    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
      detail: { sessionId: 'session-target', title: 'Target session', running: false },
    }))
    const opened = tree()
    const checkbox = (opened?.props?.children || [])
      .find((child) => child?.type === 'label')?.props?.children?.[0]
    checkbox.props.onChange({ target: { checked: true } })
    tree()?.props?.footer?.[1]?.props?.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))

    const deleteCalls = calls.filter((call) => call.url.endsWith('chameleon.session.delete'))
    assert.equal(deleteCalls.length, 1)
    assert.equal(deleteCalls[0].init.body, JSON.stringify({ sessionId: 'session-target' }))
    assert.equal(notifications.length, 1)
    assert.match(notifications[0][0], /部分子项未能清理/)
    assert.equal(notifications[0][1], false, '部分成功通知的 success 必须为 false')
    assert.equal(tree(), null, '删除已成功执行，部分清理问题不能把弹窗卡成失败重试')
    assert.equal(storage.getItem('dsh.conversation.session-target'), null)
    assert.equal(storage.getItem('dsh.conversation.session-child'), null)
    assert.equal(storage.getItem('dsh.conversation.session-other'), '其它会话草稿')
    assert.equal(storage.getItem('unrelated-key'), '保留')
    assert.equal(refreshed, 1)
  })

  test('locale 延迟到达：已打开弹窗与菜单 observe 跟随订阅刷新', () => {
    const dictionaries = new Map()
    const listeners = new Set()
    let language = 'en'
    const locale = {
      register(namespace, entries) {
        if (dictionaries.has(namespace)) throw new Error('namespace already registered')
        dictionaries.set(namespace, entries)
      },
      bind(namespace) {
        return (key) => dictionaries.get(namespace)?.[language]?.[key] ?? key
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      setLanguage(next) {
        language = next
        for (const listener of Array.from(listeners)) listener()
      },
      get listenerCount() { return listeners.size },
    }
    const snapshot = {
      current: 'session-target',
      ids: ['session-target'],
      byId: { 'session-target': { title: 'Target session', running: false } },
    }
    const contributions = []
    const services = {
      sessions: { list: { getSnapshot: () => snapshot }, refresh() { return Promise.resolve() } },
      contextMenus: {
        register(contribution) { contributions.push(contribution); return () => {} },
        notify() {},
      },
    }
    const { window, registered, mount, provide } = mountStatefulClient({
      storage: createMemoryStorage(),
      services,
      fetch: () => Promise.reject(new Error('该用例不应发起网络请求')),
    })
    const dialog = dialogOf(registered)
    assert.equal(dialog.descriptor.locale, undefined, 'locale 未到时不能声明需要的 slot seat')
    const tree = mount(dialog.component, {})
    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
      detail: { sessionId: 'session-target', title: null, running: false },
    }))
    assert.equal(tree()?.props?.title, '删除会话')
    assert.equal(contributions[0].observe().length, 0)

    provide('locale', locale)

    assert.equal(locale.listenerCount, 1, 'runtime 应订阅晚到的 locale 服务')
    assert.equal(tree()?.props?.title, 'Delete session', '已挂载的弹窗应随晚到 locale 重绘')
    assert.equal(contributions[0].observe()[0], locale, '菜单 observe 必须动态读取当前 locale')
    assert.equal(contributions[1].observe()[0], locale)

    locale.setLanguage('zh')
    assert.equal(tree()?.props?.title, '删除会话')
    locale.setLanguage('en')
    assert.equal(tree()?.props?.title, 'Delete session')
  })

  test('slot 提前提供的 t 仍优先于 runtime 回退翻译', () => {
    const locale = {
      register() {},
      subscribe() { return () => {} },
      bind() { return (key) => `SERVICE:${key}` },
    }
    const snapshot = {
      current: 'session-target',
      ids: ['session-target'],
      byId: { 'session-target': { title: 'Target session', running: false } },
    }
    const { window, registered, mount } = mountStatefulClient({
      storage: createMemoryStorage(),
      services: {
        locale,
        sessions: { list: { getSnapshot: () => snapshot }, refresh() { return Promise.resolve() } },
        contextMenus: { register() { return () => {} }, notify() {} },
      },
      fetch: () => Promise.reject(new Error('该用例不应发起网络请求')),
    })
    const dialog = dialogOf(registered)
    assert.equal(dialog.descriptor.locale, 'session-delete')
    const tree = mount(dialog.component, { t: (key) => `SEAT:${key}` })
    window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
      detail: { sessionId: 'session-target', title: null, running: false },
    }))
    assert.equal(tree()?.props?.title, 'SEAT:dialog.title')
  })

  for (const [mode, label] of [['missing', '模块缺失'], ['renamed', '所需导出不是函数']]) {
    test(`可选 UI 原语${label}时：client 仍可加载，按钮、弹窗与删除流程走本地降级实现`, async () => {
      const snapshot = {
        current: 'session-target',
        ids: ['session-target', 'session-other'],
        byId: {
          'session-target': { title: 'Target session', running: false, retainedBy: { mainView: 1 } },
          'session-other': { title: 'Other session', running: false, retainedBy: { mainView: 0 } },
        },
      }
      const makeServices = () => ({
        sessions: { list: { getSnapshot: () => snapshot }, refresh() { return Promise.resolve() } },
        contextMenus: { register() { return () => {} }, notify() {} },
      })
      const storage = createMemoryStorage({ 'dsh.conversation.session-target': '草稿' })
      const headerHarness = mountStatefulClient({
        storage: createMemoryStorage(),
        services: makeServices(),
        fetch: () => Promise.reject(new Error('头部渲染不应发起网络请求')),
        primitives: mode,
      })
      const header = headerHarness.registered.find((entry) => entry.descriptor.name === 'conversation.session.header.actions')
      assert.ok(header, '即使私有 UI 原语不可用，也应注册会话头部按钮')
      const headerTree = headerHarness.mount(header.component, { sessionId: 'session-target' })()
      assert.equal(headerTree?.type, 'button')
      assert.equal(headerTree?.props?.['aria-label'], '删除会话')
      const fallbackIcon = headerTree?.props?.children
      assert.equal(typeof fallbackIcon?.type, 'function', '应退回内置垃圾桶图标组件')
      assert.equal(fallbackIcon.type(fallbackIcon.props)?.type, 'svg')

      const calls = []
      const fetch = (url, init) => {
        calls.push({ url, init })
        if (url.endsWith('chameleon.session.delete')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, complete: true }) })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) })
      }
      const { window, registered, mount } = mountStatefulClient({
        storage,
        services: makeServices(),
        fetch,
        primitives: mode,
      })
      const dialog = dialogOf(registered)
      const portalCalls = []
      function TestDocumentPortal({ children }) {
        portalCalls.push('render')
        return children === undefined ? null : children
      }
      function useTestDocumentPortal() {
        portalCalls.push('hook')
        return TestDocumentPortal
      }
      const tree = mount(dialog.component, { useDocumentPortal: useTestDocumentPortal })
      window.dispatchEvent(new window.CustomEvent('chameleon:delete-session', {
        detail: { sessionId: 'session-target', title: 'Target session', running: false },
      }))
      const opened = tree()
      assert.ok(portalCalls.includes('hook'), '降级弹窗必须采用 shell.overlay 提供的文档级 portal')
      assert.ok(portalCalls.includes('render'), '弹窗内容应经文档级 portal 渲染，避免困在低层 stacking context')
      assert.equal(opened?.type, 'div')
      assert.equal(opened?.props?.['data-session-delete-fallback'], 'modal')
      const dialogNode = nodesOf(opened).find((node) => node.props?.role === 'dialog')
      assert.ok(dialogNode, '应渲染带 role=dialog 的本地弹窗')
      assert.equal(dialogNode.props['aria-modal'], 'true')
      assert.equal(dialogNode.props['aria-label'], '删除会话')
      assert.match(JSON.stringify(opened), /session-target/)
      assert.match(JSON.stringify(opened), /我已了解后果/)

      const checkbox = nodesOf(opened).find((node) => node.type === 'input' && node.props?.type === 'checkbox')
      assert.ok(checkbox, '本地弹窗应保留风险确认勾选框')
      checkbox.props.onChange({ target: { checked: true } })
      const confirm = nodesOf(tree()).find((node) => node.type === 'button' && node.props?.children === '删除')
      assert.ok(confirm, '本地弹窗应保留删除按钮')
      assert.equal(confirm.props.disabled, false, '勾选确认后才能继续')
      confirm.props.onClick()
      await new Promise((resolve) => setTimeout(resolve, 20))

      const posted = calls.filter((call) => call.url.endsWith('chameleon.session.delete'))
      assert.equal(posted.length, 1)
      assert.equal(posted[0].init.body, JSON.stringify({ sessionId: 'session-target' }))
      assert.equal(storage.getItem('dsh.conversation.session-target'), null)
      assert.equal(tree(), null, '删除成功后本地弹窗应关闭')

      // 无 contextMenus 时的旧侧栏条目是另一个降级入口，也必须可挂载并发出同一个页面事件。
      const legacyServices = makeServices()
      delete legacyServices.contextMenus
      const legacyHarness = mountStatefulClient({
        storage: createMemoryStorage(),
        services: legacyServices,
        fetch,
        primitives: mode,
      })
      const legacyEvents = []
      legacyHarness.window.addEventListener('chameleon:delete-session', (event) => { legacyEvents.push(event.detail) })
      const legacy = legacyHarness.registered.find((entry) => entry.descriptor.name === 'sidebar.workspaces.session.menu.item')
      assert.ok(legacy, '无 contextMenus 时仍应注册旧侧栏菜单项')
      const menuTree = legacyHarness.mount(legacy.component, {
        sessionId: 'session-legacy',
        displayTitle: 'Legacy session',
      })()
      assert.equal(menuTree?.type, 'button')
      assert.equal(menuTree?.props?.role, 'menuitem')
      assert.match(JSON.stringify(menuTree?.props?.children), /删除会话/)
      menuTree.props.onClick()
      assert.equal(legacyEvents.length, 1)
      assert.equal(legacyEvents[0].sessionId, 'session-legacy')
    })
  }
})
