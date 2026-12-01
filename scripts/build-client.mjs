#!/usr/bin/env node
/**
 * Build `src/client.js` — the single classic-script bundle DSH actually loads.
 *
 * DSH serves a plugin's client half as ONE `<script>` per package
 * (`window.__ModuleLoader__.load({ id, factory })`, lazy CJS). It does not
 * follow `import` at runtime, so the shipped bundle must be self-contained:
 * module bodies are concatenated into the factory, imports become `require` /
 * registry lookups, and `export` declarations become `Object.assign(exports, …)`.
 *
 * Source of truth is `src/client/*.js` (plain ESM, readable, editable).
 *   node scripts/build-client.mjs           # write src/client.js
 *   node scripts/build-client.mjs --check   # exit 1 when the bundle is stale
 *
 * Keep the sources inside the subset enforced below (top-of-file, one
 * `import … from '…'` per line; `export function` / `export const` /
 * `export { a, b }`); anything else fails the build loudly instead of
 * silently emitting a broken bundle.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const OUT = join(ROOT, 'src', 'client.js')
const PKG_ID = '@sukjg1052/dsh-plugin-session-delete'

/** Dependency order: every local import must point backwards in this list. */
const MODULES = ['api', 'icons', 'locale', 'storage', 'services', 'dialog', 'buttons', 'entry']

const RE_IMPORT_DEFAULT = /^import\s+([A-Za-z_$][\w$]*)\s+from\s+'([^']+)'\s*;?\s*$/
const RE_IMPORT_NAMED = /^import\s*\{([^}]+)\}\s*from\s+'([^']+)'\s*;?\s*$/
const RE_IMPORT_BARE = /^import\s+'([^']+)'\s*;?\s*$/
const RE_EXPORT_DECL = /^export\s+((?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*))/
const RE_EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?\s*$/

const fail = (module, line, message) => {
  throw new Error(`build-client: ${module}:${line}: ${message}`)
}

