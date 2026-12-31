/**
 * X-1 guard: tenant-context boundary for `public.object_ref` writers.
 *
 * The memory-firewall invalidation trigger
 * (`migrations/20260710_memory_firewall_source_invalidation_v1.ts`) only runs its
 * cascades when the writing session can see the owning tenant row; visibility comes
 * exclusively from the `app.*` GUCs set by `runWithDatabaseTenantContext`. A writer
 * without an active canonical tenant context still commits, but invalidation is
 * silently skipped — the trigger fails open. Owner decision (X-1 audit): the
 * guarantee is caller-side. No trigger change, no behavior change; this spec is the
 * enforcement.
 *
 * What is frozen here:
 * 1. The exact set of production modules that write `object_ref` (Kysely
 *    `insertInto`/`updateTable`/`deleteFrom` with the literal table name, or raw SQL
 *    INSERT/UPDATE/DELETE against `(public.)object_ref`).
 * 2. For each writer, the boundary module(s) that establish its tenant context —
 *    every named boundary must actually call `runWithDatabaseTenantContext(`.
 * 3. The scripts that touch a writer module (<=1 import hop) without establishing
 *    tenant context themselves — a frozen exception list that must not grow.
 * 4. The worker fallthrough: `runWorkerJobWithTenantContext` in `workers/workerJobContext.ts`
 *    runs jobs without `tenant_id` context-free, marked by an `OBJECT_REF_CONTRACT:`
 *    comment. Every object_ref-writing lane must guarantee `tenant_id` at enqueue.
 *
 * Adding a new object_ref writer, a new context-free script, or removing a boundary
 * fails this spec on purpose: extend the frozen maps only together with a reviewed
 * tenant-context story for the new lane.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(process.cwd(), 'src')

/**
 * Sentinel: the module runs on the admin pool by design (operational script or eval
 * fixture), outside any tenant context. Allowed only under `scripts/` or
 * `../eval/toolbroker/`.
 */
const ADMIN_POOL_FIXTURE = 'ADMIN_POOL_FIXTURE'

/**
 * Sentinel: the module is not imported by any production module on this head — it
 * has no runtime lane, so no boundary can be named. Verified against the import
 * graph; wiring it up later forces a real boundary entry here.
 */
const DORMANT_NOT_WIRED = 'DORMANT_NOT_WIRED'

/**
 * Frozen map: object_ref writer module -> tenant-context boundary module(s).
 *
 * Boundary attribution measured on this head:
 * - Chat atomic-unit registration runs inside AI-employee chat lanes, reachable from
 *   HTTP routes (route scope middleware) and worker chat jobs.
 * - Prepared-metadata services run from `routes/prepared-objects.ts` and the
 *   heartbeat object-enrich lane executed by workers.
 * - Email semantic-source registration runs from the heartbeat prepared-advance lane
 *   executed by workers (`EmailSemanticSourceProductionFactory`).
 * - `UniversalConnectorService` runs from `routes/uconnector.ts` and toolbroker /
 *   AI-employee executors inside chat lanes (routes + workers).
 * - `KyselyObjectWikiRevisionPersistence` has one production import chain:
 *   `routes/object-wiki.ts` -> `services/atomic-units/ObjectWikiProjectionRuntime.ts` ->
 *   the persistence (read of the latest revision per wiki item). `server.ts:483` registers
 *   `registerDatabaseTenantRouteScope`, which wraps every route handler in
 *   `runWithDatabaseTenantContext`, so the route scope middleware is its boundary.
 * - Board membership reconciliation writes `object_ref` for tasks from
 *   `BoardMembershipService.ensureTaskObjectRef` (`:257` un-tombstone, `:273` insert) and
 *   `tombstoneTask` (`:903`). Every mutation reaches them through `coreEngine.execute` ->
 *   `coreengine/executor/executePlan.ts`; the board and task routes hold read-only `Pick<>`
 *   handles (`routes/boards.ts:87-89`, `routes/tasks.ts:37`) and never call a writer directly.
 *   The HTTP lane is covered because `registerDatabaseTenantRouteScope` wraps EVERY route
 *   handler through one `onRoute` hook (`middleware/database-tenant-route-scope.ts:5-24`),
 *   installed at `server.ts:483` before the board (`:584`), task-board (`:585`) and task
 *   (`:586`) trees register. The worker lane is covered three times over: `ai_employee`
 *   (`workers/index.ts:975`) and `workflow` (`:574`) both declare `tenant_id` as a required
 *   `string` (`queues/index.ts:139`, `:106`), so the context-free fallthrough is unreachable
 *   for them by type, and `heartbeat` (`:902`) runs inside `runPlatformWorkerContext`
 *   (`:246-252`) — an explicit platform context, not the fallthrough. Middleware and services
 *   share one connection: the GUCs ride an AsyncLocalStorage frame
 *   (`services/DatabaseTenantContext.ts:10,29-31`) applied per query by
 *   `patchTenantContextClient` (`config/tenant-context-pool.ts:120-147`) on the single hardened
 *   pool behind `getDatabase()` (`config/database-runtime.ts:86,112`), so the default executor
 *   at `BoardMembershipService.ts:141` inherits its caller's context rather than escaping it.
 * - `KyselyEmailAtomicUnitProviderArtifactRepository` has exactly one production
 *   construction site (`EmailAtomicUnitSemanticExtractor.ts:378`, via
 *   `createProductionEmailAtomicUnitSemanticExtractorDependencies`), reached only from
 *   `PreparedAtomicUnitEmailProductionFactory.ts:34` and executed only by the heartbeat
 *   prepared-advance lane, which `workers/index.ts:1375` wraps in
 *   `runWorkerJobWithTenantContext`. `LaneExecutorJobData.tenant_id` is a required
 *   `string`, so the context-free fallthrough is unreachable for this lane by type.
 */
