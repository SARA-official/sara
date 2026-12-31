import { createHash } from 'node:crypto'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'

/**
 * Shared cleanup support for every integration test/proof that provisions plugin_i_ schemas or
 * plugin_[or]_ roles on the disposable Schema V1 test database.
 *
 * Roles are cluster-global and survive database recreation between test-db runs (schemas do not
 * -- CREATE DATABASE from the baseline template wipes them, but roles live in pg_authid, outside
 * any one database). A suite that provisions plugin_o_/plugin_r_ roles and is then killed --
 * timeout, SIGKILL, an assertion elsewhere in the same process, a CI runner reclaimed mid-test --
 * never reaches its own afterAll, and the roles it created are permanent until something else
 * notices and drops them. `schema-v1-semantic-inventory.mjs` is that something else: it scans
 * every plugin_i_/plugin_r_/plugin_o_ name on the cluster and reports a violation for any that has
 * no matching `plugin_installation` row ("expected one control-plane binding, observed 0"),
 * because the control-plane row that named it lived only in the recreated database.
 *
 * The fix here is not "clean up harder" -- every consuming suite already tried to. It is
 * "clean up from a position that survives being killed": every name this module ever creates is
 * *deterministic*, derived only from a suite key and an ordinal, so the exact same suite run
 * again -- even after being interrupted last time -- can compute the full set of names it might
 * have left behind and pre-clean them before creating anything new, without ever having to guess
 * at (or sweep) another lane's names.
 */

export interface QueryableClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rowCount: number | null; rows: any[] }>
}

interface ProvisionedNames {
  readonly schemaName: string
  readonly roleName: string
  readonly ownerRoleName: string
}

const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`

const SUITE_DOMAIN_SEPARATOR = 'sara.test.plugin-db-cleanup.v1:'

/**
 * Deterministic, suite-scoped installation id. The same (suiteKey, ordinal) pair always derives
 * the same canonical UUID -- and therefore, through `derivePluginInstallationNames`, the same
 * plugin_i_/plugin_r_/plugin_o_ names -- on every run of this suite. That determinism is what
 * makes pre-cleaning "this suite's own leftovers" safe: the name space is anchored to the suite
 * key, so it can never collide with (and therefore never touches) another lane's random
 * installation ids.
 */
export const deterministicInstallationId = (suiteKey: string, ordinal: number): string => {
  if (!Number.isInteger(ordinal) || ordinal < 0) {
    throw new RangeError('deterministicInstallationId: ordinal must be a non-negative integer')
  }
  const digest = createHash('sha256')
    .update(`${SUITE_DOMAIN_SEPARATOR}${suiteKey}:${ordinal}`, 'utf8')
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  // RFC 4122 4.1.3/4.1.4: force the version nibble to 5 (name-based -- the closest honest fit for
  // a deterministic hash-derived id, even though the hash here is SHA-256 rather than SHA-1) and
  // the variant nibble to 10xx. Without this, the raw hash bytes almost never land on a version/
  // variant combination a strict UUID validator accepts -- zod's `z.string().uuid()` (used by
  // `effective-grants.ts` and elsewhere) rejects them outright, which is not a "not a real UUID
  // in production" edge case: it fails every caller that validates the id, not just ones that
  // format it.
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** The suite's full reserved pool of deterministic installation ids, in ordinal order. */
export const reservedInstallationIds = (suiteKey: string, reserved: number): string[] =>
  Array.from({ length: reserved }, (_unused, ordinal) =>
    deterministicInstallationId(suiteKey, ordinal)
  )

export interface InstallationIdFactory {
  /** The next deterministic installation id this suite has not yet issued. */
  next(): string
  /** Every id issued so far, in issue order. */
  readonly issued: readonly string[]
}

/**
 * A suite calls `next()` once per installation it creates, in place of `randomUUID()`. Every id
 * comes from the suite's own deterministic, ordinal-indexed reservation, so a later pre-clean
 * (or this run's own final cleanup) can compute the full name set without tracking anything.
 *
 * `reserved` must cover every installation the suite creates across every test in the file, with
 * headroom for tests added later; exhausting it is a loud failure (raise the reservation), not a
 * silent fallback to a non-deterministic id.
 */
export const createInstallationIdFactory = (
  suiteKey: string,
  reserved: number
): InstallationIdFactory => {
  const pool = reservedInstallationIds(suiteKey, reserved)
  const issued: string[] = []
  let cursor = 0
  return {
    next(): string {
      if (cursor >= pool.length) {
        throw new Error(
          `plugin-db-test-cleanup: suite "${suiteKey}" exhausted its ${reserved} reserved ` +
            'deterministic installation ids -- raise the `reserved` count for this suite'
        )
      }
      const id = pool[cursor]!
      cursor += 1
      issued.push(id)
      return id
    },
    issued,
  }
}

/** Drop one installation's schema and both roles. Ignores "does not exist" (42P01/42704). */
const dropInstallationObjects = async (
  client: QueryableClient,
  names: ProvisionedNames
): Promise<void> => {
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
 * `reserved` range (not just what this run tracked issuing), then return whichever of this
 * suite's own role names still exist -- which should always be empty.
 *
 * Sweeping the full reserved range rather than only "what this run created" is deliberate: it is
 * exactly what lets a run recover a previous, interrupted run's leftovers by suite key alone, with
 * no shared state between the two runs beyond the key itself. Every drop is IF EXISTS / caught, so
 * sweeping ids nothing ever provisioned is a no-op, not an error.
 *
 * Call this twice per suite: once in `beforeAll`, before provisioning anything (pre-clean, self-
 * healing a prior interrupted run), and once in `afterAll` (this run's own cleanup). Assert the
 * returned array is empty after the `afterAll` call -- a non-empty result means a drop failed
 * (e.g. an unexpected dependency) and must fail the suite, not be logged and ignored.
 */
export const sweepPluginObjects = async (
  client: QueryableClient,
  suiteKey: string,
  reserved: number
): Promise<string[]> => {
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
  return leftovers.rows.map((row: { rolname: string }) => row.rolname)
}
