import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  FORBIDDEN_GENERIC_IDENTIFIERS,
  inspectPluginPlatformSource,
  inspectRepository,
  validateBrowserBoundary,
  validateExecutionPolicy,
  validateFixedCommand,
} from './boundary.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

async function fixture(name) {
  return JSON.parse(await readFile(resolve(here, 'fixtures', name), 'utf8'))
}

test('the current repository respects the static Plugin Platform boundaries', () => {
  assert.deepEqual(inspectRepository(root), [])
})

test('renderer package resolution uses only reviewed package entries', () => {
  const reviewed = [
    {
      path: 'apps/core/src/artifacts/render/mermaidRenderer.ts',
      expression: "createRequire(__filename).resolve('mermaid')",
      specifier: 'mermaid',
    },
    {
      path: 'apps/core/src/artifacts/render/vegaRenderer.ts',
      expression: "createRequire(__filename).resolve('vega')",
      specifier: 'vega',
    },
    {
      path: 'apps/core/src/artifacts/render/vegaRenderer.ts',
      expression: "createRequire(__filename).resolve('vega-lite')",
      specifier: 'vega-lite',
    },
    {
      path: 'apps/core/src/artifacts/render/vegaRenderer.ts',
      expression: "createRequire(__filename).resolve('vega-embed')",
      specifier: 'vega-embed',
    },
  ]

  for (const { path, expression, specifier } of reviewed) {
    const source = `import { createRequire } from 'node:module'\n${expression}\n`
    assert.deepEqual(inspectPluginPlatformSource(path, source), [])
    assert.ok(
      inspectPluginPlatformSource(path, `require.resolve('${specifier}')\n`).some(
        ({ code }) => code === 'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN'
      )
    )
    assert.ok(inspectPluginPlatformSource('apps/core/src/unreviewed-renderer.ts', source).length > 0)
  }
})

test('the repository walk skips build output and keeps the reviewed runner build', () => {
  // The two lines below are the shape of a bundler's CommonJS interop preamble. Measured
  // 2026-08-24 on the shared checkout, exactly this shape in `apps/core/dist/index.js` and
  // `apps/core/dist/workers/cli.js` was the entirety of what this scan reported: four findings
  // against files no lane wrote and the next build overwrites.
  //
  // `apps/plugin-runner/dist` is the deliberate exception. The runner executes from its build
  // output, so the reviewed import graph governs that directory by name and the walk must keep
  // reading it.
  const generatedPreamble = 'const carrier = module\nconst load = require\n'
  const tree = mkdtempSync(resolve(tmpdir(), 'sara-plugin-boundary-'))
  try {
    for (const path of [
      'apps/core/dist/index.js',
      'apps/web/.next/static/chunk.js',
      'apps/web/.next-board-candidate/dev/chunk.js',
      'coverage/lcov-report/block-navigation.js',
      'node_modules/vendored/index.js',
      'apps/plugin-runner/dist/index.js',
    ]) {
      const absolute = resolve(tree, path)
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, generatedPreamble, 'utf8')
    }

    assert.deepEqual(
      [...new Set(inspectRepository(tree).map((issue) => issue.path))],
      ['apps/plugin-runner/dist/index.js']
    )
  } finally {
    rmSync(tree, { recursive: true, force: true })
  }
})

test('browser sessions use a distinct origin without ambient cross-host credentials', async () => {
  const valid = await fixture('browser-valid.json')
  assert.deepEqual(validateBrowserBoundary(valid), [])
  assert.deepEqual(validateBrowserBoundary(await fixture('browser-gateway-cookie.json')), [])

  for (const [name, expected] of [
    ['browser-same-origin.json', 'GATEWAY_ORIGIN_REUSED'],
    ['browser-cookie-domain.json', 'COOKIE_DOMAIN_SPANS_HOSTS'],
    ['browser-ambient-credentials.json', 'AMBIENT_PRODUCT_CREDENTIALS'],
    ['browser-invalid-session.json', 'UI_SESSION_NOT_CORE_ISSUED'],
  ]) {
    assert.equal(validateBrowserBoundary(await fixture(name)).includes(expected), true, name)
  }
})

