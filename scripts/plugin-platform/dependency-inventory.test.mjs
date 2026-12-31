import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildInventory,
  checkAdvisories,
  loadAdvisories,
  parseLockfile,
  serializeDeterministic,
  toCycloneDX,
} from './dependency-inventory.mjs'

// A small, hand-written pnpm-lock.yaml (lockfileVersion 9 shape) exercising: a scoped package with
// one production dep that itself has a nested production dep (transitive closure), a devDependency
// that must never appear in the inventory, and a workspace-internal link to a second in-scope
// package.
const FIXTURE_LOCKFILE = `
lockfileVersion: '9.0'

importers:

  packages/leaf:
    dependencies:
      left-pad:
        specifier: ^1.3.0
        version: 1.3.0
    devDependencies:
      only-for-tests:
        specifier: ^1.0.0
        version: 1.0.0

  packages/root:
    dependencies:
      '@sara/leaf':
        specifier: workspace:*
        version: link:../leaf
      outer-dep:
        specifier: ^2.0.0
        version: 2.0.0
    devDependencies:
      dev-only-tool:
        specifier: ^3.0.0
        version: 3.0.0

packages:

  left-pad@1.3.0:
    resolution: {integrity: sha512-XRcglhh3p2lHAu4gFg75i5owZ3/uttIZh11iKj+W2fqc4Iu8OvwIHkDSftaw4gURo0WA2fT2oguwTa4HChLwJw==}

  only-for-tests@1.0.0:
    resolution: {integrity: sha512-E+khHj77+0CZevbDFVbH0sm9g9RfYYBknwBK6dLWSy60vwLI4WFkI/Gl8P8QD7Uur2QMNTdUiPXxeP4Zwq4vgw==}

  outer-dep@2.0.0:
    resolution: {integrity: sha512-8bQuYuDwFdxn3EwEU7IwA7eTZ5xueAMLgXktEJl1b5XYLhuJ/hSIncwtoM/i5XUp66Q0wiET79h5UsP+PfalnA==}

  inner-dep@0.5.0:
    resolution: {integrity: sha512-ceL7k2babVhSDwEdCZE2N8Y4OI5ADKCl6GGzRQJQw8Z+30rOM3MR037MUHfBfCdrHftcB87I270PbwF1YXyTiA==}

  dev-only-tool@3.0.0:
    resolution: {integrity: sha512-6OKlWqFgnXecmgsdxAXQ7lp0VakT06i31rGoM7C1zpKsYGAjWkrwBLRK4QRf7Zm+ts9DkGnqf37To0PjCSz2fA==}

snapshots:

  left-pad@1.3.0: {}

  only-for-tests@1.0.0: {}

  outer-dep@2.0.0:
    dependencies:
      inner-dep: 0.5.0

  inner-dep@0.5.0: {}

  dev-only-tool@3.0.0: {}
`

const SCOPE = [
  { name: '@sara/leaf', importer: 'packages/leaf' },
  { name: '@sara/root', importer: 'packages/root' },
]

const WORKSPACE_PACKAGES = {
  'packages/leaf': { name: '@sara/leaf', version: '1.0.0' },
  'packages/root': { name: '@sara/root', version: '1.0.0' },
}

function fixtureInventory() {
  const lockfile = parseLockfile(FIXTURE_LOCKFILE)
  return buildInventory(lockfile, SCOPE, {
    readWorkspacePackageJson: (importerPath) => WORKSPACE_PACKAGES[importerPath],
  })
}

test('the transitive production closure includes a nested dependency reached through a direct one', () => {
  const inventory = fixtureInventory()
  const names = inventory.external.map((c) => `${c.name}@${c.version}`).sort()
  assert.ok(names.includes('outer-dep@2.0.0'), 'direct dependency of packages/root is present')
  assert.ok(names.includes('inner-dep@0.5.0'), "outer-dep's own production dependency is present")
  const inner = inventory.external.find((c) => c.name === 'inner-dep')
  assert.deepEqual(inner.pulledInBy, ['@sara/root'])
})

test('devDependencies never enter the inventory', () => {
  const inventory = fixtureInventory()
  const names = inventory.external.map((c) => c.name)
  assert.ok(!names.includes('only-for-tests'), 'devDependency of packages/leaf must be excluded')
  assert.ok(!names.includes('dev-only-tool'), 'devDependency of packages/root must be excluded')
})

test('a workspace link is walked into and attributed to the scope that reached it', () => {
  const inventory = fixtureInventory()
  assert.deepEqual(
    inventory.internal.map((c) => `${c.name}@${c.version}`),
    ['@sara/leaf@1.0.0']
  )
  const leaf = inventory.internal.find((c) => c.name === '@sara/leaf')
  assert.deepEqual(leaf.pulledInBy, ['@sara/root'])
  // left-pad reaches the inventory two ways: directly, because @sara/leaf is itself a scope entry
  // in this fixture, and again through @sara/root's workspace link into @sara/leaf. Both are real
  // paths into the trust boundary, so both attributions are expected.
  const leftPad = inventory.external.find((c) => c.name === 'left-pad')
  assert.ok(leftPad, 'left-pad, a prod dep of the linked workspace package, must be present')
  assert.deepEqual(leftPad.pulledInBy, ['@sara/leaf', '@sara/root'])
})

