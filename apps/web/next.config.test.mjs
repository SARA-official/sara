import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'

import buildSlot from './next-build-slot.js'

const {
  ACTIVE_NEXT_DIST_DIR,
  BOARD_CANDIDATE_DIST_DIR,
  BOARD_CANDIDATE_SELECTOR,
  DEMO_BUILD_SELECTOR_PREFIX,
  DEMO_BUILD_SELECTOR_PATTERN,
  resolveNextDistDir,
  retainPreviousStaticAssets,
} = buildSlot

const WEB_ROOT = dirname(fileURLToPath(import.meta.url))
const NEXT_CONFIG_SOURCE = await readFile(new URL('./next.config.js', import.meta.url), 'utf8')
const PORTRAIT_OWNER_SOURCE = await readFile(
  new URL('./src/lib/sara-portrait.ts', import.meta.url),
  'utf8'
)
const CHAT_PAGE_SOURCE = await readFile(new URL('./src/app/chat/page.tsx', import.meta.url), 'utf8')
const HOME_PAGE_SOURCE = await readFile(new URL('./src/app/page.tsx', import.meta.url), 'utf8')
const ROOT_LAYOUT_SOURCE = await readFile(new URL('./src/app/layout.tsx', import.meta.url), 'utf8')

function sourceIndex(source, fragment) {
  const index = source.indexOf(fragment)
  assert.notEqual(index, -1, `Expected source fragment: ${fragment}`)
  return index
}

test('the Board candidate build slot defaults to the active Next.js slot', () => {
  assert.equal(resolveNextDistDir(), ACTIVE_NEXT_DIST_DIR)
  assert.equal(resolveNextDistDir(''), ACTIVE_NEXT_DIST_DIR)
  assert.equal(ACTIVE_NEXT_DIST_DIR, '.next')
})

test('the Board candidate build slot is fixed and leaves the active build path untouched', () => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(resolveNextDistDir(BOARD_CANDIDATE_SELECTOR), BOARD_CANDIDATE_DIST_DIR)
  }

  assert.equal(BOARD_CANDIDATE_SELECTOR, 'board-candidate')
  assert.equal(BOARD_CANDIDATE_DIST_DIR, '.next-board-candidate')
  assert.notEqual(
    resolve(WEB_ROOT, BOARD_CANDIDATE_DIST_DIR),
    resolve(WEB_ROOT, ACTIVE_NEXT_DIST_DIR)
  )
})

test('Demo production builds use a fresh SHA-specific dist path', () => {
  const buildCommit = 'a'.repeat(40)
  const selector = `${DEMO_BUILD_SELECTOR_PREFIX}${buildCommit}`
  const distDir = resolveNextDistDir(selector)

  assert.equal(DEMO_BUILD_SELECTOR_PATTERN.test(selector), true)
  assert.equal(distDir, `.next-demo-${buildCommit}`)
  assert.notEqual(resolve(WEB_ROOT, distDir), resolve(WEB_ROOT, ACTIVE_NEXT_DIST_DIR))
  assert.notEqual(resolve(WEB_ROOT, distDir), resolve(WEB_ROOT, BOARD_CANDIDATE_DIST_DIR))
})

test('the Board candidate selector remains fixed while Demo retention is SHA-scoped', () => {
  assert.equal(resolveNextDistDir(BOARD_CANDIDATE_SELECTOR), BOARD_CANDIDATE_DIST_DIR)
  assert.notEqual(resolveNextDistDir(BOARD_CANDIDATE_SELECTOR), ACTIVE_NEXT_DIST_DIR)
  assert.throws(() => resolveNextDistDir(ACTIVE_NEXT_DIST_DIR), /Unsupported SARA_WEB_BUILD_SLOT/u)
  assert.throws(
    () => resolveNextDistDir(BOARD_CANDIDATE_DIST_DIR),
    /Unsupported SARA_WEB_BUILD_SLOT/u
  )
})