const localName = (specifier) => specifier.replace(/^\.\//, '').replace(/\.js$/, '')

/** A complete import statement: `… from '…'` (or a bare `import '…'`) followed by nothing but a comment. */
const isCompleteImport = (text) => /^(?:import\s+[^;]*?from\s+'[^']+'|import\s+'[^']+')\s*;?\s*(?:[/*].*)?$/.test(text)

/**
 * Collapse `import` statements that span several lines into one line, keeping
 * the first line's number for diagnostics. Everything else passes through.
 */
function foldImports(lines) {
  const folded = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!/^\s*import\s/.test(line)) {
      folded.push({ text: line, line: index + 1 })
      continue
    }
    let text = line.trim()
    let end = index
    while (!isCompleteImport(text) && end + 1 < lines.length) {
      end += 1
      text = `${text} ${lines[end].trim()}`
    }
    if (!isCompleteImport(text)) fail('source', index + 1, `unterminated import: ${text}`)
    folded.push({ text, line: index + 1 })
    index = end
  }
  return folded
}

/** Rewrite one source file into an IIFE body plus its export list. */
function transform(name, source) {
  const exports = []
  const body = foldImports(source.split(/\r?\n/)).map(({ text: line, line: at }) => {

    let match = RE_IMPORT_DEFAULT.exec(line)
    if (match) {
      const [, binding, specifier] = match
      if (specifier.startsWith('./')) return `const ${binding} = __mods['${localName(specifier)}']`
      return `const ${binding} = require('${specifier}')`
    }

    match = RE_IMPORT_NAMED.exec(line)
    if (match) {
      const [, specifiers, specifier] = match
      const target = specifier.startsWith('./')
        ? `__mods['${localName(specifier)}']`
        : `require('${specifier}')`
      const bindings = specifiers
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .join(', ')
      return `const { ${bindings} } = ${target}`
    }

    match = RE_IMPORT_BARE.exec(line)
    if (match) return `require('${match[1]}')`

    match = RE_EXPORT_DECL.exec(line)
    if (match) {
      const declared = match[2] || match[3]
      if (!declared) fail(name, at, `unsupported export declaration: ${line.trim()}`)
      exports.push(declared)
      return line.replace(/^export\s+/, '')
    }

    match = RE_EXPORT_LIST.exec(line)
    if (match) {
      for (const part of match[1].split(',')) {
        const declared = part.trim().split(/\s+as\s+/)[0]
        if (declared) exports.push(declared)
      }
      return ''
    }

    if (/^\s*export\s/.test(line)) fail(name, at, `unsupported export form: ${line.trim()}`)
    if (/^\s*import\s/.test(line)) fail(name, at, `unsupported import form: ${line.trim()}`)
    return line
  })

  const assign = exports.length === 0
    ? ''
    : `  Object.assign(exports, { ${exports.map((id) => `${id}: ${id}`).join(', ')} })\n`

  const indent = (text, spaces) => text
    .split('\n')
    .map((line) => (line ? ' '.repeat(spaces) + line : ''))
    .join('\n')

  return {
    name,
    body: indent(body.join('\n').replace(/^\n+/, '').replace(/\n+$/, ''), 2),
    assign: indent(assign.trimEnd(), 2) + (assign ? '\n' : ''),
    exports,
  }
}

function build() {
  const seen = new Set()
  const chunks = MODULES.map((name) => {
    const file = join(ROOT, 'src', 'client', `${name}.js`)
    const source = readFileSync(file, 'utf8')
    for (const [, specifier] of source.matchAll(/from\s+'(\.\/[^']+)'/g)) {
      const dep = localName(specifier)
      if (!seen.has(dep)) {
        throw new Error(`build-client: src/client/${name}.js imports ./${dep}.js, which must be declared before it in MODULES`)
      }
    }
    const mod = transform(name, source)
    seen.add(name)
    return `    // ---- src/client/${name}.js ${'-'.repeat(Math.max(0, 60 - name.length))}\n`
      + `    __def('${name}', function (exports) {\n`
      + `${mod.body}\n`
      + `${mod.assign}    })\n`
  }).join('\n')

  return `/**
 * dsh-plugin-session-delete — CLIENT half (bundle).
 *
 * GENERATED FILE — do not edit. Edit src/client/*.js and run
 *   node scripts/build-client.mjs
 *
 * DSH loads this file as one classic script ("client-modules" protocol): the
 * factory receives \`require\` (react, react-dom, @deepseek-ai/dsh-client-ui-primitives
 * …) and returns the plugin's exports (\`apply\`, \`inject\`). No JSX; no top-level
 * import — that is why the module sources are inlined here.
 */
window.__ModuleLoader__.load({
  id: '${PKG_ID}',
  factory: (require) => {
    'use strict'

    const __mods = Object.create(null)
    const __def = (name, run) => {
      const exports = {}
      run(exports)
      __mods[name] = exports
      return exports
    }

${chunks}
    // ---- entry -----------------------------------------------------------------
    const __entry = __mods.entry
    return {
      apply: __entry.apply,
      inject: __entry.inject,
      __test: __entry.__test,
    }
  },
})
`
}

const output = build()
const args = process.argv.slice(2)

if (args.includes('--check')) {
  let current = ''
  try {
    current = readFileSync(OUT, 'utf8')
  } catch {
    console.error('build-client: src/client.js is missing — run `node scripts/build-client.mjs`')
    process.exit(1)
  }
  if (current !== output) {
    console.error('build-client: src/client.js is stale — run `node scripts/build-client.mjs`')
    process.exit(1)
  }
  console.log('build-client: src/client.js is up to date')
} else {
  writeFileSync(OUT, output)
  const bytes = Buffer.byteLength(output)
  console.log(`build-client: wrote src/client.js (${bytes} bytes, ${MODULES.length} modules)`)
}