const OBJECT_REF_WRITER_MODULES: Readonly<Record<string, readonly string[]>> = {
  'scripts/atomic-units-au2-dam-smoke.ts': [ADMIN_POOL_FIXTURE],
  'scripts/atomic-units-au2-memory-smoke.ts': [ADMIN_POOL_FIXTURE],
  'scripts/atomic-units-au2-shadow-smoke.ts': [ADMIN_POOL_FIXTURE],
  'scripts/tool-broker-m4-lane-smoke.ts': [ADMIN_POOL_FIXTURE],
  'scripts/tool-broker-m4-retrieval-canary.ts': [ADMIN_POOL_FIXTURE],
  'scripts/tool-broker-m4-starvation-smoke.ts': [ADMIN_POOL_FIXTURE],
  'services/BoardMembershipService.ts': [
    'middleware/database-tenant-route-scope.ts',
    'workers/workerJobContext.ts',
  ],
  'services/chat/ChatAtomicUnitSourceRegistrationService.ts': [
    'middleware/database-tenant-route-scope.ts',
    'workers/workerJobContext.ts',
  ],
  'services/prepared-metadata/PreparedMetadataDeterministicService.ts': [
    'middleware/database-tenant-route-scope.ts',
    'workers/workerJobContext.ts',
  ],
  'services/prepared-metadata/PreparedObjectMetadataService.ts': [
    'middleware/database-tenant-route-scope.ts',
    'workers/workerJobContext.ts',
  ],
  'services/prepared-work/KyselyEmailAtomicUnitProviderArtifactRepository.ts': ['workers/workerJobContext.ts'],
  'services/semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository.ts': [
    'workers/workerJobContext.ts',
  ],
  // Wired 2026-08-29 (AU6 object wiki): reached from `routes/object-wiki.ts` through
  // `services/atomic-units/ObjectWikiProjectionRuntime.ts` for the page's per-item
  // `last_revision_id` read; the item-action writer (AU7 lane) lands on the same route family.
  // Every route handler runs inside `runWithDatabaseTenantContext` via the route scope hook.
  'services/semantic-memory/wiki/KyselyObjectWikiRevisionPersistence.ts': [
    'middleware/database-tenant-route-scope.ts',
  ],
  'services/uconnector/UniversalConnectorService.ts': [
    'middleware/database-tenant-route-scope.ts',
    'workers/workerJobContext.ts',
  ],
  '../eval/toolbroker/C0CaseResearchObservationCollector.ts': [ADMIN_POOL_FIXTURE],
  '../eval/toolbroker/M6ForensicBenchmarkHarness.ts': [ADMIN_POOL_FIXTURE],
}