test('prior native static assets survive one switch without overwriting or inheriting grandparents', () => {
  const webRoot = mkdtempSync(join(tmpdir(), 'sara-static-retention-'))
  const previousSha = 'a'.repeat(40)
  const nextSha = 'b'.repeat(40)
  const thirdSha = 'c'.repeat(40)
  const slot = (sha) => join(webRoot, resolveNextDistDir(`demo-${sha}`), 'static')
  const put = (sha, file, contents) => {
    const path = join(slot(sha), file)
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, contents)
  }
  try {
    put(previousSha, 'chunks/app/layout-old.js', 'previous layout')
    put(previousSha, 'chunks/shared.js', 'previous shared')
    put(nextSha, 'chunks/app/layout-new.js', 'next layout')
    put(nextSha, 'chunks/shared.js', 'next shared')

    const first = retainPreviousStaticAssets({ webRoot, previousSha, nextSha })
    assert.deepEqual(first.copied, ['chunks/app/layout-old.js'])
    assert.equal(readFileSync(join(slot(nextSha), 'chunks/app/layout-old.js'), 'utf8'), 'previous layout')
    assert.equal(readFileSync(join(slot(nextSha), 'chunks/app/layout-new.js'), 'utf8'), 'next layout')
    assert.equal(readFileSync(join(slot(nextSha), 'chunks/shared.js'), 'utf8'), 'next shared')
    assert.deepEqual(
      JSON.parse(readFileSync(join(webRoot, resolveNextDistDir(`demo-${nextSha}`), '.sara-original-static-files.json'), 'utf8')).files,
      ['chunks/app/layout-new.js', 'chunks/shared.js']
    )

    put(thirdSha, 'chunks/app/layout-third.js', 'third layout')
    const second = retainPreviousStaticAssets({ webRoot, previousSha: nextSha, nextSha: thirdSha })
    assert.deepEqual(second.copied, ['chunks/app/layout-new.js', 'chunks/shared.js'])
    assert.equal(readFileSync(join(slot(thirdSha), 'chunks/app/layout-new.js'), 'utf8'), 'next layout')
    assert.equal(readFileSync(join(slot(thirdSha), 'chunks/shared.js'), 'utf8'), 'next shared')
    assert.equal(readFileSync(join(slot(thirdSha), 'chunks/app/layout-third.js'), 'utf8'), 'third layout')
    assert.throws(() => readFileSync(join(slot(thirdSha), 'chunks/app/layout-old.js')), /ENOENT/u)
    assert.throws(
      () => retainPreviousStaticAssets({ webRoot, previousSha: '../', nextSha: thirdSha }),
      /exact lowercase 40-character build SHAs/u
    )
  } finally {
    rmSync(webRoot, { recursive: true, force: true })
  }
})

test('an invalid selector fails before plugin or Next configuration consumption', () => {
  for (const invalidSelector of [
    'preview',
    '.next',
    '.next-board-candidate',
    'demo-../x',
    `demo-${'A'.repeat(40)}`,
    `demo-${'a'.repeat(39)}`,
    ' ',
  ]) {
    assert.throws(() => resolveNextDistDir(invalidSelector), /Unsupported SARA_WEB_BUILD_SLOT/u)
  }

  const resolverLoad = sourceIndex(
    NEXT_CONFIG_SOURCE,
    "const { resolveNextDistDir } = require('./next-build-slot')"
  )
  const selectorConsumption = sourceIndex(
    NEXT_CONFIG_SOURCE,
    'const distDir = resolveNextDistDir(process.env.SARA_WEB_BUILD_SLOT)'
  )
  const pluginConsumption = sourceIndex(
    NEXT_CONFIG_SOURCE,
    "const createNextIntlPlugin = require('next-intl/plugin')"
  )
  const configConstruction = sourceIndex(NEXT_CONFIG_SOURCE, 'const nextConfig = {')
  const distDirConfiguration = sourceIndex(NEXT_CONFIG_SOURCE, '  distDir,')
  const configExport = sourceIndex(NEXT_CONFIG_SOURCE, 'module.exports = withNextIntl(nextConfig)')

  assert.ok(resolverLoad < selectorConsumption)
  assert.ok(selectorConsumption < pluginConsumption)
  assert.ok(selectorConsumption < configConstruction)
  assert.ok(configConstruction < distDirConfiguration)
  assert.ok(distDirConfiguration < configExport)
})

