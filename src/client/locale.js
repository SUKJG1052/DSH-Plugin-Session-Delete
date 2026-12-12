/**
 * Copy + locale plumbing.
 *
 * The dictionaries are registered with the client `locale` service under our
 * namespace; slot entries declare `locale: NS` so the renderer hands each
 * component a live `t` seat. A composition without the service still renders:
 * `translate()` falls back to the dictionaries, chosen by browser language, and
 * `useLocaleRevision()` re-renders when the service arrives late or the user
 * switches language.
 */
import React from 'react'

const { useState, useEffect } = React

export const NS = 'session-delete'

export const zh = {
  'dialog.title': '删除会话',
  'dialog.cancel': '取消',
  'dialog.confirm': '删除',
  'dialog.confirming': '删除中…',
  'dialog.deleting': '正在删除…',
  'dialog.untitled': '未命名会话',
  'dialog.session': '会话：',
  'dialog.sessionId': '序列号：',
  'dialog.runningWarn': '⚠ 会话正在运行',
  'dialog.runningBadge': '运行中',
  'dialog.ack': '我已了解后果，确认删除',
  'dialog.ambiguousDesc': '找到多个同名或相似标题的会话，无法确定要删哪一个。请从下面选择具体会话（删除只针对选中的那一个）。',
  'dialog.notFoundDesc': '未能在会话列表中找到该会话（可能已被删除或列表尚未刷新），请刷新后重试。',
  'dialog.listUnavailable': '无法读取会话列表，暂时不能确定要删除哪一个会话。请刷新页面后重试。',
  'dialog.staleTarget': '目标会话已失效或已不在列表中，请关闭后重新选择。',
  'dialog.runningDesc': '该会话正在运行，删除会立即停止其任务（含关联子智能体与后台任务）并永久删除，正在进行的操作将中断且无法恢复。',
  'dialog.deleteDesc': '将永久删除该会话及其本地记录（会话日志、投影缓存、工作区记账、子智能体、定时任务，以及本机临时文件与不再被其它会话引用的附件）；此操作不可恢复。',
  'button.title': '删除会话',
  'button.titleRunning': '删除会话（运行中，删除将停止任务）',
  'menu.delete': '删除会话',
  'toast.deleted': '会话已永久删除',
  'toast.partial': '会话已删除，但部分子项未能清理（详情见删除结果）',
}

export const en = {
  'dialog.title': 'Delete session',
  'dialog.cancel': 'Cancel',
  'dialog.confirm': 'Delete',
  'dialog.confirming': 'Deleting…',
  'dialog.deleting': 'Deleting…',
  'dialog.untitled': 'Untitled session',
  'dialog.session': 'Session: ',
  'dialog.sessionId': 'Session ID: ',
  'dialog.runningWarn': '⚠ Session is running',
  'dialog.runningBadge': 'running',
  'dialog.ack': 'I understand the consequences. Confirm deletion',
  'dialog.ambiguousDesc': 'Several sessions share this title (or a similar one), so the target is ambiguous. Choose the exact session below — only that one is deleted.',
  'dialog.notFoundDesc': 'Could not find this session in the session list (it may have been deleted or the list has not refreshed yet). Please refresh and try again.',
  'dialog.listUnavailable': 'The session list could not be read, so the target cannot be determined. Please refresh the page and try again.',
  'dialog.staleTarget': 'The target session is no longer valid or no longer listed. Close this dialog and choose it again.',
  'dialog.runningDesc': 'This session is running. Deleting it will stop its task (including subagents and background jobs) immediately and remove it permanently; any work in progress will be interrupted and cannot be recovered.',
  'dialog.deleteDesc': 'This will permanently delete the session and its local records (session log, projection cache, workspace accounting, subagents, scheduled tasks, temporary files and attachments no other session still references). This action cannot be undone.',
  'button.title': 'Delete session',
  'button.titleRunning': 'Delete session (running — deleting will stop the task)',
  'menu.delete': 'Delete session',
  'toast.deleted': 'Session permanently deleted',
  'toast.partial': 'Session deleted, but some items could not be cleaned up (see the delete report)',
}

/** Module-level handle to the client LocaleRuntime; refreshed by a deferred inject. */
let service = null
/** Translator bound to our namespace, rebuilt when the service instance changes. */
let bound = null
let boundFor = null

export function localeService() {
  return service
}

/** Register our dictionaries when the service exists; a no-op keeps the fallback live. */
export function adoptLocale(locale, ctx) {
  if (!locale) return
  service = locale
  bound = null
  boundFor = null
  try {
    if (typeof locale.register === 'function') {
      ctx.effect(() => locale.register(NS, { zh, en }))
    }
  } catch {
    /* namespace already registered: keep the existing copy */
  }
}

export function fallbackLang() {
  if (typeof navigator === 'undefined') return 'zh'
  for (const tag of (navigator.languages || []).concat([navigator.language])) {
    const primary = String(tag || '').toLowerCase().split('-')[0]
    if (primary === 'zh' || primary === 'en') return primary
  }
  return 'zh'
}

/**
 * The namespace-bound translator (`locale.bind(ns)`), which is the current
 * LocaleRuntime shape. Older runtimes expose `translate(ns, key)` instead; both
 * are tried so neither a late service nor an older shell breaks the copy.
 */
function boundTranslator() {
  if (!service) return null
  if (bound !== null && boundFor === service) return bound
  try {
    if (typeof service.bind === 'function') {
      const translator = service.bind(NS)
      if (typeof translator === 'function') {
        bound = translator
        boundFor = service
        return bound
      }
    }
  } catch {
    /* fall back to the two-argument form below */
  }
  return null
}

/** Resolve one key: bound translator → `translate(ns, key)` → built-in dict → key. */
export function translate(key, params) {
  const translator = boundTranslator()
  if (translator) {
    try {
      const text = translator(key, params)
      if (typeof text === 'string' && text !== key) return text
    } catch {
      /* fall through to the fallback chain */
    }
  }
  if (service && typeof service.translate === 'function') {
    const text = service.translate(NS, key)
    if (typeof text === 'string' && text !== key) return text
  }
  return (fallbackLang() === 'en' ? en : zh)[key] || key
}

/** Re-render on locale snapshot changes (late service arrival, language switch). */
export function useLocaleRevision() {
  const [, setRevision] = useState(0)
  useEffect(() => {
    if (!service || typeof service.subscribe !== 'function') return undefined
    return service.subscribe(() => setRevision((value) => value + 1))
  }, [])
}