test('cookie Domain is rejected only when it spans gateway and product hosts', async () => {
  const broadDomain = await fixture('browser-cookie-domain.json')
  assert.equal(validateBrowserBoundary(broadDomain).includes('COOKIE_DOMAIN_SPANS_HOSTS'), true)

  for (const cookieDomain of [null, undefined, '', 'plugins.example.invalid']) {
    assert.equal(
      validateBrowserBoundary({ ...broadDomain, cookieDomain }).includes(
        'COOKIE_DOMAIN_SPANS_HOSTS'
      ),
      false,
      String(cookieDomain)
    )
  }
})

test('generic paths reject only Development Control compound identifiers', () => {
  const requiredVariants = [
    'development_project',
    'developmentProject',
    'DevelopmentProject',
    'development_repository',
    'developmentRepository',
    'DevelopmentRepository',
    'dev_control_repository',
    'devControlRepository',
    'DevControlRepository',
    'development_host',
    'developmentHost',
    'DevelopmentHost',
    'dev_control_host',
    'devControlHost',
    'DevControlHost',
    'development_worktree',
    'developmentWorktree',
    'DevelopmentWorktree',
    'dev_control_worktree',
    'devControlWorktree',
    'DevControlWorktree',
    'engine_session',
    'engineSession',
    'EngineSession',
    'session_claim',
    'sessionClaim',
    'SessionClaim',
    'work_item',
    'workItem',
    'WorkItem',
    'dev_control_work_item',
    'devControlWorkItem',
    'DevControlWorkItem',
    'development_milestone',
    'developmentMilestone',
    'DevelopmentMilestone',
    'dev_control_milestone',
    'devControlMilestone',
    'DevControlMilestone',
    'coordination_import',
    'coordinationImport',
    'CoordinationImport',
  ]
  for (const identifier of requiredVariants) {
    assert.equal(FORBIDDEN_GENERIC_IDENTIFIERS.includes(identifier), true, identifier)
    assert.equal(
      inspectPluginPlatformSource(
        'packages/plugin-contracts/src/example.ts',
        `export const ${identifier} = {}`
      ).some((violation) => violation.code === 'DEV_CONTROL_LEAK'),
      true,
      identifier
    )
  }

  assert.deepEqual(
    inspectPluginPlatformSource(
      'packages/plugin-ui-sdk/src/session.ts',
      'export class PluginUiSession {}; export const gatewayHost = new URL("https://plugins.invalid")'
    ),
    []
  )
})

test('execution requires a reviewed signed immutable bundle and a child process', async () => {
  assert.deepEqual(validateExecutionPolicy(await fixture('execution-valid.json')), [])
  const violations = validateExecutionPolicy(await fixture('execution-unreviewed.json'))
  assert.deepEqual(violations, [
    'BUNDLE_NOT_REVIEWED',
    'BUNDLE_SIGNATURE_NOT_VERIFIED',
    'BUNDLE_INTEGRITY_NOT_VERIFIED',
    'RELEASE_NOT_IMMUTABLE',
    'UI_ASSETS_NOT_CONTENT_ADDRESSED',
    'RELEASE_SWITCH_NOT_ATOMIC',
    'RELEASE_MUTATED_IN_PLACE',
    'EXECUTION_NOT_OUT_OF_PROCESS',
  ])
})

test('host commands require a fixed argument array with shell and ambient env disabled', async () => {
  assert.deepEqual(validateFixedCommand(await fixture('command-valid.json')), [])
  assert.deepEqual(validateFixedCommand(await fixture('command-unsafe.json')), [
    'TRANSPORT_NOT_OUTBOUND_ONLY',
    'ROOT_NOT_LOCALLY_ALLOWLISTED',
    'COMMAND_NOT_TYPED_OR_ALLOWLISTED',
    'ARGUMENTS_NOT_FIXED_ARRAY',
    'SHELL_NOT_DISABLED',
    'AMBIENT_ENVIRONMENT_INHERITED',
  ])
})

