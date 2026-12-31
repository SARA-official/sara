// Reproducible dependency/SBOM inventory and offline vulnerability gate for the plugin trust
// boundary (SEC-701). Scope is deliberately narrow: the packages that carry plugin-runner
// authority, not all of `apps/core`. See docs/progress/plugin-system/sec-701-dependency-inventory-2026-09-25.md.
//
// Everything here is dependency-free by policy (this repository's `node_modules` is a symlink
// into a shared checkout; `pnpm install` through it corrupts the shared store). The two non-builtin
// modules used below -- `yaml` and `semver` -- are declared as root devDependencies in the ROOT
// package.json, so both resolve as ordinary bare specifiers from this file. Root scripts may only
// import packages the root package.json declares; never reach into pnpm's virtual store by path.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import semver from 'semver'
import { parse as parseYaml } from 'yaml'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * The plugin trust-boundary packages this gate inventories, and how each maps onto the pnpm
 * workspace. `apps/core` is intentionally not a full workspace scope here: SEC-701 asks for the
 * plugin runner-host surface, not all of Core, so its entry is restricted to the exact external
 * packages that `apps/core/src/plugins/runner-host/**` and
 * `apps/core/src/routes/plugins-runner-host.ts` import directly (verified by hand 2026-09-25):
 * `zod` (runtime) and `fastify` (type-only, but still a real installed dependency of the host).
 * Everything those files reach beyond that -- `../middleware/auth`, the rest of `apps/core` -- is
 * out of scope by the same instruction that put this entry here at all.
 */
export const SCOPE_PACKAGES = [
  { name: '@sara/plugin-contracts', importer: 'packages/plugin-contracts' },
  { name: '@sara/plugin-sdk', importer: 'packages/plugin-sdk' },
  { name: '@sara/plugin-runner', importer: 'apps/plugin-runner' },
  { name: '@sara/dev-control', importer: 'plugins/dev-control' },
  {
    name: '@sara/core (plugin-runner-host)',
    importer: 'apps/core',
    onlyDirectDependencies: ['zod', 'fastify'],
  },
]

const VALID_SEVERITIES = new Set(['critical', 'high', 'moderate', 'low'])
const VALID_DISPOSITIONS = new Set(['fixed', 'not_affected', 'accepted_residual'])
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u

export function parseLockfile(lockfileText) {
  const doc = parseYaml(lockfileText)
  if (!doc || typeof doc !== 'object') throw new Error('pnpm-lock.yaml did not parse to an object')
  return {
    importers: doc.importers ?? {},
    packages: doc.packages ?? {},
    snapshots: doc.snapshots ?? {},
  }
}

/** Direct production ("dependencies", never "devDependencies") deps of one workspace importer. */
export function getImporterProdDependencies(lockfile, importerPath, onlyNames) {
  const importer = lockfile.importers[importerPath]
  if (!importer) {
    throw new Error(`pnpm-lock.yaml has no importer entry for "${importerPath}"`)
  }
  const deps = importer.dependencies ?? {}
  const names = onlyNames ?? Object.keys(deps)
  const out = new Map()
  for (const name of names) {
    const entry = deps[name]
    if (!entry) {
      throw new Error(
        `"${importerPath}" has no production dependency "${name}" in pnpm-lock.yaml (expected by SCOPE_PACKAGES)`
      )
    }
    out.set(name, String(entry.version))
  }
  return out
}

function resolveLinkPath(importerPath, versionField) {
  const target = versionField.slice('link:'.length)
  return posix.normalize(posix.join(importerPath, target))
}

function bareVersion(versionField) {
  const paren = versionField.indexOf('(')
  return paren === -1 ? versionField : versionField.slice(0, paren)
}

