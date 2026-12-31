import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { derivePluginInstallationNames } from '../src/installation-names.mjs'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const projectRoot = mkdtempSync(join(tmpdir(), 'sara-plugin-contracts-consumer-'))

const compilerOptions = {
  target: 'ES2020',
  lib: ['ES2020', 'DOM', 'DOM.Iterable'],
  module: 'CommonJS',
  moduleResolution: 'Node10',
  esModuleInterop: true,
  skipLibCheck: true,
  strict: true,
  resolveJsonModule: true,
  isolatedModules: true,
  noEmit: true,
  types: ['node'],
}

const writeConsumerProject = (source: string): void => {
  mkdirSync(join(projectRoot, 'node_modules', '@sara'), { recursive: true })
  symlinkSync(packageRoot, join(projectRoot, 'node_modules', '@sara', 'plugin-contracts'))
  writeFileSync(join(projectRoot, 'consumer.ts'), source)
  writeFileSync(
    join(projectRoot, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions,
        include: ['consumer.ts'],
      },
      null,
      2
    )
  )
}

const readProgram = (): ts.Program => {
  const configPath = join(projectRoot, 'tsconfig.json')
  const config = ts.readConfigFile(configPath, (fileName) => readFileSync(fileName, 'utf8'))
  assert.equal(config.error, undefined, 'consumer tsconfig must parse')
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, projectRoot)
  assert.deepEqual(parsed.errors, [], 'consumer tsconfig must have no parse errors')
  assert.equal(parsed.options.target, ts.ScriptTarget.ES2020)
  assert.deepEqual(parsed.options.lib, ['lib.es2020.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'])
  return ts.createProgram(parsed.fileNames, parsed.options)
}

const diagnostics = (program: ts.Program): readonly ts.Diagnostic[] =>
  ts.getPreEmitDiagnostics(program)

try {
  writeConsumerProject(`
import { strict as assert } from 'node:assert'
import {
  derivePluginInstallationNames,
  PluginMigrationSchema,
  type PluginInstallationNames,
  type PluginMigration,
} from '@sara/plugin-contracts'

const migration: PluginMigration = {
  key: '0001',
  path: 'migrations/0001.sql',
  sha256: 'a'.repeat(64),
  destructive: false,
}

PluginMigrationSchema.parse(migration)

const installationNames: PluginInstallationNames = derivePluginInstallationNames(
  '123e4567-e89b-12d3-a456-426614174000'
)
assert.deepEqual(installationNames, {
  schemaName: 'plugin_i_99fc45c917049bc34175',
  roleName: 'plugin_r_99fc45c917049bc34175',
  ownerRoleName: 'plugin_o_99fc45c917049bc34175',
})
`)
  const positive = diagnostics(readProgram())
  assert.deepEqual(
    positive,
    [],
    'a real ES2020 consumer must compile through the public entrypoint'
  )

  assert.deepEqual(
    derivePluginInstallationNames('123e4567-e89b-12d3-a456-426614174000'),
    {
      schemaName: 'plugin_i_99fc45c917049bc34175',
      roleName: 'plugin_r_99fc45c917049bc34175',
      ownerRoleName: 'plugin_o_99fc45c917049bc34175',
    },
    'the runtime implementation must be available to the package consumer check'
  )

  rmSync(join(projectRoot, 'consumer.ts'))
  writeFileSync(
    join(projectRoot, 'consumer.ts'),
    `import { PluginMigrationNotExported } from '@sara/plugin-contracts'\nvoid PluginMigrationNotExported\n`
  )
  const negative = diagnostics(readProgram())
  assert.ok(negative.length > 0, 'the missing-export probe must fail compilation')
  assert.deepEqual(
    negative.map((diagnostic) => diagnostic.code),
    [2305],
    'the negative probe must fail for the missing public export, not an unrelated diagnostic'
  )
} finally {
  rmSync(projectRoot, { recursive: true, force: true })
}

console.log('PASS: public plugin-contracts consumer compatibility and missing-export probe')

/*
 * PLAT-002.implement: "Reale Consumer-Einstellungen und nicht veröffentlichte Exporte werden
 * geprüft." The probe above uses one synthetic compiler configuration. The checks below use the
 * repository itself:
 *
 * 1. Every workspace that declares @sara/plugin-contracts is a real consumer. Each of its own
 *    tsconfig*.json files (extends resolved) compiles the public entry point with zero
 *    diagnostics, and every name the consumer imports is an export of that entry point.
 * 2. The entry point publishes every source module: each exported name of each non-test module
 *    under src/ is an export of src/index.ts (a name lost to an ambiguous `export *` fails here).
 * 3. Nothing outside this package reaches an unpublished path: no `@sara/plugin-contracts/<sub>`
 *    specifier anywhere, and no relative path into this package except the reviewed allowlist.
 */