test('negative bridge source fixtures exercise no-shell and no-dynamic-code detection', async () => {
  const unsafe = await readFile(resolve(here, 'fixtures/unsafe-bridge.ts.txt'), 'utf8')
  const codes = inspectPluginPlatformSource('plugins/dev-control/bridge/src/unsafe.ts', unsafe).map(
    (violation) => violation.code
  )
  assert.deepEqual(codes.sort(), ['AMBIENT_ENV', 'DYNAMIC_CODE', 'SHELL_ENABLED', 'SHELL_EXEC_API'])
})

test('runner internals reject every direct deep target independently of loader syntax', async () => {
  const unsafe = await readFile(resolve(here, 'fixtures/unsafe-runner-imports.ts.txt'), 'utf8')
  const inspected = inspectPluginPlatformSource('apps/core/src/unsafe-runner-consumer.ts', unsafe)
  const violations = inspected
    .filter((violation) => violation.code === 'RUNNER_INTERNAL_IMPORT')
    .map((violation) => violation.message)

  assert.deepEqual(violations, [
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/src/protocol',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/src/environment',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/dist/ports.js',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/dist/supervisor.js',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/src/brokers/router.ts',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/dist/node-process.js',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/src/ports',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/src/brokers/router',
    'static reference reaches closed @sara/plugin-runner internals: ../../plugin-runner/src/protocol',
    'static reference reaches closed @sara/plugin-runner internals: ../../../apps/plugin-runner/dist/supervisor.js',
    'static reference reaches closed @sara/plugin-runner internals: ../../plugin-runner/src/supervisor',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/src/attestation',
    'static reference reaches closed @sara/plugin-runner internals: @sara/plugin-runner/supervisor',
    'static reference reaches closed @sara/plugin-runner internals: /workspace/apps/plugin-runner/src/environment.ts',
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/dist/fault.js',
  ])
  assert.deepEqual(
    inspected
      .filter((violation) => violation.code === 'RUNTIME_LOADER_TARGET_LITERAL_REQUIRED')
      .map((violation) => violation.message),
    [
      'import target must be a direct string literal or no-substitution template literal: node10Target',
      "customLoad target must be a direct string literal or no-substitution template literal: `@sara/plugin-runner/src/${'sensitive-values'}`",
    ]
  )
  assert.deepEqual(
    inspected
      .filter((violation) => violation.code.endsWith('_USE_FORBIDDEN'))
      .map((violation) => violation.code),
    [
      'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
    ]
  )
})

test('bundle production and test imports stay within the reviewed runner graph', () => {
  const reviewedEdges = [
    [
      'apps/plugin-runner/src/bundle/importer.ts',
      "import type { ArchiveSourcePort } from './types'",
    ],
    ['apps/plugin-runner/src/bundle/index.ts', "export * from './importer'"],
    ['apps/plugin-runner/src/bundle/index.ts', "export * from './resolver'"],
    ['apps/plugin-runner/src/bundle/index.ts', "export * from './store'"],
    ['apps/plugin-runner/src/bundle/index.ts', "export * from './tar-reader'"],
    ['apps/plugin-runner/src/bundle/index.ts', "export * from './types'"],
    ['apps/plugin-runner/src/bundle/index.ts', "export * from './validation'"],
    ['apps/plugin-runner/src/bundle/resolver.ts', "import type { Bundle } from '../ports'"],
    ['apps/plugin-runner/src/bundle/store.ts', "import type { Bundle } from './types'"],
    [
      'apps/plugin-runner/src/bundle/store.ts',
      "import { BundleValidationError } from './validation'",
    ],
    ['apps/plugin-runner/src/bundle/tar-reader.ts', "import type { ArchiveEntry } from './types'"],
    [
      'apps/plugin-runner/src/bundle/types.ts',
      "import type { AttestedPluginBundle } from '../ports'",
    ],
    [
      'apps/plugin-runner/src/bundle/validation.ts',
      "import type { BundleImportLimits } from './types'",
    ],
    [
      'apps/plugin-runner/test/bundle/concrete.test.ts',
      "import { bundle } from '../../src/bundle'",
    ],
    [
      'apps/plugin-runner/test/bundle/importer.test.ts',
      "import * as publicBundleApi from '../../src/bundle'",
    ],
  ]

  // Each reviewed edge is asserted independently. Removing any one map entry therefore turns
  // its corresponding assertion into RUNNER_INTERNAL_GRAPH instead of silently widening access.
  for (const [path, source] of reviewedEdges) {
    assert.deepEqual(
      inspectPluginPlatformSource(path, source).filter(
        (violation) => violation.code === 'RUNNER_INTERNAL_GRAPH'
      ),
      [],
      `${path}: ${source}`
    )
  }

  assert.equal(
    inspectPluginPlatformSource(
      'apps/plugin-runner/src/bundle/store.ts',
      "import { createProductionBundleImporter } from './importer'"
    ).some((violation) => violation.code === 'RUNNER_INTERNAL_GRAPH'),
    true
  )
})

