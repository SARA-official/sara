import { readdirSync, readFileSync } from 'node:fs'
import { posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

export const FORBIDDEN_GENERIC_IDENTIFIERS = [
  'dev_control_project',
  'devControlProject',
  'DevControlProject',
  'development_project',
  'developmentProject',
  'DevelopmentProject',
  'development_repository',
  'developmentRepository',
  'DevelopmentRepository',
  'dev_control_repository',
  'devControlRepository',
  'DevControlRepository',
  'dev_host',
  'devHost',
  'DevHost',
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
  'worktree_claim',
  'worktreeClaim',
  'WorktreeClaim',
  'engine_session',
  'engineSession',
  'EngineSession',
  'claude_code_session',
  'claudeCodeSession',
  'ClaudeCodeSession',
  'codex_session',
  'codexSession',
  'CodexSession',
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

const GENERIC_PLATFORM_PATHS = [
  /^apps\/core\/src\/plugins\//u,
  /^apps\/core\/src\/routes\/(?:admin-plugins|plugins-)/u,
  /^apps\/plugin-(?:runner|gateway)\//u,
  /^packages\/plugin-(?:contracts|sdk|ui-sdk|cli)\//u,
  /^apps\/web\/src\/(?:app\/(?:admin\/plugins|settings\/plugins|plugins\/)|components\/plugins\/|lib\/api\/plugins)/u,
]

const DEV_CONTROL_PATH = /^plugins\/dev-control\//u
const BRIDGE_PATH = /^plugins\/dev-control\/(?:bridge|adapters)\//u
const RUNNER_PATH = /^apps\/plugin-runner\//u
const RUNNER_GRAPH_IMPORTER = /^apps\/plugin-runner\/(?:dist|src)\//u
const RUNNER_TEST_IMPORTER = /^apps\/plugin-runner\/test\//u
const RUNNER_INTERNAL_TARGET = /(?:^|\/)apps\/plugin-runner\/(?:dist|src|test)(?:\/|$)/u
const REVIEWED_RUNNER_IMPORT_GRAPH = new Map([
  ['attestation', new Set(['fault', 'ports'])],
  ['brokers/authorization', new Set(['brokers/types'])],
  ['brokers/network-policy', new Set(['brokers/types'])],
  [
    'brokers/router',
    new Set([
      'brokers/authorization',
      'brokers/network-policy',
      'brokers/storage-policy',
      'brokers/types',
      'sensitive-values',
    ]),
  ],
  ['brokers/storage-policy', new Set(['brokers/types'])],
  ['clock', new Set(['ports'])],
  // TD-046 S1 (2026-09-28): the kernel-contained ProcessPort. `containment/systemd-scope` wraps the
  // runner's own `node-process` handle (streams, exit) and adds the per-child systemd scope;
  // `containment/cgroup` is the cgroupfs surface and imports nothing internal.
  ['containment/systemd-scope', new Set(['containment/cgroup', 'node-process', 'ports'])],
  // TD-046 S4 (2026-09-28): dedicated identities. `containment/child-identity` resolves the child
  // user and builds the setpriv drop (imports nothing internal); `containment/delegated-cgroup` is
  // the non-root ProcessPort over the runner's delegated subtree, reusing S1's cgroupfs surface and
  // limit bounds. Both narrow what a child can do and refuse rather than fall back.
  [
    'containment/delegated-cgroup',
    new Set([
      'containment/cgroup',
      'containment/child-identity',
      'containment/systemd-scope',
      'node-process',
      'ports',
    ]),
  ],
  ['bundle/importer', new Set(['bundle/types'])],
  [
    'bundle/index',
    new Set([
      'bundle/importer',
      'bundle/resolver',
      'bundle/store',
      'bundle/tar-reader',
      'bundle/types',
      'bundle/validation',
    ]),
  ],
  ['bundle/resolver', new Set(['ports'])],
  ['bundle/store', new Set(['bundle/types', 'bundle/validation'])],
  ['bundle/tar-reader', new Set(['bundle/types'])],
  ['bundle/types', new Set(['ports'])],
  ['bundle/validation', new Set(['bundle/types'])],
  // Reviewed under PLG-002 on 2026-08-17 by the dev-orchestrator, on the owner's direction to take
  // the least-resistance path to a testable plugin with the debt recorded (TD-046). The package
  // root re-exports the supervisor and the port types a *development* composition needs. This is
  // the seam the architecture already sanctions — the bare specifier `@sara/plugin-runner` is the
  // only exempted one (see `targetsRunnerInternal`) — and it is the only shape available: a Core
  // deep import of `src/supervisor` is rejected unconditionally further down, without consulting
  // this Map at all, so no entry here can open a deep-import path.
  // `clock` and `node-process` are the runner's own production implementations of `ClockPort` and
  // `ProcessPort`; re-exporting them lets the host compose the real ports instead of stubs, which
  // removes two shortcuts rather than adding surface.
  // PLAT-104 S4 (2026-09-28): the root also re-exports the storage-authority mint
  // (`composeTrustedStorageAuthority`). The edge is to the module that owns the trusted-port sets;
  // who may NAME the mint outside the runner is the separate STORAGE_AUTHORITY_MINT rule below.
  [
    'index',
    new Set([
      'supervisor',
      'ports',
      'brokers/types',
      'brokers/storage-policy',
      'clock',
      'node-process',
      // TD-046 S1: the opt-in contained ProcessPort factory. It adds no authority a host lacked:
      // it narrows what a child can do, and it refuses (throws) rather than falling back.
      'containment/systemd-scope',
      // TD-046 S2: the Core RPC client -- the supervisor and Core-owned broker ports served by Core
      // over the loopback runner RPC. It carries Core's answers, not new authority: every call is
      // re-authorized by Core against the claim it issued.
      'service/core-client/client',
      'service/core-client/transport',
    ]),
  ],
  // TD-046 S3 (2026-09-28): the runner SERVICE -- the runner as its own process. `main` is the
  // process entry (PM2); it composes the supervisor from the Core RPC client, the runner-local ports
  // and the claim loop. `config` (its environment contract) and `service/announce` import nothing
  // internal. It adds no authority: every Core-owned port stays behind Core's per-claim checks, and
  // the local ports are the development stand-ins Core composed before, moved out of Core's process.
  [
    'main',
    new Set([
      'clock',
      'config',
      'containment/child-identity',
      'containment/delegated-cgroup',
      'containment/systemd-scope',
      'node-process',
      'ports',
      'service/core-client/client',
      'service/local-ports',
      'service/release-resolver',
      'service/runner-loop',
      'supervisor',
    ]),
  ],
  ['node-process', new Set(['ports'])],
  ['service/local-ports', new Set(['brokers/types', 'ports', 'service/announce'])],
  ['service/release-resolver', new Set(['ports', 'service/announce'])],
  ['service/runner-loop', new Set(['supervisor'])],
  // TD-046 S2 (2026-09-28): the runner side of the Core RPC. `transport` is plain loopback HTTP and
  // imports nothing internal; `storage` mints the two forwarding storage ports through the one mint
  // (see STORAGE_AUTHORITY_MINT); `client` composes the ports from both.
  [
    'service/core-client/client',
    new Set([
      'brokers/types',
      'ports',
      'service/core-client/storage',
      'service/core-client/transport',
    ]),
  ],
  ['service/core-client/storage', new Set(['brokers/storage-policy', 'brokers/types'])],
  ['protocol', new Set(['attestation', 'environment', 'fault', 'ports', 'sensitive-values'])],
  [
    'supervisor',
    new Set(['attestation', 'brokers/router', 'brokers/types', 'fault', 'ports', 'protocol']),
  ],
])
// Runner tests are excluded from production builds, but their access is still an exact reviewed
// graph. In particular, no helper module may become a reusable nominal-authority issuer.
const REVIEWED_RUNNER_TEST_IMPORT_GRAPH = new Map([
  ['test/bundle/concrete.test', new Set(['src/bundle'])],
  [
    'test/containment/systemd-scope.test',
    new Set([
      'src/containment/cgroup',
      'src/containment/systemd-scope',
      'src/node-process',
      'src/ports',
      'src/protocol',
      'test/helpers',
    ]),
  ],
  // TD-046 S4: the delegated-cgroup and identity suites; the host probe is bundled by the
  // host-gated suite and runs only there.
  [
    'test/containment/delegated-cgroup.test',
    new Set([
      'src/containment/cgroup',
      'src/containment/child-identity',
      'src/containment/delegated-cgroup',
      'src/containment/systemd-scope',
      'src/ports',
      'src/protocol',
      'test/helpers',
    ]),
  ],
  ['test/containment/child-identity.test', new Set(['src/containment/child-identity'])],
  [
    'test/containment/identity-probe',
    new Set(['src/containment/child-identity', 'src/containment/delegated-cgroup']),
  ],
  ['test/service/local-scratch.test', new Set(['src/service/local-ports'])],
  [
    'test/containment/systemd-scope.host.test',
    new Set([
      'src/containment/systemd-scope',
      'src/node-process',
      'src/ports',
      'src/protocol',
      'test/helpers',
    ]),
  ],
  ['test/bundle/importer.test', new Set(['src/bundle'])],
  [
    'test/attestation.test',
    new Set(['src/attestation', 'src/clock', 'src/fault', 'src/ports', 'test/helpers']),
  ],
  ['test/brokers/helpers', new Set(['src/brokers/types'])],
  // PLG-L04: Core's DNS/pinned-HTTPS/sites ports composed under the router (no src/ authority
  // beyond what network-policy.test already reviews).
  [
    'test/brokers/core-network-ports.test',
    new Set(['src/brokers/router', 'src/brokers/types', 'test/brokers/helpers']),
  ],
  [
    'test/brokers/network-policy.test',
    new Set([
      'src/brokers/network-policy',
      'src/brokers/router',
      'src/brokers/types',
      'test/brokers/helpers',
    ]),
  ],
  [
    'test/brokers/router.test',
    new Set(['src/brokers/router', 'src/brokers/types', 'test/brokers/helpers']),
  ],
  [
    'test/brokers/secret-reference.test',
    new Set([
      'src/index',
      'src/brokers',
      'src/brokers/router',
      'src/brokers/types',
      'test/brokers/helpers',
    ]),
  ],
  [
    'test/brokers/storage-policy.test',
    new Set([
      'src/brokers/router',
      'src/brokers/storage-policy',
      'src/brokers/types',
      'test/brokers/helpers',
    ]),
  ],
  [
    'test/helpers',
    new Set([
      'src/brokers/types',
      'src/clock',
      'src/fault',
      'src/node-process',
      'src/ports',
      'src/supervisor',
      'test/brokers/helpers',
      // Test-layer fixture compiler: turns the TypeScript plugin fixtures into plain JavaScript so
      // children spawn on the product path. It carries no runner authority — no src/ reference.
      'test/fixture-build',
    ]),
  ],
  [
    'test/protocol.test',
    new Set(['src/node-process', 'src/ports', 'src/protocol', 'test/helpers']),
  ],
  [
    'test/protocol-memory-limit.test',
    new Set(['src/node-process', 'src/ports', 'src/protocol', 'test/helpers']),
  ],
  [
    'test/replay-identity.test',
    new Set(['src/brokers/types', 'src/node-process', 'src/supervisor', 'test/helpers']),
  ],
  ['test/secret-redaction.test', new Set(['src/brokers/types', 'src/supervisor', 'test/helpers'])],
  // TD-046 S3: the runner service's own tests (environment contract, PM2 entry, claim loop, release
  // resolution). None of them reaches an authority-bearing module.
  ['test/service/config.test', new Set(['src/config'])],
  ['test/service/pm2-config.test', new Set(['src/config'])],
  ['test/service/runner-loop.test', new Set(['src/service/runner-loop', 'src/supervisor'])],
  [
    'test/service/release-resolver.test',
    new Set(['src/service/announce', 'src/service/release-resolver', 'test/helpers']),
  ],
  ['test/supervisor-memory-limit.test', new Set(['src/supervisor', 'test/helpers'])],
  [
    'test/supervisor.test',
    new Set([
      'src/index',
      'src/brokers/types',
      'src/clock',
      'src/node-process',
      'src/ports',
      'src/supervisor',
      'test/brokers/helpers',
      'test/helpers',
    ]),
  ],
  [
    'test/terminal-cleanup.test',
    new Set([
      'src/brokers/router',
      'src/brokers/types',
      'src/ports',
      'src/supervisor',
      'test/helpers',
    ]),
  ],
])
// PLAT-104 S4 (2026-09-28): `composeTrustedStorageAuthority` is the one runtime mint of storage
// authority (apps/plugin-runner/src/brokers/storage-policy.ts). Whoever can name it can make any
// pair of ports trusted, so naming it is a reviewed import: outside the files below the identifier
// may not appear in source at all (aliases, re-exports and property access all spell it), and
// outside the runner package the root may not be imported whole (namespace/default import,
// require, dynamic import), because whole-module access reaches the mint by a computed key.
// Allowed: its definition and the root re-export (source and build output), the runner's own
// policy test and the two exact-export-set tests, the one Core composition file, and this scanner with its test.
// TD-046 S2 (2026-09-28): plus the runner's own Core-RPC storage module, which mints exactly the two
// ports that forward to Core's composition (the authority itself stays in Core).
// TD-046 S3 (2026-09-28): plus the runner service's build output `dist/main.cjs`, the esbuild bundle
// of `src/main.ts`, which necessarily contains the source mint and the storage module verbatim.
const STORAGE_AUTHORITY_MINT_IDENTIFIER = 'composeTrustedStorageAuthority'
const STORAGE_AUTHORITY_MINT_PATHS = [
  /^apps\/plugin-runner\/(?:src|dist)\/(?:index|brokers\/storage-policy)\.(?:(?:d\.)?(?:ts|mts|cts)|js|mjs|cjs)$/u,
  /^apps\/plugin-runner\/(?:src|dist)\/service\/core-client\/storage\.(?:(?:d\.)?(?:ts|mts|cts)|js|mjs|cjs)$/u,
  // TD-046 S3: the runner service bundle (`scripts/build-service.mjs`) inlines the two files above.
  /^apps\/plugin-runner\/dist\/main\.cjs$/u,
  /^apps\/plugin-runner\/test\/(?:supervisor|brokers\/(?:storage-policy|secret-reference))\.test\.ts$/u,
  /^apps\/core\/src\/plugins\/storage\/composition\.ts$/u,
  /^scripts\/plugin-platform\/boundary(?:\.test)?\.mjs$/u,
]
const RUNNER_PACKAGE_SPECIFIER = '@sara/plugin-runner'

function storageAuthorityMintAllowed(path) {
  return STORAGE_AUTHORITY_MINT_PATHS.some((pattern) => pattern.test(path))
}

function inspectStorageAuthorityMint(path, source) {
  if (!isSourcePath(path) || storageAuthorityMintAllowed(path)) return []
  const violations = []
  if (source.includes(STORAGE_AUTHORITY_MINT_IDENTIFIER)) {
    violations.push(
      issue(
        path,
        'STORAGE_AUTHORITY_MINT',
        `${STORAGE_AUTHORITY_MINT_IDENTIFIER} may only be named by apps/core/src/plugins/storage/composition.ts.`
      )
    )
  }
  if (RUNNER_PATH.test(path) || !source.includes(RUNNER_PACKAGE_SPECIFIER)) return violations
  const sourceFile = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    sourceScriptKind(path)
  )
  const wholeModule = (node) =>
    violations.push(
      issue(
        path,
        'STORAGE_AUTHORITY_MINT',
        `${node.getText(sourceFile).slice(0, 120)} imports ${RUNNER_PACKAGE_SPECIFIER} whole; import named exports only.`
      )
    )
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      directModuleTarget(node.moduleSpecifier) === RUNNER_PACKAGE_SPECIFIER &&
      node.importClause !== undefined &&
      (node.importClause.name !== undefined ||
        (node.importClause.namedBindings !== undefined &&
          ts.isNamespaceImport(node.importClause.namedBindings)))
    ) {
      wholeModule(node)
    } else if (
      ts.isExportDeclaration(node) &&
      directModuleTarget(node.moduleSpecifier) === RUNNER_PACKAGE_SPECIFIER &&
      (node.exportClause === undefined || ts.isNamespaceExport(node.exportClause))
    ) {
      wholeModule(node)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      directModuleTarget(node.moduleReference.expression) === RUNNER_PACKAGE_SPECIFIER
    ) {
      wholeModule(node)
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      directModuleTarget(node.arguments[0]) === RUNNER_PACKAGE_SPECIFIER
    ) {
      wholeModule(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

const CUSTOM_RUNTIME_MODULE_LOADERS = new Set([
  '__bundler_load__',
  '__webpack_require__',
  'customLoad',
  'importModule',
  'loadModule',
  'loadRunnerModule',
  'requireModule',
])

// Non-literal runtime loading is exceptional repository behavior. Each entry binds to the exact
// file, loader kind, AST-call ordinal, and target expression. The first three calls below only
// prove that package exports reject runner internals. The Dev Control call likewise proves that
// package exports reject a deep specifier into the adapters tree; the target stays a variable
// because a literal negative specifier is resolved by the vite transform before the runtime can
// reject it. The fixture calls resolve files already proven to remain below the fixed fixture
// root. The validation calls resolve fixed repository scripts.
const REVIEWED_NONLITERAL_RUNTIME_LOADER_CALLS = new Map([
  [
    'apps/plugin-runner/test/supervisor.test.ts',
    new Set([
      'import:1:publicPackageSpecifier',
      'import:2:specifier',
      'import:3:testInternalSpecifier',
    ]),
  ],
  ['plugins/dev-control/adapters/test/adapters.test.ts', new Set(['import:1:forbiddenSpecifier'])],
  [
    'packages/plugin-contracts/scripts/validate-fixtures.ts',
    new Set([
      'import:1:`${pathToFileURL(backend).href}?fixture=${fixture}`',
      "import:2:pathToFileURL(join(root, 'backend/index.mjs')).href",
    ]),
  ],
  [
    'scripts/validation/ai-budget-policy.test.ts',
    new Set([
      "import:1:pathToFileURL(resolve(process.cwd(), 'scripts/security/manage-ai-budget-policy.mjs')).href",
    ]),
  ],
  ['scripts/validation/check-credential-containment.test.ts', new Set(['import:1:moduleUrl'])],
  // Playwright is located by fixed candidate paths (PLAYWRIGHT_MODULE, the shared checkout, the cwd), then by the bare specifier.
  ['scripts/design-check/today-design-check.mjs', new Set(['import:1:pathToFileURL(c).href'])],
])
const REVIEWED_RUNTIME_LOADER_ORIGIN_USES = new Map([
  ['apps/plugin-runner/test/helpers.ts', new Set(["require.resolve('tsx/cjs/api')"])],
  [
    'apps/web/tests/visual/accessibility.spec.ts',
    new Set(["require.resolve('axe-core/axe.min.js')"]),
  ],
  [
    'apps/web/tests/visual/navigation-mobile-sheet.spec.ts',
    new Set(["require.resolve('axe-core/axe.min.js')"]),
  ],
  [
    'scripts/validation/typescript-program.ts',
    new Set(['createRequire(configPath).resolve(specifier)']),
  ],
  [
    'apps/core/src/artifacts/render/mermaidRenderer.ts',
    new Set(["createRequire(__filename).resolve('mermaid')"]),
  ],
  [
    'apps/core/src/artifacts/render/vegaRenderer.ts',
    new Set([
      "createRequire(__filename).resolve('vega')",
      "createRequire(__filename).resolve('vega-lite')",
      "createRequire(__filename).resolve('vega-embed')",
    ]),
  ],
  ['apps/core/src/coreengine/replay/runReplayPack.ts', new Set(['require.main === module'])],
  ['apps/core/src/scripts/atomic-units-au2-memory-smoke.ts', new Set(['require.main === module'])],
  ['apps/core/src/scripts/backfill-asset-text-extraction.ts', new Set(['require.main === module'])],
])
const AMBIENT_BROWSER_CREDENTIAL_PATH =
  /^(?:apps\/plugin-gateway\/|packages\/plugin-ui-sdk\/|apps\/web\/src\/app\/plugins\/|apps\/web\/src\/components\/plugins\/|apps\/web\/src\/lib\/api\/plugins)/u
const PLUGIN_IFRAME_HOST_PATH =
  /^(?:apps\/plugin-gateway\/|packages\/plugin-ui-sdk\/|apps\/web\/src\/app\/(?:admin\/plugins\/|settings\/plugins\/|plugins\/)|apps\/web\/src\/components\/plugins\/|apps\/web\/src\/lib\/api\/plugins)/u

function isSourcePath(path) {
  return /\.(?:cjs|cts|js|jsx|mjs|mts|ts|tsx)$/u.test(path)
}

function isProductionSource(path) {
  return (
    isSourcePath(path) &&
    !/(?:^|\/)(?:fixtures?|__fixtures__|__tests__)(?:\/|$)/u.test(path) &&
    !/\.(?:spec|test)\.[^.]+$/u.test(path)
  )
}

function genericPlatformPath(path) {
  return GENERIC_PLATFORM_PATHS.some((pattern) => pattern.test(path))
}

function issue(path, code, message) {
  return { path, code, message }
}

function sourceScriptKind(path) {
  if (/\.tsx$/u.test(path)) return ts.ScriptKind.TSX
  if (/\.jsx$/u.test(path)) return ts.ScriptKind.JSX
  if (/\.(?:js|cjs|mjs)$/u.test(path)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function sourceBindings(sourceFile) {
  const isFunctionScope = (node) => ts.isFunctionLike(node)
  const isLexicalScope = (node) =>
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    isFunctionScope(node)
  const nearestScope = (node, predicate = isLexicalScope) => {
    for (let current = node.parent; current !== undefined; current = current.parent) {
      if (predicate(current)) return current
    }
    return sourceFile
  }
  const bindingIdentifiers = (name, identifiers = []) => {
    if (ts.isIdentifier(name)) identifiers.push(name)
    else
      for (const element of name.elements) {
        if (!ts.isOmittedExpression(element)) bindingIdentifiers(element.name, identifiers)
      }
    return identifiers
  }

  const bindingsByScope = new Map()
  const register = (scope, identifier, declaration, mergeVarDeclaration = false) => {
    let scopeBindings = bindingsByScope.get(scope)
    if (scopeBindings === undefined) {
      scopeBindings = new Map()
      bindingsByScope.set(scope, scopeBindings)
    }
    const records = scopeBindings.get(identifier.text) ?? []
    const existingVar = mergeVarDeclaration
      ? records.find((record) => record.kind === 'var')
      : undefined
    if (existingVar !== undefined) {
      existingVar.declarations.push(declaration)
      existingVar.identifiers.push(identifier)
    } else {
      records.push({
        declaration,
        declarations: [declaration],
        identifier,
        identifiers: [identifier],
        kind: mergeVarDeclaration ? 'var' : 'lexical',
      })
    }
    scopeBindings.set(identifier.text, records)
  }

  const collect = (node) => {
    if (ts.isVariableDeclaration(node)) {
      const blockScoped = (node.parent.flags & ts.NodeFlags.BlockScoped) !== 0
      const scope = ts.isCatchClause(node.parent)
        ? node.parent
        : blockScoped
          ? nearestScope(node)
          : nearestScope(
              node,
              (candidate) => ts.isSourceFile(candidate) || isFunctionScope(candidate)
            )
      for (const identifier of bindingIdentifiers(node.name)) {
        register(scope, identifier, node, !blockScoped)
      }
    } else if (ts.isParameter(node)) {
      const scope = nearestScope(node, (candidate) => isFunctionScope(candidate))
      for (const identifier of bindingIdentifiers(node.name)) register(scope, identifier, node)
    } else if (
      (ts.isFunctionExpression(node) || ts.isClassExpression(node)) &&
      node.name !== undefined
    ) {
      register(node, node.name, node)
    } else if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name !== undefined
    ) {
      register(nearestScope(node), node.name, node)
    } else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) {
      register(sourceFile, node.name, node)
    } else if (ts.isImportClause(node) && node.name !== undefined) {
      register(sourceFile, node.name, node)
    } else if (ts.isImportEqualsDeclaration(node)) {
      register(sourceFile, node.name, node)
    }
    ts.forEachChild(node, collect)
  }
  collect(sourceFile)

  const bindingAt = (identifier) => {
    for (let current = identifier; current !== undefined; current = current.parent) {
      if (!isLexicalScope(current)) continue
      const records = bindingsByScope.get(current)?.get(identifier.text)
      if (records !== undefined) {
        return records.length === 1 ? { kind: 'bound', record: records[0] } : { kind: 'ambiguous' }
      }
    }
    return { kind: 'unbound' }
  }
  return { bindingAt }
}

function directModuleTarget(node) {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : null
}

function propertyAccessName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) return directModuleTarget(node.argumentExpression)
  return null
}

function importDeclarationFor(node) {
  for (let current = node; current !== undefined; current = current.parent) {
    if (ts.isImportDeclaration(current)) return current
  }
  return null
}

function runtimeModuleReferencesOriginPolicy(path, source) {
  if (!isSourcePath(path)) return { references: [], violations: [] }

  const sourceFile = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    sourceScriptKind(path)
  )
  const { bindingAt } = sourceBindings(sourceFile)
  const references = new Map()
  const violations = []
  const violationNodes = new Set()
  const approvedOrigins = new Set()
  const approvedLoaderExpressions = new Set()
  const reviewedFactoryBases = new Set()
  const ordinals = new Map()

  const bindingRecord = (identifier) => {
    const resolution = bindingAt(identifier)
    return resolution.kind === 'bound' ? resolution.record : null
  }
  const isUnboundIdentifier = (identifier, name) =>
    ts.isIdentifier(identifier) &&
    identifier.text === name &&
    bindingAt(identifier).kind === 'unbound'
  const isConstDeclaration = (declaration) =>
    ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
  const importDeclaration = (declaration) => importDeclarationFor(declaration)
  const importedModule = (declaration) =>
    ts.isImportEqualsDeclaration(declaration) &&
    ts.isExternalModuleReference(declaration.moduleReference)
      ? directModuleTarget(declaration.moduleReference.expression)
      : directModuleTarget(importDeclaration(declaration)?.moduleSpecifier)
  const importedName = (declaration) =>
    ts.isImportSpecifier(declaration)
      ? (declaration.propertyName ?? declaration.name).text
      : ts.isImportClause(declaration)
        ? (declaration.name?.text ?? null)
        : null

  const isIdentifierReference = (identifier) => {
    const parent = identifier.parent
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === identifier) ||
      (ts.isPropertyAssignment(parent) && parent.name === identifier) ||
      (ts.isMethodDeclaration(parent) && parent.name === identifier) ||
      (ts.isMethodSignature(parent) && parent.name === identifier) ||
      (ts.isPropertyDeclaration(parent) && parent.name === identifier) ||
      (ts.isPropertySignature(parent) && parent.name === identifier) ||
      (ts.isVariableDeclaration(parent) && parent.name === identifier) ||
      (ts.isParameter(parent) && parent.name === identifier) ||
      (ts.isFunctionDeclaration(parent) && parent.name === identifier) ||
      (ts.isFunctionExpression(parent) && parent.name === identifier) ||
      (ts.isClassDeclaration(parent) && parent.name === identifier) ||
      (ts.isClassExpression(parent) && parent.name === identifier) ||
      ts.isBindingElement(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isImportClause(parent) ||
      ts.isImportEqualsDeclaration(parent) ||
      ts.isLabeledStatement(parent) ||
      ts.isBreakStatement(parent) ||
      ts.isContinueStatement(parent)
    ) {
      return false
    }
    return true
  }

  const addReference = (specifier, typeOnly = false) => {
    if (!targetsRunnerInternal(path, specifier)) return
    const existing = references.get(specifier)
    references.set(specifier, {
      kind: 'static reference',
      specifier,
      typeOnly: typeOnly && (existing?.typeOnly ?? true),
    })
  }
  const addViolation = (node, code, message) => {
    if (violationNodes.has(node)) return
    violationNodes.add(node)
    violations.push(issue(path, code, message))
  }
  const nextOrdinal = (kind) => {
    const ordinal = (ordinals.get(kind) ?? 0) + 1
    ordinals.set(kind, ordinal)
    return ordinal
  }

  const inspectRuntimeTarget = (kind, target) => {
    const ordinal = nextOrdinal(kind)
    const exactTarget = directModuleTarget(target)
    if (exactTarget !== null) {
      addReference(exactTarget)
      return
    }
    const signature =
      kind + ':' + ordinal + ':' + (target === undefined ? '<missing>' : target.getText(sourceFile))
    if (
      REVIEWED_NONLITERAL_RUNTIME_LOADER_CALLS.get(path)?.has(signature) &&
      target !== undefined
    ) {
      return
    }
    addViolation(
      target ?? sourceFile,
      'RUNTIME_LOADER_TARGET_LITERAL_REQUIRED',
      kind +
        ' target must be a direct string literal or no-substitution template literal: ' +
        (target === undefined ? '<missing>' : target.getText(sourceFile))
    )
  }

  const ambientRequireIdentifier = (node) =>
    ts.isIdentifier(node) && isIdentifierReference(node) && isUnboundIdentifier(node, 'require')

  const importedCreateRequireIdentifier = (node) => {
    if (!ts.isIdentifier(node) || !isIdentifierReference(node)) return false
    const record = bindingRecord(node)
    return (
      record !== null &&
      ts.isImportSpecifier(record.declaration) &&
      ['module', 'node:module'].includes(importedModule(record.declaration)) &&
      importedName(record.declaration) === 'createRequire'
    )
  }

  const nodeModuleNamespaceIdentifier = (node) => {
    if (!ts.isIdentifier(node) || !isIdentifierReference(node)) return false
    const record = bindingRecord(node)
    return (
      record !== null &&
      (ts.isNamespaceImport(record.declaration) ||
        ts.isImportClause(record.declaration) ||
        ts.isImportEqualsDeclaration(record.declaration)) &&
      ['module', 'node:module'].includes(importedModule(record.declaration))
    )
  }

  const importedCustomLoaderIdentifier = (node) => {
    if (!ts.isIdentifier(node) || !isIdentifierReference(node)) return null
    const resolution = bindingAt(node)
    if (resolution.kind === 'unbound') {
      return CUSTOM_RUNTIME_MODULE_LOADERS.has(node.text) ? node.text : null
    }
    if (resolution.kind !== 'bound') return null
    const declaration = resolution.record.declaration
    if (ts.isImportSpecifier(declaration)) {
      const name = importedName(declaration)
      return CUSTOM_RUNTIME_MODULE_LOADERS.has(name) ? name : null
    }
    if (ts.isImportClause(declaration)) {
      return CUSTOM_RUNTIME_MODULE_LOADERS.has(node.text) ? node.text : null
    }
    return null
  }

  const namespaceCustomLoader = (expression, allowComputed = false) => {
    if (
      !ts.isPropertyAccessExpression(expression) &&
      !(allowComputed && ts.isElementAccessExpression(expression))
    ) {
      return null
    }
    const name = propertyAccessName(expression)
    if (!CUSTOM_RUNTIME_MODULE_LOADERS.has(name)) return null
    if (!ts.isIdentifier(expression.expression)) return null
    const record = bindingRecord(expression.expression)
    return record !== null && ts.isNamespaceImport(record.declaration)
      ? { kind: name, origin: expression.expression }
      : null
  }

  const commonJsNodeModuleCarrier = (expression) =>
    ts.isCallExpression(expression) &&
    ambientRequireIdentifier(expression.expression) &&
    ['module', 'node:module'].includes(directModuleTarget(expression.arguments[0]))

  const createRequireFactoryOrigin = (expression) => {
    if (importedCreateRequireIdentifier(expression)) {
      return { origin: expression }
    }
    if (
      ts.isPropertyAccessExpression(expression) &&
      expression.name.text === 'createRequire' &&
      nodeModuleNamespaceIdentifier(expression.expression)
    ) {
      return { origin: expression.expression }
    }
    if (
      ts.isPropertyAccessExpression(expression) &&
      expression.name.text === 'createRequire' &&
      commonJsNodeModuleCarrier(expression.expression)
    ) {
      return { origin: expression.expression.expression, carrier: expression.expression }
    }
    return null
  }

  const commonJsModuleRequire = (expression) => {
    if (
      !(ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) ||
      propertyAccessName(expression) !== 'require' ||
      !isUnboundIdentifier(expression.expression, 'module')
    ) {
      return null
    }
    return { origin: expression.expression }
  }

  const customLoaderOrigin = (expression) => {
    const identifierKind = importedCustomLoaderIdentifier(expression)
    if (identifierKind !== null) return { kind: identifierKind, origin: expression }
    return namespaceCustomLoader(expression)
  }

  const factoryCallOrigin = (call) => {
    if (!ts.isCallExpression(call)) return null
    return createRequireFactoryOrigin(call.expression)
  }

  const isImportMetaUrl = (node) =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'url' &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === 'meta'

  const createRequireBaseIsStatic = (call) => {
    if (call.arguments.length !== 1) return false
    const base = call.arguments[0]
    if (isImportMetaUrl(base)) return true
    return (
      ts.isNewExpression(base) &&
      ts.isIdentifier(base.expression) &&
      base.expression.text === 'URL' &&
      base.arguments?.length === 2 &&
      directModuleTarget(base.arguments[0]) !== null &&
      isImportMetaUrl(base.arguments[1])
    )
  }

  const createRequireLoaders = new Map()
  const collectCreateRequireLoaders = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      isConstDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isCallExpression(node.initializer) &&
      factoryCallOrigin(node.initializer) !== null
    ) {
      const record = bindingRecord(node.name)
      if (record !== null) createRequireLoaders.set(record, node.initializer)
    }
    ts.forEachChild(node, collectCreateRequireLoaders)
  }
  collectCreateRequireLoaders(sourceFile)

  const localCreateRequireLoader = (node) => {
    if (!ts.isIdentifier(node) || !isIdentifierReference(node)) return false
    const record = bindingRecord(node)
    return record !== null && createRequireLoaders.has(record)
  }

  const approveFactoryCall = (call) => {
    const origin = factoryCallOrigin(call)
    if (origin === null) return false
    approvedOrigins.add(origin.origin)
    if (origin.carrier !== undefined) approvedLoaderExpressions.add(origin.carrier)
    approvedLoaderExpressions.add(call.expression)
    approvedLoaderExpressions.add(call)
    return true
  }

  const reviewedOriginUse = (node) =>
    REVIEWED_RUNTIME_LOADER_ORIGIN_USES.get(path)?.has(node.getText(sourceFile)) ?? false

  const reviewedEntrypointGuardOrigin = (identifier) => {
    if (!ts.isIdentifier(identifier)) return false
    let comparison
    if (
      identifier.text === 'require' &&
      ts.isPropertyAccessExpression(identifier.parent) &&
      identifier.parent.expression === identifier &&
      identifier.parent.name.text === 'main' &&
      ts.isBinaryExpression(identifier.parent.parent)
    ) {
      comparison = identifier.parent.parent
    } else if (identifier.text === 'module' && ts.isBinaryExpression(identifier.parent)) {
      comparison = identifier.parent
    } else {
      return false
    }
    return (
      comparison.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      reviewedOriginUse(comparison)
    )
  }

  const analyze = (node) => {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings
      const typeOnly =
        node.importClause?.isTypeOnly === true ||
        (node.importClause?.name === undefined &&
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length > 0 &&
          bindings.elements.every((element) => element.isTypeOnly))
      const specifier = directModuleTarget(node.moduleSpecifier)
      if (specifier !== null) addReference(specifier, typeOnly)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const typeOnly =
        node.isTypeOnly ||
        (node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((element) => element.isTypeOnly))
      const specifier = directModuleTarget(node.moduleSpecifier)
      if (specifier !== null) addReference(specifier, typeOnly)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const specifier = directModuleTarget(node.moduleReference.expression)
      if (specifier !== null) addReference(specifier, node.isTypeOnly)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const specifier = directModuleTarget(node.argument.literal)
      if (specifier !== null) addReference(specifier, true)
    }

    if (!ts.isCallExpression(node)) {
      ts.forEachChild(node, analyze)
      return
    }

    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      inspectRuntimeTarget('import', node.arguments[0])
      if (['module', 'node:module'].includes(directModuleTarget(node.arguments[0]))) {
        addViolation(
          node,
          'NODE_MODULE_CARRIER_USE_FORBIDDEN',
          'dynamic node:module carriers cannot satisfy the direct createRequire origin policy'
        )
      }
      ts.forEachChild(node, analyze)
      return
    }

    if (ts.isCallExpression(node.expression) && factoryCallOrigin(node.expression) !== null) {
      approveFactoryCall(node.expression)
      approvedLoaderExpressions.add(node.expression)
      inspectRuntimeTarget('createRequire', node.arguments[0])
      ts.forEachChild(node, analyze)
      return
    }

    if (ambientRequireIdentifier(node.expression)) {
      approvedOrigins.add(node.expression)
      inspectRuntimeTarget('require', node.arguments[0])
      ts.forEachChild(node, analyze)
      return
    }

    const moduleLoader = commonJsModuleRequire(node.expression)
    if (moduleLoader !== null) {
      approvedOrigins.add(moduleLoader.origin)
      approvedLoaderExpressions.add(node.expression)
      inspectRuntimeTarget('require', node.arguments[0])
      ts.forEachChild(node, analyze)
      return
    }

    const customLoader = customLoaderOrigin(node.expression)
    if (customLoader !== null) {
      approvedOrigins.add(customLoader.origin)
      approvedLoaderExpressions.add(node.expression)
      inspectRuntimeTarget(customLoader.kind, node.arguments[0])
      ts.forEachChild(node, analyze)
      return
    }

    if (localCreateRequireLoader(node.expression)) {
      approvedOrigins.add(node.expression)
      inspectRuntimeTarget('createRequire', node.arguments[0])
      ts.forEachChild(node, analyze)
      return
    }

    if (
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'resolve' &&
      reviewedOriginUse(node)
    ) {
      const receiver = node.expression.expression
      if (ambientRequireIdentifier(receiver)) {
        approvedOrigins.add(receiver)
        inspectRuntimeTarget('require', node.arguments[0])
        ts.forEachChild(node, analyze)
        return
      }
      if (ts.isCallExpression(receiver) && approveFactoryCall(receiver)) {
        reviewedFactoryBases.add(receiver)
        ts.forEachChild(node, analyze)
        return
      }
    }

    const directFactory = factoryCallOrigin(node)
    if (directFactory !== null) {
      const approvedAsDirectLoader = approvedLoaderExpressions.has(node)
      approveFactoryCall(node)
      if (!createRequireBaseIsStatic(node) && !reviewedFactoryBases.has(node)) {
        addViolation(
          node,
          'CREATE_REQUIRE_BASE_STATIC_REQUIRED',
          `createRequire base must be import.meta.url or a literal URL relative to it: ${node.getText(sourceFile)}`
        )
      }
      const parent = node.parent
      const allowedBinding =
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        isConstDeclaration(parent) &&
        ts.isIdentifier(parent.name) &&
        createRequireLoaders.has(bindingRecord(parent.name))
      if (!allowedBinding && !approvedAsDirectLoader) {
        addViolation(
          node,
          'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
          `createRequire result must flow directly to one const loader and literal calls: ${node.getText(sourceFile)}`
        )
      }
    }

    ts.forEachChild(node, analyze)
  }
  analyze(sourceFile)

  const sweepOrigins = (node) => {
    if (ts.isIdentifier(node) && isIdentifierReference(node)) {
      if (reviewedEntrypointGuardOrigin(node)) {
        // Exact, path-bound CommonJS CLI entrypoint guards are not loader invocations.
      } else if (ambientRequireIdentifier(node) && !approvedOrigins.has(node)) {
        addViolation(
          node,
          'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
          `ambient require may only be a direct literal call: ${node.getText(sourceFile)}`
        )
      } else if (importedCreateRequireIdentifier(node) && !approvedOrigins.has(node)) {
        addViolation(
          node,
          'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
          `node:module createRequire may only be a direct factory call: ${node.getText(sourceFile)}`
        )
      } else if (nodeModuleNamespaceIdentifier(node) && !approvedOrigins.has(node)) {
        addViolation(
          node,
          'NODE_MODULE_CARRIER_USE_FORBIDDEN',
          `node:module carrier may only select direct .createRequire calls: ${node.getText(sourceFile)}`
        )
      } else if (importedCustomLoaderIdentifier(node) !== null && !approvedOrigins.has(node)) {
        addViolation(
          node,
          'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
          `custom loader origin may only be a direct literal call: ${node.getText(sourceFile)}`
        )
      } else if (localCreateRequireLoader(node) && !approvedOrigins.has(node)) {
        addViolation(
          node,
          'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
          `createRequire loader may only be a direct literal call: ${node.getText(sourceFile)}`
        )
      } else if (
        isUnboundIdentifier(node, 'module') &&
        !approvedOrigins.has(node) &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node &&
          node.parent.name.text === 'exports'
        )
      ) {
        addViolation(
          node,
          'COMMONJS_MODULE_CARRIER_USE_FORBIDDEN',
          `ambient module carrier may not escape module.exports or direct module.require: ${node.getText(sourceFile)}`
        )
      }
    }

    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      commonJsModuleRequire(node) !== null &&
      !approvedLoaderExpressions.has(node)
    ) {
      addViolation(
        node,
        'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
        `module.require may only be a direct literal call: ${node.getText(sourceFile)}`
      )
    }

    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      propertyAccessName(node) === 'createRequire' &&
      commonJsNodeModuleCarrier(node.expression) &&
      !approvedLoaderExpressions.has(node)
    ) {
      addViolation(
        node,
        'CREATE_REQUIRE_ORIGIN_USE_FORBIDDEN',
        `node:module createRequire may only be a direct factory call: ${node.getText(sourceFile)}`
      )
    }

    if (commonJsNodeModuleCarrier(node) && !approvedLoaderExpressions.has(node)) {
      addViolation(
        node,
        'NODE_MODULE_CARRIER_USE_FORBIDDEN',
        `node:module carrier may only select a direct .createRequire factory: ${node.getText(sourceFile)}`
      )
    }

    const computedCustom = namespaceCustomLoader(node, true)
    if (computedCustom !== null && !approvedLoaderExpressions.has(node)) {
      addViolation(
        node,
        'RUNTIME_LOADER_ORIGIN_USE_FORBIDDEN',
        `custom loader property may only be a direct non-computed literal call: ${node.getText(sourceFile)}`
      )
    }

    ts.forEachChild(node, sweepOrigins)
  }
  sweepOrigins(sourceFile)

  return { references: [...references.values()], violations }
}