const repositoryRoot = resolve(packageRoot, '..', '..')
const PACKAGE_NAME = '@sara/plugin-contracts'
const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u
const toPosix = (path: string): string => path.split(sep).join('/')

// Relative imports into this package that bypass the published entry point, each with its reason.
// A new entry needs the same kind of reason; the check fails on anything not listed here.
const REVIEWED_RELATIVE_PACKAGE_REFERENCES: ReadonlyMap<string, string> = new Map([
  [
    'scripts/plugin-platform/sign-plugin-version.mjs -> packages/plugin-contracts/src/index.ts',
    'the signer loads the entry point of its own checkout via tsx, never a resolved install',
  ],
  [
    'scripts/plugin-platform/sign-plugin-version.test.mjs -> packages/plugin-contracts/src/index.ts',
    'the signer test cross-checks against the same checkout entry point the signer loads',
  ],
  [
    'scripts/db-v1/plugin-installation-storage-template.mjs -> packages/plugin-contracts/src/installation-names.mjs',
    'plain-node script; installation-names.mjs is the runtime source of the published derivePluginInstallationNames export',
  ],
  [
    'scripts/db-v1/plugin-installation-storage-template.test.mjs -> packages/plugin-contracts/src/installation-names.mjs',
    'the template test cross-checks against the same runtime source the template imports',
  ],
])

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>

const discoverConsumers = (): string[] => {
  const consumers: string[] = []
  for (const group of ['apps', 'packages', 'plugins']) {
    const groupDirectory = join(repositoryRoot, group)
    if (!existsSync(groupDirectory)) continue
    for (const entry of readdirSync(groupDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifestPath = join(groupDirectory, entry.name, 'package.json')
      if (!existsSync(manifestPath)) continue
      const manifest = readJson(manifestPath)
      if (manifest.name === PACKAGE_NAME) continue
      const declared = ['dependencies', 'devDependencies', 'peerDependencies'].some(
        (field) =>
          typeof manifest[field] === 'object' &&
          manifest[field] !== null &&
          PACKAGE_NAME in (manifest[field] as Record<string, unknown>)
      )
      if (declared) consumers.push(`${group}/${entry.name}`)
    }
  }
  return consumers.sort()
}

const trackedCodeFiles = (): string[] =>
  execFileSync('git', ['ls-files', '-z'], { cwd: repositoryRoot, encoding: 'utf8' })
    .split('\0')
    .filter((file) => CODE_FILE.test(file))

// Every string literal in the file, from the parse tree: a bare token scan desynchronises on
// template literals and regular expressions and then misses specifiers after them.
const stringLiterals = (source: ts.SourceFile): string[] => {
  const values: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) values.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return values
}

// The script kind (TS, TSX, JS, JSX) follows from the file extension.
const parse = (text: string, file: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false)