test('direct runner file URLs are decoded while composed loader targets fail closed', async () => {
  const unsafe = await readFile(
    resolve(here, 'fixtures/unsafe-runner-static-strings.ts.txt'),
    'utf8'
  )
  const inspected = inspectPluginPlatformSource('apps/core/src/unsafe-runner-strings.ts', unsafe)
  const violations = inspected
    .filter((violation) => violation.code === 'RUNNER_INTERNAL_IMPORT')
    .map((violation) => violation.message)

  assert.deepEqual(violations, [
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/%73rc/environment.ts',
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/%64ist/fault.js',
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/%74est/protocol.test.ts',
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/%73rc/protocol.ts',
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/%64ist/supervisor.js',
    'static reference reaches closed @sara/plugin-runner internals: file:///workspace/apps/plugin-runner/%74est/brokers/helpers.ts',
  ])
  assert.deepEqual(
    inspected
      .filter((violation) => violation.code === 'RUNTIME_LOADER_TARGET_LITERAL_REQUIRED')
      .map((violation) => violation.message),
    [
      'customLoad target must be a direct string literal or no-substitution template literal: concatAuthority',
      "customLoad target must be a direct string literal or no-substitution template literal: filesystemPrefix['concat']('runner/', `d${'ist'}`, '/protocol.js')",
      'customLoad target must be a direct string literal or no-substitution template literal: unresolvedPackage',
      'require target must be a direct string literal or no-substitution template literal: unresolvedFilesystem',
    ]
  )
})

test('runtime targets fail closed through joins, resolve, shadowing, destructuring, and composition', async () => {
  const unsafe = await readFile(
    resolve(here, 'fixtures/unsafe-runner-dynamic-targets.ts.txt'),
    'utf8'
  )
  const messages = inspectPluginPlatformSource(
    'apps/core/src/unsafe-runner-dynamic-targets.ts',
    unsafe
  )
    .filter((violation) => violation.code === 'RUNTIME_LOADER_TARGET_LITERAL_REQUIRED')
    .map((violation) => violation.message)

  assert.deepEqual(messages, [
    'import target must be a direct string literal or no-substitution template literal: joinedTarget',
    'customLoad target must be a direct string literal or no-substitution template literal: shadowedTarget',
    'require target must be a direct string literal or no-substitution template literal: packagePrefix + packageTail',
    '__bundler_load__ target must be a direct string literal or no-substitution template literal: computedParts[computedKey] + computedParts.tail',
    'import target must be a direct string literal or no-substitution template literal: resolvedTarget',
    "customLoad target must be a direct string literal or no-substitution template literal: '../../plugin-' + 'runner/src/fault'",
    "__webpack_require__ target must be a direct string literal or no-substitution template literal: `@sara/plugin-runner/src/${'ports'}`",
    "loadRunnerModule target must be a direct string literal or no-substitution template literal: '@sara/plugin-'.concat('runner/src/attestation')",
    'import target must be a direct string literal or no-substitution template literal: String.raw`../../plugin-runner/src/protocol`',
    'createRequire target must be a direct string literal or no-substitution template literal: createRequireTarget',
    'require target must be a direct string literal or no-substitution template literal: moduleRequireTarget',
  ])
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/unsafe-runner-dynamic-targets.ts', unsafe)
      .filter((violation) => violation.code.endsWith('_USE_FORBIDDEN'))
      .map((violation) => violation.code),
    [
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
    ]
  )
})

