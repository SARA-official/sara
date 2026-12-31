import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const PACKAGE_ROOT = resolve(__dirname, '..')
const SOURCE_ROOT = resolve(PACKAGE_ROOT, 'src')

/** Everything the gateway ships may import: Node built-ins, its own files, and the wire contracts. */
const ALLOWED_PACKAGES = new Set(['@sara/plugin-contracts'])
/** Backend, storage and database code that must never be reachable from the gateway. */
const FORBIDDEN = [
  /(?:^|\/)apps\/core(?:\/|$)/u,
  /(?:^|\/)apps\/plugin-runner(?:\/|$)/u,
  /(?:^|\/)plugins\/[^/]+(?:\/|$)/u,
  /^@sara\/(?:core|plugin-runner|db|dev-control)(?:\/|$)/u,
  /(?:^|\/)node_modules\/(?:pg|pg-[^/]+|postgres|kysely|@supabase\/[^/]+|redis|ioredis|mysql2?|sqlite3|better-sqlite3|mongodb|@aws-sdk\/[^/]+|tar)\//u,
  /^(?:pg|pg-[a-z-]+|postgres|kysely|@supabase\/.+|redis|ioredis|mysql2?|sqlite3|better-sqlite3|mongodb|@aws-sdk\/.+)$/u,
]
/** Transitive packages the wire contracts bring in; a new one needs a review, not a silent pass. */
const ALLOWED_BUNDLED_PACKAGES = new Set([
  'zod',
  'ajv',
  'ajv-formats',
  'fast-deep-equal',
  'fast-uri',
  'json-schema-traverse',
])
const NODE_BUILTINS = new Set(builtinModules)

const sourceFiles = (): string[] =>
  readdirSync(SOURCE_ROOT, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(?:ts|mts|cts|js|mjs|cjs)$/u.test(file))
    .map((file) => join(SOURCE_ROOT, file))

/**
 * `frame-shell.ts` carries the browser script the gateway serves to the sandboxed plugin frame as
 * a string; it is sent as bytes and never evaluated by the gateway process, and it has to
 * `import()` the plugin's module in the browser. Only that one template literal is exempt from the
 * dynamic-loading scan; the rest of the file (and its import graph) is checked like any source.
 */