function readWorkspacePackageJsonDefault(repoRoot) {
  return (importerPath) => {
    const raw = readFileSync(join(repoRoot, importerPath, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw)
    return { name: pkg.name, version: pkg.version }
  }
}

const HASH_ALG_LABELS = { sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1' }

function integrityFor(lockfile, name, version) {
  const entry = lockfile.packages[`${name}@${version}`]
  const integrity = entry?.resolution?.integrity
  if (!integrity) return null
  const dash = integrity.indexOf('-')
  if (dash === -1) return null
  const alg = integrity.slice(0, dash)
  const b64 = integrity.slice(dash + 1)
  const label = HASH_ALG_LABELS[alg]
  if (!label) return null
  return { alg: label, hex: Buffer.from(b64, 'base64').toString('hex') }
}

/**
 * Walks the resolved, production-only dependency closure for every entry in `scopeDefinitions` and
 * returns the merged inventory: external npm packages (with lockfile integrity) plus internal
 * `@sara/*` workspace packages pulled in along the way (no integrity -- they are not registry
 * artifacts). `readWorkspacePackageJson` is injectable so tests can exercise workspace-link
 * traversal without touching the filesystem.
 */
export function buildInventory(lockfile, scopeDefinitions, options = {}) {
  const readWorkspacePackageJson =
    options.readWorkspacePackageJson ??
    (options.repoRoot ? readWorkspacePackageJsonDefault(options.repoRoot) : null)

  const external = new Map() // "name@version" -> { name, version, pulledInBy: Set }
  const internal = new Map() // "name@version" -> { name, version, pulledInBy: Set }
  const visitedSnapshots = new Set()
  const warnings = []

  function addExternal(name, version, scopeName) {
    const id = `${name}@${version}`
    let component = external.get(id)
    if (!component) {
      component = { name, version, pulledInBy: new Set() }
      external.set(id, component)
    }
    component.pulledInBy.add(scopeName)
    return id
  }

  function addInternal(name, version, scopeName) {
    const id = `${name}@${version}`
    let component = internal.get(id)
    if (!component) {
      component = { name, version, pulledInBy: new Set() }
      internal.set(id, component)
    }
    component.pulledInBy.add(scopeName)
    return id
  }

  function walk(name, versionField, scopeName, importerPath) {
    if (versionField.startsWith('link:')) {
      if (!readWorkspacePackageJson) {
        throw new Error(
          `"${scopeName}" reaches a workspace link ("${name}") but no readWorkspacePackageJson/repoRoot was provided`
        )
      }
      const targetPath = resolveLinkPath(importerPath, versionField)
      const { name: linkedName, version: linkedVersion } = readWorkspacePackageJson(targetPath)
      addInternal(linkedName, linkedVersion, scopeName)
      const deps = getImporterProdDependencies(lockfile, targetPath)
      for (const [depName, depVersion] of [...deps.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        walk(depName, depVersion, scopeName, targetPath)
      }
      return
    }

    const version = bareVersion(versionField)
    addExternal(name, version, scopeName)

    const snapshotKey = `${name}@${versionField}`
    if (visitedSnapshots.has(snapshotKey)) return
    visitedSnapshots.add(snapshotKey)

    const snapshot = lockfile.snapshots[snapshotKey]
    if (!snapshot) {
      warnings.push(
        `No snapshot entry for "${snapshotKey}" (pulled in by ${scopeName}); its own transitive deps were not walked.`
      )
      return
    }
    const deeper = { ...(snapshot.dependencies ?? {}), ...(snapshot.optionalDependencies ?? {}) }
    for (const [depName, depVersion] of Object.entries(deeper).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      walk(depName, String(depVersion), scopeName, importerPath)
    }
  }

  for (const scope of scopeDefinitions) {
    const deps = getImporterProdDependencies(lockfile, scope.importer, scope.onlyDirectDependencies)
    for (const [depName, depVersion] of [...deps.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      walk(depName, depVersion, scope.name, scope.importer)
    }
  }

  return {
    external: [...external.values()]
      .map((c) => ({
        ...c,
        integrity: integrityFor(lockfile, c.name, c.version),
        pulledInBy: [...c.pulledInBy].sort(),
      }))
      .sort((a, b) =>
        a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)
      ),
    internal: [...internal.values()]
      .map((c) => ({ ...c, pulledInBy: [...c.pulledInBy].sort() }))
      .sort((a, b) =>
        a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)
      ),
    warnings: warnings.sort(),
  }
}

function toPurl(name, version) {
  const encodedVersion = encodeURIComponent(version)
  if (name.startsWith('@')) {
    const slash = name.indexOf('/')
    return `pkg:npm/${encodeURIComponent(name.slice(0, slash))}/${encodeURIComponent(name.slice(slash + 1))}@${encodedVersion}`
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodedVersion}`
}

export function toCycloneDX(inventory, meta = {}) {
  const components = [
    ...inventory.external.map((c) => {
      const properties = c.pulledInBy.map((scope) => ({ name: 'sara:pulledInBy', value: scope }))
      const component = {
        type: 'library',
        name: c.name,
        version: c.version,
        purl: toPurl(c.name, c.version),
        properties,
      }
      if (c.integrity) component.hashes = [{ alg: c.integrity.alg, content: c.integrity.hex }]
      return component
    }),
    ...inventory.internal.map((c) => ({
      type: 'library',
      name: c.name,
      version: c.version,
      purl: toPurl(c.name, c.version),
      properties: [
        { name: 'sara:internal', value: 'true' },
        ...c.pulledInBy.map((scope) => ({ name: 'sara:pulledInBy', value: scope })),
      ],
    })),
  ].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name)
  )

  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      component: {
        type: 'application',
        name: 'sara-plugin-trust-boundary',
        version: '0.1.0',
      },
      properties: [
        ...(meta.lockfileSha256
          ? [{ name: 'sara:lockfileSha256', value: meta.lockfileSha256 }]
          : []),
        { name: 'sara:scope', value: SCOPE_PACKAGES.map((s) => s.name).join(', ') },
      ],
    },
    components,
  }
  return bom
}

/**
 * Deterministic JSON serialization: object keys sorted recursively, arrays left in the order the
 * caller already sorted them in, 2-space indent, trailing newline. No timestamps anywhere in the
 * document -- CycloneDX's `metadata.timestamp` is optional and is deliberately omitted so re-runs
 * against the same lockfile are byte-identical.
 */
export function serializeDeterministic(value) {
  const sortKeys = (input) => {
    if (Array.isArray(input)) return input.map(sortKeys)
    if (input && typeof input === 'object') {
      const out = {}
      for (const key of Object.keys(input).sort()) out[key] = sortKeys(input[key])
      return out
    }
    return input
  }
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex')
}

// ---------------------------------------------------------------------------------------------
// Offline vulnerability gate
// ---------------------------------------------------------------------------------------------

function assertValidAdvisory(advisory, index, errors) {
  const where = `advisories[${index}]`
  const required = ['id', 'package', 'vulnerableRange', 'severity']
  for (const field of required) {
    if (typeof advisory?.[field] !== 'string' || advisory[field].length === 0) {
      errors.push(`${where}.${field} must be a non-empty string`)
    }
  }
  if (typeof advisory?.severity === 'string' && !VALID_SEVERITIES.has(advisory.severity)) {
    errors.push(
      `${where}.severity "${advisory.severity}" is not one of ${[...VALID_SEVERITIES].join(', ')}`
    )
  }
  if (
    typeof advisory?.vulnerableRange === 'string' &&
    !semver.validRange(advisory.vulnerableRange)
  ) {
    errors.push(
      `${where}.vulnerableRange "${advisory.vulnerableRange}" is not a valid semver range`
    )
  }
  if (advisory?.disposition !== undefined) {
    if (!VALID_DISPOSITIONS.has(advisory.disposition)) {
      errors.push(
        `${where}.disposition "${advisory.disposition}" is not one of ${[...VALID_DISPOSITIONS].join(', ')}`
      )
    }
    for (const field of ['reason', 'reviewer', 'date']) {
      if (typeof advisory[field] !== 'string' || advisory[field].length === 0) {
        errors.push(`${where}.${field} is required when disposition is set`)
      }
    }
    if (typeof advisory.date === 'string' && !DATE_RE.test(advisory.date)) {
      errors.push(`${where}.date "${advisory.date}" must be YYYY-MM-DD`)
    }
  }
}

/** Fails closed: any structural problem in the advisories file is an error, never a silent skip. */
export function loadAdvisories(advisoriesText) {
  let doc
  try {
    doc = JSON.parse(advisoriesText)
  } catch (error) {
    throw new Error(`dependency-advisories.json is not valid JSON: ${error.message}`)
  }
  if (!doc || !Array.isArray(doc.advisories)) {
    throw new Error('dependency-advisories.json must have an "advisories" array')
  }
  const errors = []
  doc.advisories.forEach((advisory, index) => assertValidAdvisory(advisory, index, errors))
  if (errors.length > 0) {
    throw new Error(
      `dependency-advisories.json is malformed:\n${errors.map((e) => `  - ${e}`).join('\n')}`
    )
  }
  return doc.advisories
}

/**
 * Evaluates the inventory's external components against the advisory file. A critical/high
 * advisory that matches an installed version and carries no (or an invalid) disposition fails the
 * gate. A match with a disposition (`fixed`, `not_affected`, or `accepted_residual`, each with a
 * reason/reviewer/date -- already enforced by loadAdvisories) is reported but does not fail.
 * Advisories that match no installed version are informational only.
 */
export function checkAdvisories(inventory, advisories) {
  const findings = []
  const failures = []
  for (const advisory of advisories) {
    const matches = inventory.external.filter(
      (c) => c.name === advisory.package && semver.satisfies(c.version, advisory.vulnerableRange)
    )
    for (const component of matches) {
      const finding = {
        id: advisory.id,
        package: component.name,
        version: component.version,
        severity: advisory.severity,
        disposition: advisory.disposition ?? null,
        pulledInBy: component.pulledInBy,
      }
      findings.push(finding)
      const isHighImpact = advisory.severity === 'critical' || advisory.severity === 'high'
      if (isHighImpact && !advisory.disposition) {
        failures.push(
          `${advisory.id} (${advisory.severity}) matches ${component.name}@${component.version}, pulled in by ${component.pulledInBy.join(', ')}, and has no disposition in dependency-advisories.json`
        )
      }
    }
  }
  return { ok: failures.length === 0, findings, failures }
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

// `pnpm audit` has no `--filter`/workspace-scoping option (recursive mode rejects it outright), so
// this runs against the whole workspace's production graph -- still read-only, nothing installed or
// written -- and the caller cross-references the result against this gate's own scoped inventory.
async function runOnlineAudit(repoRoot) {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  try {
    const { stdout } = await run('pnpm', ['audit', '--prod', '--json'], {
      cwd: repoRoot,
      maxBuffer: 1024 * 1024 * 32,
    })
    return { ok: true, raw: stdout }
  } catch (error) {
    // `pnpm audit` exits non-zero when it finds advisories; stdout still carries the JSON report.
    if (error?.stdout) return { ok: true, raw: error.stdout, auditExitNonZero: true }
    return { ok: false, error: error?.message ?? String(error) }
  }
}

async function main() {
  const repoRoot = resolve(here, '../..')
  const online = process.argv.includes('--online')

  const lockfileText = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8')
  const lockfile = parseLockfile(lockfileText)
  const inventory = buildInventory(lockfile, SCOPE_PACKAGES, { repoRoot })
  const sbom = toCycloneDX(inventory, { lockfileSha256: sha256Hex(lockfileText) })
  const serialized = serializeDeterministic(sbom)

  process.stdout.write(
    `Plugin trust-boundary dependency inventory: ${inventory.external.length} external package(s), ${inventory.internal.length} internal @sara/* package(s), across ${SCOPE_PACKAGES.length} scope entries.\n`
  )
  for (const scope of SCOPE_PACKAGES) {
    const count = inventory.external.filter((c) => c.pulledInBy.includes(scope.name)).length
    process.stdout.write(`  ${scope.name}: ${count} external package(s)\n`)
  }
  if (inventory.warnings.length > 0) {
    process.stdout.write(`Warnings:\n${inventory.warnings.map((w) => `  - ${w}`).join('\n')}\n`)
  }

  const outPath = process.argv.includes('--out')
    ? process.argv[process.argv.indexOf('--out') + 1]
    : null
  if (outPath) {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(resolve(repoRoot, outPath), serialized)
    process.stdout.write(`SBOM written to ${outPath}\n`)
  } else if (process.argv.includes('--print-sbom')) {
    process.stdout.write(serialized)
  }

  const advisoriesPath = join(here, 'dependency-advisories.json')
  const advisoriesText = readFileSync(advisoriesPath, 'utf8')
  let result
  try {
    const advisories = loadAdvisories(advisoriesText)
    result = checkAdvisories(inventory, advisories)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
    return
  }

  if (result.findings.length > 0) {
    process.stdout.write(`Advisory matches (${result.findings.length}):\n`)
    for (const finding of result.findings) {
      process.stdout.write(
        `  ${finding.id} [${finding.severity}] ${finding.package}@${finding.version} -> disposition: ${finding.disposition ?? 'UNDISPOSED'}\n`
      )
    }
  } else {
    process.stdout.write('No advisory matches against the current inventory.\n')
  }

  if (online) {
    process.stdout.write('Running `pnpm audit --prod --json` (online, read-only)...\n')
    const audit = await runOnlineAudit(repoRoot)
    if (!audit.ok) {
      process.stdout.write(`  online audit did not complete: ${audit.error}\n`)
    } else {
      try {
        const parsed = JSON.parse(audit.raw)
        const advisories = Object.values(parsed.advisories ?? {})
        const inScope = advisories.filter((a) =>
          inventory.external.some(
            (c) => c.name === a.module_name && c.version === a.findings?.[0]?.version
          )
        )
        process.stdout.write(
          `  pnpm audit (workspace-wide) reported ${advisories.length} advisory group(s); ${inScope.length} touch a package in this gate's scope.\n`
        )
        for (const a of inScope) {
          const knownInFile = (await import('node:fs')).existsSync(advisoriesPath)
            ? loadAdvisories(readFileSync(advisoriesPath, 'utf8')).some(
                (k) => k.id === (a.github_advisory_id ?? a.id)
              )
            : false
          process.stdout.write(
            `    ${a.module_name}@${a.findings?.[0]?.version ?? '?'} [${a.severity}] ${a.title ?? ''} -- ${knownInFile ? 'already in dependency-advisories.json' : 'NOT YET in dependency-advisories.json'}\n`
          )
        }
      } catch {
        process.stdout.write('  pnpm audit produced non-JSON output; see above.\n')
      }
    }
  }

  if (!result.ok) {
    process.stderr.write(
      `\nUndisposed critical/high advisories:\n${result.failures.map((f) => `  - ${f}`).join('\n')}\n`
    )
    process.exitCode = 1
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
    )
    process.exitCode = 1
  })
}