test('runtime loader invocation helpers are forbidden origin escapes', () => {
  const unsafe = `
    const target = process.argv[2]
    require.call(null, target)
    module.require.apply(module, [target])
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/unsafe-runtime-invocation.ts', unsafe).map(
      (violation) => violation.code
    ),
    [
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'COMMONJS_MODULE_CARRIER_USE_FORBIDDEN',
      'COMMONJS_MODULE_CARRIER_USE_FORBIDDEN',
    ]
  )
})

test('runtime loader aliases are rejected at their origin through expression wrappers', () => {
  const unsafe = `
    const target = process.argv[2]
    const localRequire = (0, require)
    const parenthesizedModule = (module)
    const selectedRequire = process.env.USE_LOCAL ? localRequire : parenthesizedModule.require
    selectedRequire(target)
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/unsafe-runtime-alias.ts', unsafe).map(
      (violation) => violation.code
    ),
    ['RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN', 'COMMONJS_MODULE_CARRIER_USE_FORBIDDEN']
  )
})

test('runtime loader assignments and invocation indirection fail closed', () => {
  const unsafe = `
    var legacyRequire = require
    var legacyRequire
    legacyRequire(process.argv[2])

    let assignedRequire
    assignedRequire = require
    assignedRequire(process.argv[2])

    let assignedModule
    assignedModule = module
    assignedModule.require(process.argv[2])

    const target = process.argv[2]
    Reflect.apply(require, null, [target])
    require.call.bind(require)(null, target)

    import { createRequire } from 'node:module'
    createRequire.call(null, import.meta.url)(target)
    createRequire.apply(null, [import.meta.url])(target)
  `
  const violations = inspectPluginPlatformSource(
    'apps/core/src/unsafe-runtime-assignment.ts',
    unsafe
  )
  assert.deepEqual(
    violations.map((violation) => violation.code),
    [
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'COMMONJS_MODULE_CARRIER_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
      'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
    ]
  )
})

test('loader destructuring requires a proven carrier and local shadows stay harmless', () => {
  const safe = `
    const arbitrary = {
      require: (value) => value,
      createRequire: () => (value) => value,
      customLoad: (value) => value,
    }
    const { require: readConfig, createRequire: makeConfig, customLoad: readCustom } = arbitrary
    readConfig(process.argv[2])
    makeConfig()(process.argv[2])
    readCustom(process.argv[2])
    function localScope() {
      var require
      var require
      require(process.argv[2])
    }
    void localScope
  `
  assert.deepEqual(inspectPluginPlatformSource('apps/core/src/local-loader-names.ts', safe), [])

  const proven = `
    import * as nodeModule from 'node:module'
    const { createRequire: makeRequire } = nodeModule
    const nodeLoad = makeRequire(import.meta.url)
    const commonModule = module
    const { require: commonLoad } = commonModule
    const target = process.argv[2]
    nodeLoad(target)
    commonLoad(target)
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/proven-loader-carriers.ts', proven).map(
      (violation) => violation.code
    ),
    ['NODE_MODULE_CARRIER_USE_FORBIDDEN', 'COMMONJS_MODULE_CARRIER_USE_FORBIDDEN']
  )
})

test('loader values cannot escape through mutable slots, objects, returns, or arguments', () => {
  const unsafe = `
    const direct = require
    let mutable = direct
    const holder = { direct }
    const leak = () => direct
    consume(direct)
    void mutable
    void holder
    void leak
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/escaped-loader-values.ts', unsafe).map(
      (violation) => violation.code
    ),
    ['RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN']
  )
})

