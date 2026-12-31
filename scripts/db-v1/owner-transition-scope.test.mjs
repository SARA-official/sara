import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  LOCK_TIMEOUT,
  PSQL_BINDING,
  SOURCE_OWNER,
  TARGET_OWNER,
  TARGET_SCHEMA,
  VERIFY_PINNED_RELATIONS,
  buildScopeQuery,
  buildVerificationQuery,
  literalBinding,
  wrapTransferStatements,
} from './owner-transition-scope.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const verifySql = readFileSync(resolve(repositoryRoot, 'database/schema-v1/verify.sql'), 'utf8')
const cli = readFileSync(resolve(repositoryRoot, 'scripts/db-v1/cli.mjs'), 'utf8')

test('the exclusion list is the set verify.sql pins to the source owner', () => {
  // verify.sql carries an expected_relation VALUES list naming each relation, its relkind, and its
  // expected owner. Deriving the exclusions from that text is what stops the two drifting apart:
  // if someone re-pins a relation there, this test fails rather than a migration failing later.
  const valuesBlock = verifySql.slice(
    verifySql.indexOf('WITH expected_relation('),
    verifySql.indexOf('INTO offender', verifySql.indexOf('WITH expected_relation('))
  )
  assert.notEqual(valuesBlock, '', 'verify.sql must declare an expected_relation VALUES list')

  const pinnedToSourceOwner = [
    ...valuesBlock.matchAll(/\('([a-z0-9_]+)',\s*'[a-z]'::"char",\s*'([a-z_]+)'/gu),
  ]
    .filter(([, , owner]) => owner === SOURCE_OWNER)
    .map(([, relation]) => relation)
    .sort()

  assert.deepEqual(
    pinnedToSourceOwner,
    [...VERIFY_PINNED_RELATIONS].sort(),
    'the transfer exclusions must equal the relations verify.sql pins to the source owner'
  )
  assert.equal(VERIFY_PINNED_RELATIONS.length, 3)
})

test('both bindings carry the two exclusions that were paid for', () => {
  for (const [label, query] of [
    ['psql scope', buildScopeQuery()],
    ['psql verification', buildVerificationQuery()],
    ['literal scope', buildScopeQuery(literalBinding())],
    ['literal verification', buildVerificationQuery(literalBinding())],
  ]) {
    assert.match(query, /and not p\.prosecdef/u, `${label} must exclude SECURITY DEFINER routines`)
    for (const relation of VERIFY_PINNED_RELATIONS) {
      assert.ok(query.includes(`'${relation}'`), `${label} must exclude ${relation}`)
    }
    // One per catalog branch: pg_class, pg_proc, pg_type.
    assert.equal(
      query.match(/d\.deptype = 'e'/gu)?.length,
      3,
      `${label} must exclude extension-owned objects in all three branches`
    )
  }
})

test('the psql binding renders psql variables and the literal binding renders literals', () => {
  const psqlQuery = buildScopeQuery(PSQL_BINDING)
  assert.match(psqlQuery, /n\.nspname = :'schema'/u)
  assert.match(psqlQuery, /c\.relowner = :'source_owner'::regrole/u)

  const literalQuery = buildScopeQuery(literalBinding())
  assert.match(literalQuery, /n\.nspname = 'public'/u)
  assert.match(literalQuery, /c\.relowner = 'postgres'::regrole/u)
  // A `pg` Client has no psql variable syntax; a leaked `:'name'` would be a syntax error at runtime.
  assert.doesNotMatch(literalQuery, /:'[a-z_]+'/u)
})

test('the literal binding refuses anything that is not a bare identifier', () => {
  assert.throws(
    () => literalBinding({ schema: "public'; DROP SCHEMA public CASCADE --" }),
    /OWNER_TRANSITION_INVALID_IDENTIFIER/u
  )
  assert.throws(
    () => literalBinding({ targetOwner: 'Mixed-Case' }),
    /OWNER_TRANSITION_INVALID_IDENTIFIER/u
  )
  assert.deepEqual(literalBinding(), {
    schema: `'${TARGET_SCHEMA}'`,
    sourceOwner: `'${SOURCE_OWNER}'`,
    targetOwner: `'${TARGET_OWNER}'`,
  })
})

test('an empty transfer is a no-op, which is what makes a second run idempotent', () => {
  assert.equal(wrapTransferStatements([]), null)
})

test('a non-empty transfer is one transaction with a lock timeout', () => {
  const sql = wrapTransferStatements(['ALTER TABLE public.a OWNER TO sara_migration_admin;'])
  assert.match(sql, /^BEGIN;\n/u)
  assert.match(sql, new RegExp(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}';`, 'u'))
  assert.match(sql, /COMMIT;$/u)
})

test('the fresh lifecycle transfers ownership after the baseline and before Flyway migrates', () => {
  // The bug this fixes is a sequencing bug, so the sequence is the thing worth pinning. The
  // baseline package is applied inside `fresh`; the transfer must land after it and before
  // `migrateAndVerify`, which is what runs `flyway migrate`.
  const fresh = cli.slice(
    cli.indexOf('const fresh = async (context) => {'),
    cli.indexOf('const adoptV1 = ')
  )
  // Governed Fresh and the Demo first-empty bootstrap share one `completeFresh` closure: the
  // closure pins transfer-before-migrate, and its call sites pin baseline-first on both paths.
  const transfer = fresh.indexOf('await transferBaselineOwnership(context)')
  const migrate = fresh.indexOf('await migrateAndVerify(context)')
  const baselineApply = fresh.lastIndexOf('context.manifest.files.slice(0, 3)')
  const completeCall = fresh.lastIndexOf('await completeFresh()')
  const bootstrapBaseline = fresh.indexOf('baselineFiles: context.manifest.files.slice(0, 3)')
  const bootstrapComplete = fresh.indexOf('complete: completeFresh')

  assert.ok(baselineApply >= 0, 'fresh must apply the pinned baseline package')
  assert.ok(transfer >= 0, 'fresh must transfer baseline ownership')
  assert.ok(migrate >= 0, 'fresh must migrate and verify')
  assert.ok(transfer < migrate, 'the transfer must run before Flyway migrates')
  assert.ok(completeCall > baselineApply, 'the transfer must run after the baseline is applied')
  assert.ok(
    bootstrapBaseline >= 0 && bootstrapComplete > bootstrapBaseline,
    'the demo bootstrap must complete only after its baseline files'
  )

  // It must reuse the shared scope, not a second copy of the queries.
  assert.match(cli, /from '\.\/owner-transition-scope\.mjs'/u)
  assert.doesNotMatch(cli, /and not p\.prosecdef/u)
})