test('the canonical portrait URL is content-addressed and has one immutable asset', async () => {
  const portraitPath = PORTRAIT_OWNER_SOURCE.match(/'(\/sara-portrait\.([a-f0-9]{64})\.jpg)'/u)
  assert.ok(portraitPath)

  const asset = await readFile(resolve(WEB_ROOT, 'public', portraitPath[1].slice(1)))
  assert.equal(createHash('sha256').update(asset).digest('hex'), portraitPath[2])
  await assert.rejects(access(resolve(WEB_ROOT, 'public', 'sara-portrait.jpg')))

  assert.match(NEXT_CONFIG_SOURCE, new RegExp(`source:\\s*'${portraitPath[1]}'`, 'u'))
  assert.match(NEXT_CONFIG_SOURCE, /public, max-age=31536000, immutable/u)
  assert.doesNotMatch(NEXT_CONFIG_SOURCE, /source:\s*['"]\/sara-portrait\.jpg['"]/u)
})

test('only the Chat route emits the canonical high-priority portrait preload', () => {
  for (const source of [CHAT_PAGE_SOURCE]) {
    assert.match(source, /import \{ SARA_PORTRAIT_SRC \} from '@\/lib\/sara-portrait'/u)
    assert.match(
      source,
      /<link rel="preload" as="image" href=\{SARA_PORTRAIT_SRC\} fetchPriority="high" \/>/u
    )
  }

  assert.match(HOME_PAGE_SOURCE, /redirect\('\/today'\)/u)
  assert.doesNotMatch(HOME_PAGE_SOURCE, /SARA_PORTRAIT_SRC|rel="preload"/u)
  assert.doesNotMatch(ROOT_LAYOUT_SOURCE, /SARA_PORTRAIT_SRC|rel="preload"/u)
})


test('inactive route retention is reduced only in dev and the real webpack/HMR configuration is preserved', () => {
  for (const nodeEnv of ['development', 'production']) {
    const result = JSON.parse(execFileSync(process.execPath, ['-e', `
      const config = require('./next.config.js')
      // The real next-intl wrapper and SARA webpack callback, with an existing cache
      // policy, prove that reducing retention leaves Next's dev cache/HMR inputs alone.
      const cache = {type: 'filesystem', maxMemoryGenerations: 0}
      const plugins = [{name: 'existing-refresh-plugin'}]
      const input = {context: process.cwd(), cache, plugins, resolve: {alias: {}, fallback: {}}, module: {rules: []}}
      const output = config.webpack(input, {dev: process.env.NODE_ENV === 'development',
        isServer: false, dir: process.cwd(), webpack: {}})
      console.log(JSON.stringify({retention: config.onDemandEntries ?? null,
        cachePreserved: output.cache === cache, pluginsPreserved: output.plugins === plugins,
        canvas: output.resolve.alias.canvas, i18n: Boolean(output.resolve.alias['next-intl/config']),
        webpack: typeof config.webpack, distDir: config.distDir}))
    `], {cwd: WEB_ROOT, encoding: 'utf8', env: {...process.env, NODE_ENV: nodeEnv,
      SARA_WEB_BUILD_SLOT: ''}}))
    assert.deepEqual(result.retention, nodeEnv === 'development'
      ? {maxInactiveAge: 25_000, pagesBufferLength: 2} : null)
    assert.equal(result.cachePreserved, true)
    assert.equal(result.pluginsPreserved, true)
    assert.equal(result.canvas, false)
    assert.equal(result.i18n, true)
    assert.equal(result.webpack, 'function')
    assert.equal(result.distDir, ACTIVE_NEXT_DIST_DIR)
  }
})


test('SHA-slot webpack resolves workspace roots and subpaths from its pinned tree with shared dependencies', () => {
  for (const selector of ['', BOARD_CANDIDATE_SELECTOR, `demo-${'a'.repeat(40)}`]) {
    const result = JSON.parse(execFileSync(process.execPath, ['-e', `
      const path = require('node:path')
      const config = require('./next.config.js')
      const input = {context: process.cwd(), resolve: {alias: {retained: '/retained'}, fallback: {}}, module: {rules: []}}
      const output = config.webpack(input, {dev: false, isServer: false, dir: process.cwd(), webpack: {}})
      const aliases = output.resolve.alias
      if (!process.env.SARA_WEB_BUILD_SLOT.startsWith('demo-')) {
        console.log(JSON.stringify({aliases: {retained: aliases.retained, ui: aliases['@sara/ui'] ?? null,
          contracts: aliases['@sara/contracts'] ?? null}, resolved: []}))
      } else {
        const webpack = require('next/dist/compiled/webpack/webpack').webpack
        const compiler = webpack({mode: 'none', context: process.cwd(),
          resolve: {...output.resolve, extensions: ['.ts', '.tsx', '.js']}})
        const resolver = compiler.resolverFactory.get('normal')
        Promise.all(['@sara/ui', '@sara/contracts', '@sara/contracts/src/application-route-registry'].map(request =>
          new Promise((resolve, reject) => resolver.resolve({}, process.cwd(), request, {},
            (error, result) => error ? reject(error) : resolve(result)))))
          .then(resolved => new Promise((resolve, reject) => compiler.close(error => error ? reject(error) : resolve(resolved))))
          .then(resolved => console.log(JSON.stringify({aliases: {retained: aliases.retained,
            ui: aliases['@sara/ui'], contracts: aliases['@sara/contracts']}, resolved})))
          .catch(error => { console.error(error.message); process.exitCode = 1 })
      }
    `], {cwd: WEB_ROOT, encoding: 'utf8', env: {...process.env,
      NODE_ENV: 'production', SARA_WEB_BUILD_SLOT: selector}}))
    assert.equal(result.aliases.retained, '/retained')
    if (selector.startsWith('demo-')) {
      assert.equal(result.aliases.ui, resolve(WEB_ROOT, '../../packages/ui'))
      assert.equal(result.aliases.contracts, resolve(WEB_ROOT, '../../packages/contracts'))
      assert.deepEqual(result.resolved, [
        resolve(WEB_ROOT, '../../packages/ui/src/index.ts'),
        resolve(WEB_ROOT, '../../packages/contracts/src/index.ts'),
        resolve(WEB_ROOT, '../../packages/contracts/src/application-route-registry.ts'),
      ])
    } else {
      assert.equal(result.aliases.ui, null)
      assert.equal(result.aliases.contracts, null)
      assert.deepEqual(result.resolved, [])
    }
  }
})


test('production static retention reads the previous immutable SHA worktree without changing it', () => {
  const root = mkdtempSync(join(tmpdir(), 'sara-cross-root-static-'))
  const previousWebRoot = join(root, 'previous-web'), webRoot = join(root, 'next-web')
  const previousSha = 'a'.repeat(40), nextSha = 'b'.repeat(40)
  const previousStatic = join(previousWebRoot, resolveNextDistDir(`demo-${previousSha}`), 'static')
  const nextStatic = join(webRoot, resolveNextDistDir(`demo-${nextSha}`), 'static')
  try {
    mkdirSync(previousStatic, { recursive: true }); mkdirSync(nextStatic, { recursive: true })
    writeFileSync(join(previousStatic, 'old.js'), 'old native chunk')
    writeFileSync(join(nextStatic, 'new.js'), 'new native chunk')
    const result = retainPreviousStaticAssets({ webRoot, previousWebRoot, previousSha, nextSha })
    assert.deepEqual(result.copied, ['old.js'])
    assert.equal(readFileSync(join(nextStatic, 'old.js'), 'utf8'), 'old native chunk')
    assert.equal(readFileSync(join(previousStatic, 'old.js'), 'utf8'), 'old native chunk')
    assert.throws(() => readFileSync(join(previousStatic, 'new.js')), /ENOENT/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