test('building the inventory and serializing it twice produces byte-identical output', () => {
  const lockfile = parseLockfile(FIXTURE_LOCKFILE)
  const build = () => {
    const inventory = buildInventory(lockfile, SCOPE, {
      readWorkspacePackageJson: (importerPath) => WORKSPACE_PACKAGES[importerPath],
    })
    return serializeDeterministic(toCycloneDX(inventory, { lockfileSha256: 'fixture-hash' }))
  }
  assert.equal(build(), build())
})

test('the CycloneDX document carries no timestamp, so determinism does not depend on wall clock', () => {
  const inventory = fixtureInventory()
  const bom = toCycloneDX(inventory)
  assert.equal(bom.metadata.timestamp, undefined)
  assert.equal(bom.bomFormat, 'CycloneDX')
  assert.equal(bom.specVersion, '1.5')
})

test('every external component carries an npm purl and its lockfile integrity hash', () => {
  const inventory = fixtureInventory()
  const bom = toCycloneDX(inventory)
  const outer = bom.components.find((c) => c.name === 'outer-dep')
  assert.equal(outer.purl, 'pkg:npm/outer-dep@2.0.0')
  assert.equal(outer.hashes[0].alg, 'SHA-512')
  assert.equal(outer.hashes[0].content.length, 128)
})

// ---------------------------------------------------------------------------------------------
// Advisory gate
// ---------------------------------------------------------------------------------------------

function inventoryWithOuterDep() {
  return {
    external: [{ name: 'outer-dep', version: '2.0.0', pulledInBy: ['@sara/root'] }],
    internal: [],
  }
}

test('a critical advisory matching an installed version with no disposition fails the gate', () => {
  const advisories = loadAdvisories(
    JSON.stringify({
      advisories: [
        {
          id: 'GHSA-test-critical',
          package: 'outer-dep',
          vulnerableRange: '<3.0.0',
          severity: 'critical',
        },
      ],
    })
  )
  const result = checkAdvisories(inventoryWithOuterDep(), advisories)
  assert.equal(result.ok, false)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0], /GHSA-test-critical/)
})

test('a critical advisory with a recorded disposition passes the gate but is still reported', () => {
  const advisories = loadAdvisories(
    JSON.stringify({
      advisories: [
        {
          id: 'GHSA-test-critical',
          package: 'outer-dep',
          vulnerableRange: '<3.0.0',
          severity: 'critical',
          disposition: 'accepted_residual',
          reason: 'Only reachable from a trusted, non-attacker-controlled input in this scope.',
          reviewer: 'security-reviewer',
          date: '2026-09-25',
        },
      ],
    })
  )
  const result = checkAdvisories(inventoryWithOuterDep(), advisories)
  assert.equal(result.ok, true)
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].disposition, 'accepted_residual')
})

test('an advisory whose range does not match the installed version is informational only', () => {
  const advisories = loadAdvisories(
    JSON.stringify({
      advisories: [
        {
          id: 'GHSA-test-old',
          package: 'outer-dep',
          vulnerableRange: '<1.0.0',
          severity: 'critical',
        },
      ],
    })
  )
  const result = checkAdvisories(inventoryWithOuterDep(), advisories)
  assert.equal(result.ok, true)
  assert.equal(result.findings.length, 0)
})

test('a low/moderate advisory without a disposition does not fail the gate', () => {
  const advisories = loadAdvisories(
    JSON.stringify({
      advisories: [
        { id: 'GHSA-test-low', package: 'outer-dep', vulnerableRange: '<3.0.0', severity: 'low' },
        {
          id: 'GHSA-test-moderate',
          package: 'outer-dep',
          vulnerableRange: '<3.0.0',
          severity: 'moderate',
        },
      ],
    })
  )
  const result = checkAdvisories(inventoryWithOuterDep(), advisories)
  assert.equal(result.ok, true)
  assert.equal(result.findings.length, 2)
})

test('a malformed advisory file fails closed instead of being silently skipped', () => {
  assert.throws(() => loadAdvisories('not json'), /not valid JSON/)
  assert.throws(() => loadAdvisories(JSON.stringify({ nope: [] })), /"advisories" array/)
  assert.throws(() => loadAdvisories(JSON.stringify({ advisories: [{ id: 'x' }] })), /malformed/)
  assert.throws(
    () =>
      loadAdvisories(
        JSON.stringify({
          advisories: [
            { id: 'x', package: 'p', vulnerableRange: 'not-a-range', severity: 'critical' },
          ],
        })
      ),
    /valid semver range/
  )
  assert.throws(
    () =>
      loadAdvisories(
        JSON.stringify({
          advisories: [
            { id: 'x', package: 'p', vulnerableRange: '<1.0.0', severity: 'apocalyptic' },
          ],
        })
      ),
    /severity/
  )
  assert.throws(
    () =>
      loadAdvisories(
        JSON.stringify({
          advisories: [
            {
              id: 'x',
              package: 'p',
              vulnerableRange: '<1.0.0',
              severity: 'critical',
              disposition: 'accepted_residual',
            },
          ],
        })
      ),
    /is required when disposition is set/
  )
})

test('the committed dependency-advisories.json is itself well-formed', async () => {
  const { readFile } = await import('node:fs/promises')
  const { dirname, resolve } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const here = dirname(fileURLToPath(import.meta.url))
  const text = await readFile(resolve(here, 'dependency-advisories.json'), 'utf8')
  // Throws (and fails this test) on any structural problem -- the same fail-closed check the CLI
  // runs before evaluating the real inventory.
  const advisories = loadAdvisories(text)
  assert.ok(Array.isArray(advisories))
})
