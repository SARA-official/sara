// Shared cleanup support for every disposable-database proof/test that provisions plugin_i_
// schemas or plugin_[or]_ roles on the Schema V1 test database. `.mjs` twin of
// apps/core/src/plugins/installation/__tests__/plugin-db-test-cleanup.ts -- keep the two in sync;
// see that file for the full rationale.
//
// Roles are cluster-global and survive database recreation between test-db runs. A proof that is
// killed before its own `finally` runs (timeout, SIGKILL, a reclaimed CI runner) leaves its
// plugin_o_/plugin_r_ roles behind forever, because nothing schedules a later sweep. The fix is
// deterministic, suite-scoped naming: the same suite run again computes the exact set of names it
// might have left behind and pre-cleans them before creating anything new, without ever guessing
// at (or sweeping) another lane's names.

import { createHash } from 'node:crypto'

import { derivePluginInstallationNames } from '../../packages/plugin-contracts/src/installation-names.mjs'

const quoteIdentifier = (value) => `"${value.replaceAll('"', '""')}"`

const SUITE_DOMAIN_SEPARATOR = 'sara.test.plugin-db-cleanup.v1:'

/**
 * Deterministic, suite-scoped installation id -- same (suiteKey, ordinal) always derives the same
 * canonical UUID, and therefore the same plugin_i_/plugin_r_/plugin_o_ names, on every run.
 * @param {string} suiteKey
 * @param {number} ordinal
 * @returns {string}
 */
export const deterministicInstallationId = (suiteKey, ordinal) => {
  if (!Number.isInteger(ordinal) || ordinal < 0) {
    throw new RangeError('deterministicInstallationId: ordinal must be a non-negative integer')
  }
  const digest = createHash('sha256')
    .update(`${SUITE_DOMAIN_SEPARATOR}${suiteKey}:${ordinal}`, 'utf8')
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  // RFC 4122 4.1.3/4.1.4 (see the .ts twin for the full rationale): force a valid version/variant
  // nibble so strict UUID validators (zod's `z.string().uuid()`) accept this id.
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * The suite's full reserved pool of deterministic installation ids, in ordinal order.
 * @param {string} suiteKey
 * @param {number} reserved
 * @returns {string[]}
 */
export const reservedInstallationIds = (suiteKey, reserved) =>
  Array.from({ length: reserved }, (_unused, ordinal) =>
    deterministicInstallationId(suiteKey, ordinal)
  )

/**
 * A suite calls `next()` once per installation it creates, in place of `randomUUID()`.
 * `reserved` must cover every installation the suite creates in one run, with headroom;
 * exhausting it throws rather than silently falling back to a non-deterministic id.
 * @param {string} suiteKey
 * @param {number} reserved
 */
export const createInstallationIdFactory = (suiteKey, reserved) => {
  const pool = reservedInstallationIds(suiteKey, reserved)
  const issued = []
  let cursor = 0
  return {
    next() {
      if (cursor >= pool.length) {
        throw new Error(
          `plugin-db-test-cleanup: suite "${suiteKey}" exhausted its ${reserved} reserved ` +
            'deterministic installation ids -- raise the `reserved` count for this suite'
        )
      }
      const id = pool[cursor]
      cursor += 1
      issued.push(id)
      return id
    },
    issued,
  }
}

/** Drop one installation's schema and both roles. Ignores "does not exist". */
const dropInstallationObjects = async (client, names) => {
  await client
    .query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(names.schemaName)} CASCADE`)
    .catch(() => undefined)
  for (const roleName of [names.roleName, names.ownerRoleName]) {
    const exists = await client.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [
      roleName,
    ])
    if ((exists.rowCount ?? 0) === 0) continue
    await client.query(`DROP OWNED BY ${quoteIdentifier(roleName)} CASCADE`).catch(() => undefined)
    await client.query(`DROP ROLE ${quoteIdentifier(roleName)}`).catch(() => undefined)
  }
}

/**
 * Drop every schema/role this suite's deterministic reservation could hold, across its whole
 * `reserved` range, then return whichever of this suite's own role names still exist (should
 * always be empty). Call once in setup (pre-clean, self-healing a prior interrupted run) and once
 * in the `finally` block (this run's own cleanup) -- and assert the `finally`-block result is
 * empty; a non-empty result means a drop failed and must fail the proof, not just be logged.
 * @param {{query: Function}} client
 * @param {string} suiteKey
 * @param {number} reserved
 * @returns {Promise<string[]>}
 */
export const sweepPluginObjects = async (client, suiteKey, reserved) => {
  const ids = reservedInstallationIds(suiteKey, reserved)
  for (const installationId of ids) {
    await dropInstallationObjects(client, derivePluginInstallationNames(installationId))
  }
  const names = ids.flatMap((installationId) => {
    const derived = derivePluginInstallationNames(installationId)
    return [derived.roleName, derived.ownerRoleName]
  })
  const leftovers = await client.query(
    'SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY 1',
    [names]
  )
  return leftovers.rows.map((row) => row.rolname)
}