const BROWSER_PAYLOAD = /export const FRAME_SHELL_SCRIPT = `[^`]*`/u
const gatewayProcessSource = (file: string): string => {
  const source = readFileSync(file, 'utf8')
  if (!file.endsWith('/frame-shell.ts')) return source
  expect(source).toMatch(BROWSER_PAYLOAD)
  return source.replace(BROWSER_PAYLOAD, '')
}

const importsOf = (file: string): string[] =>
  ts
    .preProcessFile(readFileSync(file, 'utf8'), true, true)
    .importedFiles.map((reference) => reference.fileName)

describe('backend-import negative proof (static source graph)', () => {
  it('imports only Node built-ins, its own modules, and the plugin wire contracts', () => {
    const files = sourceFiles()
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      for (const specifier of importsOf(file)) {
        const allowed =
          specifier.startsWith('./') ||
          (specifier.startsWith('node:') && NODE_BUILTINS.has(specifier.slice(5))) ||
          ALLOWED_PACKAGES.has(specifier)
        expect({ file, specifier, allowed }).toEqual({ file, specifier, allowed: true })
        expect(FORBIDDEN.some((pattern) => pattern.test(specifier))).toBe(false)
      }
    }
  })

  it('contains no dynamic module loading, code evaluation, or process spawning', () => {
    for (const file of sourceFiles()) {
      const source = gatewayProcessSource(file)
      expect(source).not.toMatch(/\brequire\s*\(/u)
      expect(source).not.toMatch(/\bimport\s*\(/u)
      expect(source).not.toMatch(/\beval\s*\(|\bnew\s+Function\s*\(/u)
      expect(source).not.toMatch(/node:(?:child_process|vm|worker_threads|cluster)/u)
      // Loaders that bypass the import graph: `createRequire(...)('pg')`, `Function('return require')`,
      // native addons, and the process-internal module handles.
      expect(source).not.toMatch(/node:module|\bcreateRequire\b|\bFunction\s*\(/u)
      expect(source).not.toMatch(/\bprocess\.(?:binding|_linkedBinding|dlopen|mainModule)\b/u)
      expect(source).not.toMatch(/\bmodule\.require\b|\bglobalThis\.require\b/u)
    }
  })

  it('exempts only the frame shell browser payload from the dynamic-loading scan', () => {
    const shell = join(SOURCE_ROOT, 'frame-shell.ts')
    expect(importsOf(shell)).toEqual([])
    expect(readFileSync(shell, 'utf8')).toMatch(/\bimport\s*\(/u)
    expect(gatewayProcessSource(shell)).not.toMatch(/\bimport\s*\(|\brequire\s*\(/u)
  })

  it('detects a forbidden import when one is present (the check has a positive pole)', () => {
    const probe = ts
      .preProcessFile(
        "import { Pool } from 'pg'\nimport x from '../../core/src/index'\nconst y = import('../../plugin-runner/src/supervisor')",
        true,
        true
      )
      .importedFiles.map((reference) => reference.fileName)
    expect(probe).toEqual(['pg', '../../core/src/index', '../../plugin-runner/src/supervisor'])
    expect(probe.filter((specifier) => !specifier.startsWith('./')).length).toBe(3)
    expect(FORBIDDEN.some((pattern) => pattern.test('pg'))).toBe(true)
    expect(FORBIDDEN.some((pattern) => pattern.test('apps/plugin-runner/src/supervisor'))).toBe(
      true
    )
  })
})

describe('backend-import negative proof (shipped bundle)', () => {
  let outputDirectory = ''
  let inputs: string[] = []
  let externals: string[] = []

  beforeAll(() => {
    outputDirectory = mkdtempSync(join(tmpdir(), 'plugin-gateway-build-'))
    execFileSync(process.execPath, [resolve(PACKAGE_ROOT, 'scripts/build.mjs'), outputDirectory], {
      cwd: PACKAGE_ROOT,
      stdio: 'pipe',
    })
    const metafile = JSON.parse(readFileSync(join(outputDirectory, 'meta.json'), 'utf8')) as {
      inputs: Record<string, unknown>
      outputs: Record<string, { imports: Array<{ path: string; external?: boolean }> }>
    }
    inputs = Object.keys(metafile.inputs)
    externals = Object.values(metafile.outputs).flatMap((output) =>
      output.imports.filter((entry) => entry.external === true).map((entry) => entry.path)
    )
  })
  afterAll(() => rmSync(outputDirectory, { recursive: true, force: true }))

  it('bundles no Core, runner, plugin backend, database, or storage client source', () => {
    expect(inputs.length).toBeGreaterThan(5)
    for (const input of inputs) {
      expect({ input, forbidden: FORBIDDEN.some((pattern) => pattern.test(input)) }).toEqual({
        input,
        forbidden: false,
      })
    }
  })

  it('bundles only reviewed third-party packages', () => {
    const packages = new Set(
      inputs
        .filter((input) => input.includes('node_modules/'))
        .map((input) => {
          const rest = input.slice(input.lastIndexOf('node_modules/') + 'node_modules/'.length)
          const parts = rest.split('/')
          return rest.startsWith('@') ? `${parts[0]}/${parts[1]}` : (parts[0] as string)
        })
    )
    for (const name of packages) expect(ALLOWED_BUNDLED_PACKAGES.has(name)).toBe(true)
  })

  it('leaves only Node built-ins external at runtime', () => {
    for (const path of externals) {
      expect(NODE_BUILTINS.has(path.replace(/^node:/u, ''))).toBe(true)
    }
  })

  it('ships workspace source only from the gateway and the plugin wire contracts', () => {
    for (const input of inputs.filter((value) => !value.includes('node_modules/'))) {
      expect(/^src\/|packages\/plugin-contracts\/src\//u.test(input)).toBe(true)
    }
  })
})