test('logical, assignment, computed, and carrier origin bypasses fail closed', () => {
  const unsafe = `
    const first = require || fallback
    const second = enabled && require
    const third = require ?? fallback
    let assigned
    assigned ||= require
    const computed = require[key]

    import { createRequire } from 'node:module'
    const selectedFactory = enabled ? createRequire : fallback
    import * as nodeModule from 'node:module'
    const selectedModule = enabled ? nodeModule : fallback
    const copiedModule = { ...nodeModule }

    import { customLoad } from 'loader-kit'
    const selectedCustom = customLoad || fallback
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/unsafe-origin-uses.ts', unsafe).map(
      (violation) => violation.code
    ),
    [
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
      'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
      'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
    ]
  )
})

test('nonloader logical and computed expressions remain harmless', () => {
  const safe = `
    function require(value) { return value }
    const requireLocal = { safe: true }
    const selected = requireLocal || fallback
    const object = { require: requireLocal, module: data, customLoad: requireLocal }
    object[requireKey](target)
    const computed = object[moduleKey]
    void selected
    void computed
  `
  assert.deepEqual(inspectPluginPlatformSource('apps/core/src/harmless-origin-names.ts', safe), [])
})

test('named function and class expression shadows remain local', () => {
  const safe = `
    const recurse = function require(value) {
      return value === undefined ? value : require(undefined)
    }
    const LocalModule = class module {
      static current() {
        return module
      }
    }
    void recurse
    void LocalModule
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/named-expression-shadows.ts', safe),
    []
  )
})

test('legacy and dynamic node:module carriers obey the same origin policy', () => {
  const unsafe = `
    import { createRequire as legacyCreateRequire } from 'module'
    const escapedLegacyFactory = legacyCreateRequire
    import nodeModule = require('node:module')
    const escapedImportEqualsCarrier = nodeModule
    const dynamicCarrier = import('node:module')
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/unsafe-node-module-carriers.ts', unsafe)
      .map((violation) => violation.code)
      .sort(),
    [
      'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
      'NODE_MODULE_CARRIER_USE_FORBIDDEN',
    ].sort()
  )

  const safe = `
    import { createRequire as legacyCreateRequire } from 'module'
    import nodeModule = require('node:module')
    const legacyLoader = legacyCreateRequire(import.meta.url)
    const importEqualsLoader = nodeModule.createRequire(import.meta.url)
    legacyLoader('./ordinary-legacy.cjs')
    importEqualsLoader('./ordinary-import-equals.cjs')
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/safe-node-module-carriers.ts', safe),
    []
  )
})

test('createRequire bases cannot redirect literal targets at runtime', () => {
  const unsafe = `
    import { createRequire } from 'node:module'
    const redirectedLoader = createRequire(process.argv[2])
    redirectedLoader('./literal-but-relocated.cjs')
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/unsafe-create-require-base.ts', unsafe).map(
      (violation) => violation.code
    ),
    ['CREATE_REQUIRE_BASE_STATIC_REQUIRED']
  )

  const safe = `
    import { createRequire } from 'node:module'
    const packageLoader = createRequire(new URL('../../package.json', import.meta.url))
    packageLoader('./ordinary.cjs')
  `
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/safe-create-require-base.ts', safe),
    []
  )
})

test('runtime loaders accept direct safe literals and no-substitution templates', () => {
  const safe = `
    import { createRequire as makeRequire } from 'node:module'
    void import('./ordinary.js')
    void import(\`./ordinary.mjs\`)
    require('./ordinary.cjs')
    customLoad('./ordinary-wrapper.js')
    const localRequire = makeRequire(import.meta.url)
    localRequire('./ordinary-require.cjs')
  `
  assert.deepEqual(inspectPluginPlatformSource('apps/core/src/safe-runtime-loaders.ts', safe), [])
})

test('reviewed nonliteral loaders remain bound to exact hardened call sites', async () => {
  for (const path of [
    'apps/plugin-runner/test/supervisor.test.ts',
    'packages/plugin-contracts/scripts/validate-fixtures.ts',
    'scripts/validation/ai-budget-policy.test.ts',
    'scripts/validation/check-credential-containment.test.ts',
  ]) {
    const source = await readFile(resolve(root, path), 'utf8')
    assert.deepEqual(
      inspectPluginPlatformSource(path, source).filter(
        (violation) => violation.code === 'RUNTIME_LOADER_TARGET_LITERAL_REQUIRED'
      ),
      [],
      path
    )
  }

  assert.deepEqual(
    inspectPluginPlatformSource(
      'database/archive/core-ts-chain-2026-05/migrations/run-migration.ts',
      `
        const migrationDescriptor = { modulePath: process.argv[2] }
        void import(migrationDescriptor.modulePath)
      `
    ).map((violation) => violation.code),
    ['RUNTIME_LOADER_TARGET_LITERAL_REQUIRED']
  )
})

test('the empty runner root and runner-owned tests do not become runtime issuers', async () => {
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/core/src/safe-runner-consumer.ts',
      "import '@sara/plugin-runner'"
    ),
    []
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/test/protocol.test.ts',
      "import { executeChildInvocation } from '../src/protocol'"
    ),
    []
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/test/internal-mechanics.test.ts',
      "import { executeChildInvocation } from '../src/protocol'"
    ).map((violation) => violation.code),
    ['RUNNER_INTERNAL_GRAPH']
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'packages/plugin-sdk/src/unsafe-runner-consumer.test.ts',
      "const raw = require('../../../apps/plugin-runner/test/brokers/helpers.ts')"
    ).map((violation) => violation.code),
    ['RUNNER_INTERNAL_IMPORT']
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/test/brokers/helpers.ts',
      "import { createBrokerInvocationContext } from '../../src/brokers/types'"
    ).map((violation) => violation.code),
    ['RUNNER_TEST_AUTHORITY_IMPORT']
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/test/brokers/helpers.ts',
      "import { type BrokerInvocationContextInput } from '../../src/brokers/types'"
    ),
    []
  )
})