const importedNames = (source: ts.SourceFile): { names: Set<string>; bare: boolean } => {
  const names = new Set<string>()
  let bare = false
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === PACKAGE_NAME
    ) {
      bare = true
      const bindings = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause
      if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
        for (const element of bindings.elements) {
          names.add((element.propertyName ?? element.name).text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { names, bare }
}

const exportNamesOf = (checker: ts.TypeChecker, source: ts.SourceFile): Set<string> => {
  const symbol = checker.getSymbolAtLocation(source)
  assert.ok(symbol, `${source.fileName} must be a module`)
  return new Set(checker.getExportsOfModule(symbol).map((exported) => exported.getName()))
}

const formatDiagnostics = (list: readonly ts.Diagnostic[]): string =>
  ts.formatDiagnostics(list, {
    getCanonicalFileName: (fileName) => fileName,
    getCurrentDirectory: () => repositoryRoot,
    getNewLine: () => '\n',
  })

// 2. The entry point publishes every non-test source module.
{
  const sourceDirectory = join(packageRoot, 'src')
  const modules = readdirSync(sourceDirectory)
    .filter((name) => /\.(?:ts|mjs)$/u.test(name) && !/\.test\.ts$/u.test(name))
    .filter((name) => !name.endsWith('.d.mts') && name !== 'index.ts')
    .map((name) => join(sourceDirectory, name))
  assert.ok(modules.length >= 20, 'the source-module inventory must see the contract modules')
  const program = ts.createProgram([join(sourceDirectory, 'index.ts'), ...modules], {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    allowJs: true,
    esModuleInterop: true,
    skipLibCheck: true,
    strict: true,
    noEmit: true,
  })
  const checker = program.getTypeChecker()
  const indexSource = program.getSourceFile(join(sourceDirectory, 'index.ts'))
  assert.ok(indexSource, 'src/index.ts must be part of the export inventory program')
  const published = exportNamesOf(checker, indexSource)
  for (const modulePath of modules) {
    const moduleSource = program.getSourceFile(modulePath)
    assert.ok(moduleSource, `${modulePath} must be part of the export inventory program`)
    const unpublished = [...exportNamesOf(checker, moduleSource)].filter(
      (name) => !published.has(name)
    )
    assert.deepEqual(
      unpublished,
      [],
      `${toPosix(relative(packageRoot, modulePath))} exports names the entry point does not publish`
    )
  }
}

// 3. Nothing outside the package reaches an unpublished path; collect what consumers import.
const consumers = discoverConsumers()
for (const expected of ['apps/core', 'apps/plugin-runner', 'packages/plugin-sdk']) {
  assert.ok(consumers.includes(expected), `${expected} must be discovered as a real consumer`)
}
const consumedNames = new Map<string, Set<string>>(
  consumers.map((consumer) => [consumer, new Set()])
)
const violations: string[] = []
const usedAllowlist = new Set<string>()
const packageDirectory = toPosix(relative(repositoryRoot, packageRoot))

for (const file of trackedCodeFiles()) {
  if (file.startsWith(`${packageDirectory}/`)) continue
  const absolute = join(repositoryRoot, file)
  if (!existsSync(absolute)) continue
  const text = readFileSync(absolute, 'utf8')
  if (!text.includes('plugin-contracts')) continue

  const source = parse(text, file)
  for (const value of stringLiterals(source)) {
    if (value.startsWith(`${PACKAGE_NAME}/`)) {
      violations.push(`${file}: unpublished subpath specifier ${value}`)
      continue
    }
    if (!value.startsWith('./') && !value.startsWith('../')) continue
    const target = toPosix(relative(repositoryRoot, resolve(dirname(absolute), value)))
    if (target !== packageDirectory && !target.startsWith(`${packageDirectory}/`)) continue
    const key = `${file} -> ${target}`
    if (REVIEWED_RELATIVE_PACKAGE_REFERENCES.has(key)) usedAllowlist.add(key)
    else
      violations.push(`${file}: relative path into the package bypasses its entry point: ${value}`)
  }

  const { names, bare } = importedNames(source)
  if (!bare) continue
  const owner = consumers.find((consumer) => file.startsWith(`${consumer}/`))
  if (!owner) {
    violations.push(`${file}: imports ${PACKAGE_NAME} without a workspace that declares it`)
    continue
  }
  for (const name of names) consumedNames.get(owner)?.add(name)
}

assert.deepEqual(violations, [], 'no importer may reach an unpublished plugin-contracts path')
assert.deepEqual(
  [...REVIEWED_RELATIVE_PACKAGE_REFERENCES.keys()].filter((key) => !usedAllowlist.has(key)),
  [],
  'every reviewed relative reference must still exist; remove stale allowlist entries'
)
for (const expected of ['apps/core', 'apps/plugin-runner', 'packages/plugin-sdk']) {
  assert.ok(
    (consumedNames.get(expected)?.size ?? 0) > 0,
    `${expected} must be seen importing named exports from ${PACKAGE_NAME}`
  )
}

// 1. Each real consumer's own compiler settings accept the public entry point.
const consumerProbeRoot = mkdtempSync(join(tmpdir(), 'sara-plugin-contracts-real-consumer-'))
try {
  mkdirSync(join(consumerProbeRoot, 'node_modules', '@sara'), { recursive: true })
  symlinkSync(packageRoot, join(consumerProbeRoot, 'node_modules', '@sara', 'plugin-contracts'))
  const probeImporter = join(consumerProbeRoot, 'probe.ts')
  let checkedConfigurations = 0
  // Parsed sources are shared across the per-configuration programs; only checking is repeated.
  const sourceCache = new Map<string, ts.SourceFile | undefined>()
  // Configurations of one consumer with identical effective options are checked once.
  const seenConfigurations = new Set<string>()

  for (const consumer of consumers) {
    const consumerRoot = join(repositoryRoot, consumer)
    const configurations = readdirSync(consumerRoot).filter((name) =>
      /^tsconfig(?:\.[\w-]+)?\.json$/u.test(name)
    )
    for (const configuration of configurations) {
      const configPath = join(consumerRoot, configuration)
      const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(formatDiagnostics([diagnostic]))
        },
      })
      assert.ok(parsed, `${consumer}/${configuration} must parse`)
      assert.deepEqual(
        parsed.errors.filter((error) => error.code !== 18003),
        []
      )
      // Only emit bookkeeping is neutralised; every type-checking and resolution setting is the
      // consumer's own.
      const options: ts.CompilerOptions = {
        ...parsed.options,
        noEmit: true,
        incremental: false,
        composite: false,
        declaration: false,
        declarationMap: false,
        emitDeclarationOnly: false,
        tsBuildInfoFile: undefined,
        rootDir: undefined,
        outDir: undefined,
      }
      const probePath = join(consumerRoot, '__plugin_contracts_consumer_probe__.ts')
      const probeText = `import * as contracts from '${PACKAGE_NAME}'\nexport type Probe = typeof contracts\n`
      const configurationKey = `${consumer}:${JSON.stringify(
        Object.entries(options)
          .filter(([key]) => key !== 'configFilePath')
          .sort(([left], [right]) => left.localeCompare(right))
      )}`
      if (seenConfigurations.has(configurationKey)) {
        checkedConfigurations += 1
        continue
      }
      seenConfigurations.add(configurationKey)
      const host = ts.createCompilerHost(options, true)
      const readSource = host.getSourceFile.bind(host)
      host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
        if (fileName === probePath) {
          return ts.createSourceFile(fileName, probeText, languageVersion, true)
        }
        const cacheKey = `${fileName}\0${JSON.stringify(languageVersion)}`
        if (!sourceCache.has(cacheKey)) {
          sourceCache.set(cacheKey, readSource(fileName, languageVersion, onError, shouldCreate))
        }
        return sourceCache.get(cacheKey)
      }
      const fileExists = host.fileExists.bind(host)
      host.fileExists = (fileName) => fileName === probePath || fileExists(fileName)
      // Resolve this package from a probe that links THIS tree's package, under the consumer's own
      // module resolution; everything else resolves from the consumer as it would in its build.
      host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions) =>
        literals.map((literal) =>
          ts.resolveModuleName(
            literal.text,
            literal.text === PACKAGE_NAME ? probeImporter : containingFile,
            compilerOptions,
            host,
            undefined,
            redirected
          )
        )
      const program = ts.createProgram({ rootNames: [probePath], options, host })
      const probeDiagnostics = ts.getPreEmitDiagnostics(program)
      assert.equal(
        probeDiagnostics.length,
        0,
        `${consumer}/${configuration} must compile the public entry point:\n${formatDiagnostics(probeDiagnostics)}`
      )
      const probeSource = program.getSourceFile(probePath)
      assert.ok(probeSource, 'the consumer probe must be part of its program')
      const entry = program
        .getSourceFiles()
        .find((source) => toPosix(source.fileName).endsWith(`${packageDirectory}/src/index.ts`))
      assert.ok(
        entry && toPosix(entry.fileName).startsWith(toPosix(packageRoot)),
        `${consumer}/${configuration} must resolve ${PACKAGE_NAME} to this tree's entry point`
      )
      const published = exportNamesOf(program.getTypeChecker(), entry)
      const missing = [...(consumedNames.get(consumer) ?? [])].filter(
        (name) => !published.has(name)
      )
      assert.deepEqual(
        missing,
        [],
        `${consumer} imports names the public entry point does not export under ${configuration}`
      )
      checkedConfigurations += 1
    }
  }
  assert.ok(
    checkedConfigurations >= consumers.length,
    'every consumer must have a checked tsconfig'
  )
  console.log(
    `PASS: ${consumers.length} real consumers (${consumers.join(', ')}), ${checkedConfigurations} of their tsconfig files (${seenConfigurations.size} distinct option sets), entry point publishes every source module, no unpublished import paths`
  )
} finally {
  rmSync(consumerProbeRoot, { recursive: true, force: true })
}