/**
 * Frozen exception list: scripts under `scripts/` that are an object_ref writer or
 * import one directly (<=1 hop) WITHOUT calling `runWithDatabaseTenantContext`
 * themselves. These run admin-pool sessions where the invalidation trigger skips
 * its cascades. The list must not grow; new scripts must establish tenant context.
 */
const SCRIPT_TENANT_CONTEXT_EXCEPTIONS: readonly string[] = [
  // Imports C0CaseResearchObservationCollector; admin-pool eval observation run.
  '../eval/scripts/tool-broker-c0-case-observe.ts',
  // Writes object_ref directly; M4 lane smoke fixture on the admin pool.
  'scripts/tool-broker-m4-lane-smoke.ts',
  // Writes object_ref directly; M4 retrieval canary fixture on the admin pool.
  'scripts/tool-broker-m4-retrieval-canary.ts',
  // Writes object_ref directly; M4 starvation smoke fixture on the admin pool.
  'scripts/tool-broker-m4-starvation-smoke.ts',
  // Imports M6ForensicBenchmarkHarness; admin-pool forensic benchmark run.
  '../eval/scripts/tool-broker-m6-forensic-benchmark.ts',
]

const KYSELY_WRITE_METHODS = new Set(['insertInto', 'updateTable', 'deleteFrom'])
const RAW_SQL_OBJECT_REF_WRITE = /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.)?object_ref\b/i
const TENANT_CONTEXT_CALL = /runWithDatabaseTenantContext\(/
const TENANT_CONTEXT_MENTION = /runWithDatabaseTenantContext/

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'build',
  'dist',
  '.next',
  'coverage',
  'tests',
  // Mirrors `apps/core/tsconfig.src.json:15` (`src/**/__tests__/**`), the repo's own
  // authority on what counts as production source. Anything under a literal
  // `__tests__` directory is excluded from every compiled root there, so it must be
  // excluded here too — a hand-maintained copy of that exclusion, not a new rule.
  '__tests__',
  'fixtures',
  // Migrations run under the migration runner's admin session by definition; the
  // invalidation trigger DDL itself lives there. The tenant-context contract for
  // runtime writers is documented in
  // migrations/20260710_memory_firewall_source_invalidation_v1.ts.
  'migrations',
])

function productionTypeScriptFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    if (SKIPPED_DIRECTORIES.has(name)) return []
    const path = resolve(root, name)
    if (statSync(path).isDirectory()) return productionTypeScriptFiles(path)
    if (!path.endsWith('.ts') || /\.(?:test|spec)\.ts$/.test(path) || path.endsWith('.d.ts')) {
      return []
    }
    return [path]
  })
}

function sourceRelativePath(path: string): string {
  return relative(sourceRoot, path).split(sep).join('/')
}