test('runner production modules remain on the exact reviewed composition graph', () => {
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/src/supervisor.ts',
      "import { executeChildInvocation } from './protocol'"
    ),
    []
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/src/supervisor.ts',
      'const target = `./protocol`; void import(target)'
    ).map((violation) => violation.code),
    ['RUNTIME_LOADER_TARGET_LITERAL_REQUIRED']
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/src/supervisor.ts',
      'void import(`./protocol`)'
    ),
    []
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/src/environment.ts',
      "import { executeChildInvocation } from './protocol'"
    ).map((violation) => violation.code),
    ['RUNNER_INTERNAL_GRAPH']
  )
  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/plugin-runner/src/supervisor.ts',
      "import { executeChildInvocation } from '../dist/protocol.js'"
    ).map((violation) => violation.code),
    ['RUNNER_INTERNAL_GRAPH']
  )
})

test('only the Core storage composition may name the storage-authority mint', () => {
  const mintImport = "import { composeTrustedStorageAuthority } from '@sara/plugin-runner'"
  // Positive pole: the one reviewed Core file, the definition, the root re-export and the policy test.
  assert.deepEqual(
    inspectPluginPlatformSource('apps/core/src/plugins/storage/composition.ts', mintImport),
    []
  )
  for (const path of [
    'apps/plugin-runner/src/brokers/storage-policy.ts',
    'apps/plugin-runner/src/index.ts',
    'apps/plugin-runner/dist/index.js',
    'apps/plugin-runner/dist/brokers/storage-policy.js',
  ]) {
    assert.deepEqual(
      inspectPluginPlatformSource(path, 'export const composeTrustedStorageAuthority = 1'),
      [],
      path
    )
  }
  // Negative poles: any other file, however it spells the name.
  for (const [path, source] of [
    ['apps/core/src/plugins/runner-host/broker-ports.ts', mintImport],
    ['apps/core/src/plugins/storage/executor.ts', mintImport],
    ['apps/core/src/plugins/storage/composition.test.ts', mintImport],
    [
      'apps/core/src/plugins/storage/other.ts',
      "import { composeTrustedStorageAuthority as mint } from '@sara/plugin-runner'",
    ],
    [
      'apps/core/src/plugins/storage/reexport.ts',
      "export { composeTrustedStorageAuthority } from '@sara/plugin-runner'",
    ],
    [
      'apps/plugin-runner/src/brokers/router.ts',
      "import { composeTrustedStorageAuthority } from './storage-policy'",
    ],
    ['packages/plugin-sdk/src/x.ts', 'runner.composeTrustedStorageAuthority({})'],
  ]) {
    assert.ok(
      inspectPluginPlatformSource(path, source)
        .map((violation) => violation.code)
        .includes('STORAGE_AUTHORITY_MINT'),
      `${path}: ${source}`
    )
  }
  // Whole-module access reaches the mint by a computed key, so it is refused outside the runner.
  for (const source of [
    "import * as runner from '@sara/plugin-runner'",
    "import runner from '@sara/plugin-runner'",
    "export * from '@sara/plugin-runner'",
    "const runner = require('@sara/plugin-runner')",
    "void import('@sara/plugin-runner')",
    "import runner = require('@sara/plugin-runner')",
  ]) {
    assert.deepEqual(
      inspectPluginPlatformSource('apps/core/src/plugins/storage/other.ts', source).map(
        (violation) => violation.code
      ),
      ['STORAGE_AUTHORITY_MINT'],
      source
    )
  }
  // Named, type-only and side-effect imports of the root stay allowed.
  for (const source of [
    "import { RunnerSupervisor } from '@sara/plugin-runner'",
    "import type { BrokerPorts } from '@sara/plugin-runner'",
    "import '@sara/plugin-runner'",
  ]) {
    assert.deepEqual(
      inspectPluginPlatformSource('apps/core/src/plugins/runner-host/x.ts', source),
      [],
      source
    )
  }
})