function targetsRunnerInternal(path, specifier) {
  const normalizedSpecifier = specifier.replaceAll('\\', '/')
  if (normalizedSpecifier === '@sara/plugin-runner') return false
  if (/^@sara\/plugin-runner\//u.test(normalizedSpecifier)) return true

  if (normalizedSpecifier.startsWith('file:')) {
    const filePath = normalizedFileUrlPath(normalizedSpecifier)
    return filePath !== null && RUNNER_INTERNAL_TARGET.test(filePath)
  }

  if (/\s|['"`;()[\]{}]/u.test(normalizedSpecifier)) return false

  const withoutQuery = normalizedSpecifier.split(/[?#]/u, 1)[0]
  if (RUNNER_INTERNAL_TARGET.test(withoutQuery)) return true
  if (!/^\.\.?\//u.test(withoutQuery)) return false
  const resolvedTarget = posix.normalize(posix.join(posix.dirname(path), withoutQuery))
  return RUNNER_INTERNAL_TARGET.test(resolvedTarget)
}

function normalizedFileUrlPath(specifier) {
  try {
    const url = new URL(specifier)
    if (url.protocol !== 'file:') return null
    return posix.normalize(fileURLToPath(url).replaceAll('\\', '/'))
  } catch {
    return null
  }
}

function resolvedRunnerTarget(path, specifier) {
  const normalizedSpecifier = specifier.replaceAll('\\', '/').split(/[?#]/u, 1)[0]
  const packageTarget = normalizedSpecifier.match(/^@sara\/plugin-runner\/(.+)$/u)?.[1]
  if (packageTarget !== undefined) {
    return /^(?:dist|src|test)(?:\/|$)/u.test(packageTarget)
      ? posix.normalize(`apps/plugin-runner/${packageTarget}`)
      : null
  }
  if (normalizedSpecifier.startsWith('file:')) {
    const filePath = normalizedFileUrlPath(normalizedSpecifier)
    if (filePath === null) return null
    const marker = '/apps/plugin-runner/'
    const markerIndex = filePath.indexOf(marker)
    return markerIndex === -1 ? null : filePath.slice(markerIndex + 1)
  }
  if (RUNNER_INTERNAL_TARGET.test(normalizedSpecifier)) {
    const match = normalizedSpecifier.match(
      /(?:^|\/)(apps\/plugin-runner\/(?:dist|src|test)(?:\/|$).*)/u
    )
    return match?.[1] === undefined ? null : posix.normalize(match[1])
  }
  if (!normalizedSpecifier.startsWith('.')) return null
  const target = posix.normalize(posix.join(posix.dirname(path), normalizedSpecifier))
  return RUNNER_INTERNAL_TARGET.test(target) ? target : null
}

function runnerGraphLocation(path) {
  const match = path.match(/^apps\/plugin-runner\/(dist|src|test)(?:\/(.*))?$/u)
  if (match === null) return null
  const module = match[2] === undefined || match[2] === '' ? 'index' : match[2]
  return {
    layer: match[1],
    module: module.replace(/\.(?:(?:d\.)?(?:cts|mts|ts|tsx)|cjs|js|jsx|mjs)$/u, ''),
  }
}

function reviewedRunnerGraphAllows(path, specifier) {
  // The reviewed graph uses relative edges within one source/build layer. Package-name, absolute,
  // source-to-dist, and dist-to-source edges are never internal composition.
  if (!specifier.replaceAll('\\', '/').startsWith('.')) return false
  const importer = runnerGraphLocation(path)
  const targetPath = resolvedRunnerTarget(path, specifier)
  const target = targetPath === null ? null : runnerGraphLocation(targetPath)
  if (importer === null || target === null) return false
  if (importer.layer === 'test') {
    return (
      REVIEWED_RUNNER_TEST_IMPORT_GRAPH.get(`test/${importer.module}`)?.has(
        `${target.layer}/${target.module}`
      ) ?? false
    )
  }
  if (importer.layer !== target.layer) return false
  return REVIEWED_RUNNER_IMPORT_GRAPH.get(importer.module)?.has(target.module) ?? false
}

function inspectRunnerInternalImports(path, source) {
  const inspected = runtimeModuleReferencesOriginPolicy(path, source)
  const internalReferences = inspected.references
  if (RUNNER_GRAPH_IMPORTER.test(path) || RUNNER_TEST_IMPORTER.test(path)) {
    const graphViolations = internalReferences
      .filter(
        ({ specifier, typeOnly }) =>
          !reviewedRunnerGraphAllows(path, specifier) ||
          (path === 'apps/plugin-runner/test/brokers/helpers.ts' && !typeOnly)
      )
      .map(({ kind, specifier, typeOnly }) =>
        issue(
          path,
          path === 'apps/plugin-runner/test/brokers/helpers.ts' && !typeOnly
            ? 'RUNNER_TEST_AUTHORITY_IMPORT'
            : 'RUNNER_INTERNAL_GRAPH',
          path === 'apps/plugin-runner/test/brokers/helpers.ts' && !typeOnly
            ? `${kind} gives the pure runner test helper runtime authority: ${specifier}`
            : `${kind} is outside the reviewed runner composition graph: ${specifier}`
        )
      )
    return [...inspected.violations, ...graphViolations]
  }
  return [
    ...inspected.violations,
    ...internalReferences.map(({ kind, specifier }) =>
      issue(
        path,
        'RUNNER_INTERNAL_IMPORT',
        `${kind} reaches closed @sara/plugin-runner internals: ${specifier}`
      )
    ),
  ]
}

export function inspectPluginPlatformSource(path, source) {
  const violations = [
    ...inspectRunnerInternalImports(path, source),
    ...inspectStorageAuthorityMint(path, source),
  ]
  if (!isProductionSource(path)) return violations

  if (genericPlatformPath(path)) {
    for (const identifier of FORBIDDEN_GENERIC_IDENTIFIERS) {
      if (source.includes(identifier)) {
        violations.push(
          issue(path, 'DEV_CONTROL_LEAK', `Generic platform source contains ${identifier}.`)
        )
      }
    }
    if (
      /from\s+['"][^'"]*plugins\/dev-control|import\s*\(\s*['"][^'"]*plugins\/dev-control/u.test(
        source
      )
    ) {
      violations.push(
        issue(path, 'PLUGIN_IMPLEMENTATION_IMPORT', 'Generic platform imports Dev Control code.')
      )
    }
  }

  if (
    DEV_CONTROL_PATH.test(path) &&
    /from\s+['"](?:@sara\/core|[^'"]*apps\/core)|import\s*\(\s*['"](?:@sara\/core|[^'"]*apps\/core)/u.test(
      source
    )
  ) {
    violations.push(issue(path, 'CORE_IMPORT', 'Dev Control imports the Core implementation.'))
  }

  if (BRIDGE_PATH.test(path)) {
    if (/\b(?:exec|execSync)\b/u.test(source) && /(?:node:)?child_process/u.test(source)) {
      violations.push(issue(path, 'SHELL_EXEC_API', 'Bridge imports a shell-executing API.'))
    }
    if (/\bshell\s*:\s*true\b/u.test(source)) {
      violations.push(issue(path, 'SHELL_ENABLED', 'Bridge enables shell interpretation.'))
    }
    if (/\b(?:eval\s*\(|new\s+Function\s*\()/u.test(source)) {
      violations.push(issue(path, 'DYNAMIC_CODE', 'Bridge uses dynamic code evaluation.'))
    }
    if (/['"](?:ba|z|k|c)?sh['"]\s*,\s*\[?\s*['"]-c['"]/u.test(source)) {
      violations.push(issue(path, 'SHELL_COMMAND', 'Bridge invokes a shell command string.'))
    }
    if (/\b(?:env\s*:\s*process\.env|\.\.\.process\.env)\b/u.test(source)) {
      violations.push(issue(path, 'AMBIENT_ENV', 'Bridge inherits the ambient host environment.'))
    }
    if (/\bspawn\s*\(/u.test(source) && !/\bshell\s*:\s*false\b/u.test(source)) {
      violations.push(
        issue(path, 'SPAWN_SHELL_UNDECLARED', 'Bridge spawn must explicitly set shell: false.')
      )
    }
  }

  if (RUNNER_PATH.test(path) && /\b(?:env\s*:\s*process\.env|\.\.\.process\.env)\b/u.test(source)) {
    violations.push(issue(path, 'AMBIENT_ENV', 'Runner child inherits the host environment.'))
  }

  if (AMBIENT_BROWSER_CREDENTIAL_PATH.test(path)) {
    if (/\bcredentials\s*:\s*['"]include['"]|\bdocument\.cookie\b/u.test(source)) {
      violations.push(
        issue(path, 'AMBIENT_BROWSER_CREDENTIAL', 'Plugin UI uses ambient product credentials.')
      )
    }
  }

  if (PLUGIN_IFRAME_HOST_PATH.test(path)) {
    // Also catches a template literal opening with a slash (src={`/plugins/...`}). It cannot catch
    // a relative path assembled at runtime from an identifier — that one is caught by the rendered
    // output test beside the host, which asserts the resolved src is absolute.
    if (/<iframe[\s\S]{0,500}\bsrc\s*=\s*(?:['"]\/|\{\s*['"`]\/|\{\s*`\/)/u.test(source)) {
      violations.push(issue(path, 'SAME_ORIGIN_IFRAME', 'Plugin iframe uses a relative origin.'))
    }
    if (/\ballow-same-origin\b/u.test(source)) {
      violations.push(
        issue(path, 'IFRAME_SAME_ORIGIN_CAPABILITY', 'Plugin iframe grants allow-same-origin.')
      )
    }
    if (/iframe[\s\S]{0,500}(?:access_token|session_token|ui_token)=/iu.test(source)) {
      violations.push(issue(path, 'TOKEN_IN_URL', 'Plugin iframe places a token in its URL.'))
    }
  }

  return violations
}

export function validateBrowserBoundary(input) {
  const violations = []
  const gatewayUrl = new URL(input.gatewayOrigin)
  const productUrls = input.productOrigins.map((origin) => new URL(origin))
  if (productUrls.some((url) => url.origin === gatewayUrl.origin)) {
    violations.push('GATEWAY_ORIGIN_REUSED')
  }
  if (typeof input.cookieDomain === 'string' && input.cookieDomain.trim().length > 0) {
    const cookieDomain = input.cookieDomain
      .trim()
      .toLowerCase()
      .replace(/^\./u, '')
      .replace(/\.$/u, '')
    const spansHost = (hostname) =>
      hostname === cookieDomain || hostname.endsWith(`.${cookieDomain}`)
    if (spansHost(gatewayUrl.hostname) && productUrls.some((url) => spansHost(url.hostname))) {
      violations.push('COOKIE_DOMAIN_SPANS_HOSTS')
    }
  }
  if (input.ambientCredentials !== false) violations.push('AMBIENT_PRODUCT_CREDENTIALS')
  if (input.uiSession?.issuer !== 'core') violations.push('UI_SESSION_NOT_CORE_ISSUED')
  if (
    !Number.isInteger(input.uiSession?.ttlSeconds) ||
    input.uiSession.ttlSeconds < 1 ||
    input.uiSession.ttlSeconds > 300
  ) {
    violations.push('UI_SESSION_NOT_SHORT_LIVED')
  }
  for (const binding of ['origin', 'source', 'nonce', 'actor', 'installation', 'surface']) {
    if (!input.uiSession?.bindings?.includes(binding)) {
      violations.push(`UI_SESSION_MISSING_${binding.toUpperCase()}_BINDING`)
    }
  }
  return violations
}

export function validateExecutionPolicy(input) {
  const violations = []
  if (input.reviewed !== true) violations.push('BUNDLE_NOT_REVIEWED')
  if (input.signatureVerified !== true) violations.push('BUNDLE_SIGNATURE_NOT_VERIFIED')
  if (input.integrityVerified !== true) violations.push('BUNDLE_INTEGRITY_NOT_VERIFIED')
  if (input.immutableRelease !== true) violations.push('RELEASE_NOT_IMMUTABLE')
  if (input.contentAddressedUiAssets !== true) violations.push('UI_ASSETS_NOT_CONTENT_ADDRESSED')
  if (input.atomicReleaseSwitch !== true) violations.push('RELEASE_SWITCH_NOT_ATOMIC')
  if (input.inPlaceMutation !== false) violations.push('RELEASE_MUTATED_IN_PLACE')
  if (input.executionMode !== 'child_process') violations.push('EXECUTION_NOT_OUT_OF_PROCESS')
  return violations
}

export function validateFixedCommand(input) {
  const violations = []
  if (input.transportDirection !== 'outbound') violations.push('TRANSPORT_NOT_OUTBOUND_ONLY')
  if (
    typeof input.canonicalRoot !== 'string' ||
    !Array.isArray(input.allowedRoots) ||
    !input.allowedRoots.includes(input.canonicalRoot)
  ) {
    violations.push('ROOT_NOT_LOCALLY_ALLOWLISTED')
  }
  if (
    typeof input.commandType !== 'string' ||
    !Array.isArray(input.allowedCommandTypes) ||
    !input.allowedCommandTypes.includes(input.commandType)
  ) {
    violations.push('COMMAND_NOT_TYPED_OR_ALLOWLISTED')
  }
  if (typeof input.executable !== 'string' || input.executable.length === 0) {
    violations.push('EXECUTABLE_NOT_FIXED')
  }
  if (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string')) {
    violations.push('ARGUMENTS_NOT_FIXED_ARRAY')
  }
  if (input.shell !== false) violations.push('SHELL_NOT_DISABLED')
  if (input.inheritEnvironment !== false) violations.push('AMBIENT_ENVIRONMENT_INHERITED')
  return violations
}

// Directory names `inspectRepository` does not descend into. The walk reads the working tree and
// cannot see `.gitignore`, so without this list it inspects whatever the last build left behind.
//
// Measured 2026-08-24 on the shared checkout: `apps/core/dist/index.js` and
// `apps/core/dist/workers/cli.js` — the bundler's own CommonJS interop preamble — accounted for all
// four findings the repository scan reported, so the gate was permanently one test short and every
// lane had to argue it away by hand. `apps/web/.next` contributed roughly two thousand more files
// to parse for nothing.
//
// Nothing here is a detection path: build output is regenerated from source that this scan still
// reads, and it is never committed.
export const NON_SOURCE_DIRECTORIES = [
  '.git',
  'node_modules', // installed dependencies
  '.next', // Next.js build output; `.next-*` dev caches beside it are matched too
  'dist', // tsup / tsc output
  'coverage', // vitest --coverage output
  'test-results', // Playwright output
  // Agent worktrees. Measured 2026-09-16: `.claude/worktrees/` held 41 complete checkouts of this
  // repository. The scan walks the filesystem, not git, and `.git/info/exclude` hides these trees
  // from git only — so they were invisible to everyone reading `git status` while supplying the
  // overwhelming majority of the files this gate parsed. Counted on the host that day: 5,158
  // source files without them, 1,872,139 with. CI never saw it, because a fresh checkout has no
  // agent worktrees; the cost fell entirely on the machine people actually develop on.
  //
  // This is not a detection gap. Every one of those files is a copy of a tree this scan already
  // reads at its own path, so excluding them removes duplicates, not coverage.
  '.claude',
]

// The single exception, and it is deliberate: the plugin runner is executed from its build output,
// so the reviewed import graph governs `apps/plugin-runner/dist` by name (RUNNER_GRAPH_IMPORTER,
// RUNNER_INTERNAL_TARGET). Skipping it as generic build output would drop that coverage.
export const REVIEWED_BUILD_OUTPUT_DIRECTORIES = ['apps/plugin-runner/dist']

// Documentation plan packages. Measured 2026-09-22: the Agent Workspace plan package under
// `docs/plans/` ships reference code as a readable tree, and two of its files call `createRequire`
// with a computed target. The repo-wide extension selector reaches every `.mjs` in the repository,
// so the package made this blocking gate fail 28/29 in the shared checkout and would have done the
// same on dev. Nothing under `docs/plans/` is a runtime execution path: it is not imported by the
// product, not built, and not deployed. Excluding it removes a false finding, not coverage.
const NON_SOURCE_PATH_PREFIXES = ['docs/plans/']

export function isNonSourceDirectory(repositoryRelativeDirectory) {
  if (REVIEWED_BUILD_OUTPUT_DIRECTORIES.includes(repositoryRelativeDirectory)) return false
  if (NON_SOURCE_PATH_PREFIXES.some((p) => (repositoryRelativeDirectory + '/').startsWith(p)))
    return true
  const name = repositoryRelativeDirectory.slice(repositoryRelativeDirectory.lastIndexOf('/') + 1)
  return NON_SOURCE_DIRECTORIES.includes(name) || name.startsWith('.next-')
}

export function inspectRepository(root) {
  const files = []
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = resolve(directory, entry.name)
      const repositoryRelative = relative(root, absolute).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        if (!isNonSourceDirectory(repositoryRelative)) walk(absolute)
      } else if (entry.isFile()) files.push(repositoryRelative)
    }
  }
  walk(root)

  return files.flatMap((path) => {
    if (!isSourcePath(path)) return []
    return inspectPluginPlatformSource(path, readFileSync(resolve(root, path), 'utf8'))
  })
}