function parse(relativePath: string, text: string): ts.SourceFile {
  return ts.createSourceFile(relativePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function writesObjectRef(file: ts.SourceFile): boolean {
  let found = false
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isCallExpression(node)) {
      const expression = node.expression
      const name = ts.isPropertyAccessExpression(expression)
        ? expression.name.text
        : ts.isIdentifier(expression)
          ? expression.text
          : undefined
      const firstArgument = node.arguments[0]
      if (
        name !== undefined &&
        KYSELY_WRITE_METHODS.has(name) &&
        firstArgument !== undefined &&
        ts.isStringLiteralLike(firstArgument) &&
        firstArgument.text === 'object_ref'
      ) {
        found = true
        return
      }
    }
    if (
      (ts.isTemplateLiteral(node) || ts.isStringLiteralLike(node)) &&
      RAW_SQL_OBJECT_REF_WRITE.test(node.getText(file))
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function importSpecifiers(file: ts.SourceFile): string[] {
  const specifiers: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return specifiers
}

function resolveRelativeSpecifier(fromRelativePath: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const base = sourceRelativePath(resolve(sourceRoot, fromRelativePath, '..', specifier))
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    try {
      statSync(resolve(sourceRoot, candidate))
      return candidate
    } catch {
      continue
    }
  }
  return null
}

type ScannedModule = {
  relativePath: string
  text: string
  writesObjectRef: boolean
  resolvedImports: string[]
}

function scanProductionModules(): Map<string, ScannedModule> {
  const modules = new Map<string, ScannedModule>()
  for (const path of [...productionTypeScriptFiles(sourceRoot), ...productionTypeScriptFiles(resolve(sourceRoot, '../eval'))]) {
    const relativePath = sourceRelativePath(path)
    const text = readFileSync(path, 'utf8')
    const file = parse(relativePath, text)
    modules.set(relativePath, {
      relativePath,
      text,
      writesObjectRef: writesObjectRef(file),
      resolvedImports: importSpecifiers(file)
        .map((specifier) => resolveRelativeSpecifier(relativePath, specifier))
        .filter((resolved): resolved is string => resolved !== null),
    })
  }
  return modules
}

const scannedModules = scanProductionModules()
const measuredWriters = [...scannedModules.values()]
  .filter((module) => module.writesObjectRef)
  .map((module) => module.relativePath)
  .sort()

describe('object_ref tenant-context boundary (X-1)', () => {
  it('freezes the set of production modules that write object_ref', () => {
    expect(measuredWriters).toEqual(Object.keys(OBJECT_REF_WRITER_MODULES).sort())
  })

  it('anchors every writer to a boundary that establishes canonical tenant context', () => {
    for (const [writer, boundaries] of Object.entries(OBJECT_REF_WRITER_MODULES)) {
      expect(boundaries.length, `${writer} boundary entries`).toBeGreaterThan(0)
      for (const boundary of boundaries) {
        if (boundary === ADMIN_POOL_FIXTURE) {
          expect(
            writer.startsWith('scripts/') || writer.startsWith('../eval/scripts/') || writer.startsWith('../eval/toolbroker/'),
            `${writer} is marked ${ADMIN_POOL_FIXTURE} but lives outside scripts/ and ../eval/toolbroker/`
          ).toBe(true)
          continue
        }
        if (boundary === DORMANT_NOT_WIRED) {
          const importers = [...scannedModules.values()]
            .filter((module) => module.resolvedImports.includes(writer))
            .map((module) => module.relativePath)
          expect(
            importers,
            `${writer} is marked ${DORMANT_NOT_WIRED} but has production importers`
          ).toEqual([])
          continue
        }
        const boundaryText = readFileSync(resolve(sourceRoot, boundary), 'utf8')
        expect(
          TENANT_CONTEXT_CALL.test(boundaryText),
          `${boundary} (boundary for ${writer}) does not call runWithDatabaseTenantContext(`
        ).toBe(true)
      }
    }
  })

  it('keeps scripts touching object_ref writers inside tenant context or on the frozen exception list', () => {
    const writerSet = new Set(Object.keys(OBJECT_REF_WRITER_MODULES))
    const offenders = [...scannedModules.values()]
      .filter((module) => (module.relativePath.startsWith('scripts/') || module.relativePath.startsWith('../eval/scripts/')))
      .filter(
        (module) =>
          module.writesObjectRef ||
          module.resolvedImports.some((imported) => writerSet.has(imported))
      )
      .filter((module) => !TENANT_CONTEXT_MENTION.test(module.text))
      .map((module) => module.relativePath)
      .sort()

    expect(offenders).toEqual([...SCRIPT_TENANT_CONTEXT_EXCEPTIONS].sort())
  })

  it('pins the worker context-free fallthrough and its contract marker', () => {
    const workersPath = resolve(sourceRoot, 'workers/workerJobContext.ts')
    const workersText = readFileSync(workersPath, 'utf8')
    const workersFile = parse('workers/workerJobContext.ts', workersText)

    let workerContextFunctionText: string | undefined
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'runWorkerJobWithTenantContext') {
        workerContextFunctionText = node.getText(workersFile)
        return
      }
      ts.forEachChild(node, visit)
    }
    visit(workersFile)

    expect(
      workerContextFunctionText,
      'workers/workerJobContext.ts no longer declares runWorkerJobWithTenantContext'
    ).toBeDefined()
    // The context-free branch is intentional: jobs without tenant_id run without
    // app.* GUCs, so the object_ref invalidation trigger silently skips cascades
    // for them. The marker comment states the enqueue-side obligation.
    expect(workerContextFunctionText).toMatch(/OBJECT_REF_CONTRACT:/)
    expect(workerContextFunctionText).toMatch(/if \(!tenantId\) \{\s*\n\s*return fn\(\)\s*\n\s*\}/)
  })
})