test('the generic iframe wrapper cannot grant same-origin capability', async () => {
  const unsafe = await readFile(resolve(here, 'fixtures/unsafe-plugin-frame.tsx.txt'), 'utf8')
  const codes = inspectPluginPlatformSource(
    'apps/web/src/components/plugins/PluginFrame.tsx',
    unsafe
  ).map((violation) => violation.code)
  assert.deepEqual(codes, ['IFRAME_SAME_ORIGIN_CAPABILITY'])
})

test('plugin API clients are inside the browser credential boundary', async () => {
  const unsafe = await readFile(resolve(here, 'fixtures/unsafe-plugin-api-client.ts.txt'), 'utf8')
  const codes = inspectPluginPlatformSource('apps/web/src/lib/api/plugins.ts', unsafe).map(
    (violation) => violation.code
  )
  assert.deepEqual(codes, ['AMBIENT_BROWSER_CREDENTIAL'])
})

test('admin and settings plugin hosts enforce iframe isolation without banning Core auth', () => {
  const unsafeFrame = `
    export const frame = (
      <iframe
        sandbox="allow-scripts allow-same-origin"
        src="/plugins/example?ui_token=unsafe"
      />
    )
  `
  for (const path of [
    'apps/web/src/app/admin/plugins/page.tsx',
    'apps/web/src/app/settings/plugins/page.tsx',
  ]) {
    assert.deepEqual(
      inspectPluginPlatformSource(path, unsafeFrame).map((violation) => violation.code),
      ['SAME_ORIGIN_IFRAME', 'IFRAME_SAME_ORIGIN_CAPABILITY', 'TOKEN_IN_URL'],
      path
    )
  }

  assert.deepEqual(
    inspectPluginPlatformSource(
      'apps/web/src/app/admin/plugins/page.tsx',
      `export async function loadPlugins() {
        return fetch('/api/admin/plugins', { credentials: 'include' })
      }`
    ),
    []
  )
})

test('the plugin UI host files exist and pass the isolation rules as written on disk', () => {
  // The rule test above proves the checker reacts to a violating source. It says nothing about the
  // product, and until DEV-407 the two paths it names did not exist — a guard with no subject is
  // green for the wrong reason. These assertions fail if the host is deleted, moved, or loses its
  // isolation, which is the property the rule exists to protect.
  const hostPaths = [
    'apps/web/src/app/admin/plugins/page.tsx',
    'apps/web/src/app/settings/plugins/page.tsx',
    'apps/web/src/components/plugins/PluginSurfaceHost.tsx',
  ]
  for (const path of hostPaths) {
    const absolute = resolve(root, path)
    assert.ok(
      existsSync(absolute),
      `${path} must exist: the isolation rules have no subject without it`
    )
    assert.deepEqual(
      inspectPluginPlatformSource(path, readFileSync(absolute, 'utf8')).map(
        (violation) => violation.code
      ),
      [],
      path
    )
  }
})
