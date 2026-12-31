/**
 * Rehearsal for database/forward/migrations/20260815000000_heartbeat_enrich_claim_failed_retry_v1.sql.
 *
 * The enrich lane discovers `ai_processing_state='pending'` OR (`'failed'` AND
 * `enrich_next_retry_at <= now()`) (apps/core/src/heartbeat/lanes/emailEnrichLane.ts), while the
 * committed `heartbeat_claim_enrich_lease` claims only `'pending'`. Failed-retry-due rows are
 * therefore discovered forever, never claimed, and starve fresh mail out of the bounded discovery
 * window (docs/email-inbound/findings/execution-model.md, risk 5).
 *
 * Honest scope of this rehearsal: the managed isolated harness applies only the committed schema
 * snapshot (scripts/test-db/schema/public-schema.sql) and does not replay pending forward
 * migrations. This test therefore proves the defect against the snapshot function first, applies
 * the forward migration file itself, and re-proves the same cases. Without the pre-state
 * assertions a passing post-state would not distinguish "the migration works" from "the snapshot
 * was already correct".
 *
 * Applying role: CREATE OR REPLACE requires ownership of the function. The role that owns it
 * differs by harness mode (schema-snapshot restore leaves it on the restoring administrator;
 * `--mode baseline` runs database/baseline/sql/20-security-bootstrap.sql, which transitions every
 * public function to sara_migration_admin). The test reads the owner from the catalog and applies
 * as that role, and records which role it used.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const repositoryRoot = resolve(process.cwd(), '../..')
const migrationPath = resolve(
  repositoryRoot,
  'database/forward/migrations/20260815000000_heartbeat_enrich_claim_failed_retry_v1.sql'
)
const claimFunctionSignature = 'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'

if (
  process.env.SARA_TEST_DATABASE_IDENTITY !== 'sara-local-postgres-test-v1' ||
  !process.env.TEST_DATABASE_URL
) {
  throw new Error('Enrich claim migration rehearsal requires the managed isolated test database')
}

const tenantId = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1'
const userId = 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2'
const accountId = 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3'

/** Each case owns a message id, so one fixture serves both the pre- and post-migration phase. */
const messages = {
  pending: 'aaaa0001-0000-4000-8000-000000000001',
  failedDue: 'aaaa0002-0000-4000-8000-000000000002',
  failedFuture: 'aaaa0003-0000-4000-8000-000000000003',
  failedNullRetry: 'aaaa0004-0000-4000-8000-000000000004',
  exclusivity: 'aaaa0005-0000-4000-8000-000000000005',
  spamNotDone: 'aaaa0006-0000-4000-8000-000000000006',
} as const

type ClaimResult = { claimed: boolean; lease_until?: string; reason?: string }
type FunctionIdentity = { oid: number; owner: string; acl: string | null }

let client: pg.Client

async function claim(messageId: string, workerId: string): Promise<ClaimResult> {
  const result = await client.query<{ result: ClaimResult }>(
    `SELECT public.heartbeat_claim_enrich_lease($1::uuid, $2::uuid, $3::text, 300) AS result`,
    [tenantId, messageId, workerId]
  )
  return result.rows[0].result
}

async function readFunctionIdentity(): Promise<FunctionIdentity> {
  const result = await client.query<FunctionIdentity>(
    `SELECT p.oid::int AS oid,
            pg_catalog.pg_get_userbyid(p.proowner) AS owner,
            p.proacl::text AS acl
       FROM pg_catalog.pg_proc p
      WHERE p.oid = to_regprocedure($1::text)`,
    [claimFunctionSignature]
  )
  return result.rows[0]
}

/** Reset every fixture row to the exact pre-claim state each case expects. */
async function resetFixtureStates(): Promise<void> {
  await client.query(
    `UPDATE public.email_message
        SET ai_processing_state =
              CASE WHEN id = $2::uuid THEN 'pending'::public.ai_processing_state_enum
                   ELSE 'failed'::public.ai_processing_state_enum END,
            enrich_next_retry_at =
              CASE WHEN id = $2::uuid THEN NULL
                   WHEN id = $3::uuid THEN now() + interval '1 hour'
                   WHEN id = $4::uuid THEN NULL
                   ELSE now() - interval '1 hour' END,
            enrich_lease_until = NULL,
            enrich_lease_owner = NULL
      WHERE tenant_id = $1::uuid`,
    [tenantId, messages.pending, messages.failedFuture, messages.failedNullRetry]
  )
}

/** Apply the forward migration as whichever role currently owns the function. */
async function applyMigrationAsFunctionOwner(): Promise<string> {
  const owner = await client.query<{ set_role: string; owner: string }>(
    `SELECT format('SET LOCAL ROLE %I', pg_catalog.pg_get_userbyid(p.proowner)) AS set_role,
            pg_catalog.pg_get_userbyid(p.proowner) AS owner
       FROM pg_catalog.pg_proc p
      WHERE p.oid = to_regprocedure($1::text)`,
    [claimFunctionSignature]
  )
  const { set_role: setRole, owner: ownerName } = owner.rows[0]

  await client.query('BEGIN')
  try {
    await client.query(setRole)
    await client.query(readFileSync(migrationPath, 'utf8'))
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
  return ownerName
}

beforeAll(async () => {
  client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await client.connect()

  await client.query(
    `INSERT INTO public.tenant (id, name, status, settings)
     VALUES ($1::uuid, 'Enrich claim rehearsal tenant', 'active', '{}'::jsonb)`,
    [tenantId]
  )
  await client.query(
    `INSERT INTO public.integration_account (
       id, tenant_id, user_id, provider, account_email, account_label, provider_account_id
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, 'imap'::public.provider_enum,
       'enrich-claim@test.example.com', 'Enrich claim rehearsal', 'enrich-claim-rehearsal'
     )`,
    [accountId, tenantId, userId]
  )

  for (const [name, messageId] of Object.entries(messages)) {
    await client.query(
      `INSERT INTO public.email_message (
         id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
         subject, spam_state, gate_state
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'imap'::public.provider_enum, $4::uuid, $5::text,
         $6::text, $7::text, 'done'
       )`,
      [
        messageId,
        tenantId,
        userId,
        accountId,
        `enrich-claim-${name}`,
        `Enrich claim rehearsal: ${name}`,
        // The spam_state precondition must survive the change, so one row is deliberately
        // left un-scanned.
        messageId === messages.spamNotDone ? 'pending' : 'done',
      ]
    )
  }
})

afterAll(async () => {
  if (client) {
    await client.query(`DELETE FROM public.tenant WHERE id = $1::uuid`, [tenantId])
    await client.end()
  }
})

describe('heartbeat_claim_enrich_lease failed-retry admission', () => {
  let identityBefore: FunctionIdentity

  it('reproduces the starvation defect against the committed schema snapshot', async () => {
    await resetFixtureStates()
    identityBefore = await readFunctionIdentity()

    // The defect: discovery admits this row on every tick; the claim never takes it.
    expect(await claim(messages.failedDue, 'worker-pre')).toEqual({
      claimed: false,
      reason: 'not_eligible_or_already_claimed',
    })

    // Pending mail is claimable, which is why the unclaimable rows are pure batch-slot loss.
    expect((await claim(messages.pending, 'worker-pre')).claimed).toBe(true)
  })

  it('applies the forward migration and keeps the function identity byte-compatible', async () => {
    const appliedAs = await applyMigrationAsFunctionOwner()
    console.log(`[rehearsal] migration applied as role: ${appliedAs}`)

    const identityAfter = await readFunctionIdentity()
    // CREATE OR REPLACE, never DROP + CREATE: same OID, same owner, same ACL.
    expect(identityAfter).toEqual(identityBefore)

    const signature = await client.query<{
      identity: string
      rettype: string
      lanname: string
      prosecdef: boolean
      pronargdefaults: number
    }>(
      `SELECT pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity,
              pg_catalog.format_type(p.prorettype, NULL) AS rettype,
              l.lanname,
              p.prosecdef,
              p.pronargdefaults
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_language l ON l.oid = p.prolang
        WHERE p.oid = to_regprocedure($1::text)`,
      [claimFunctionSignature]
    )

    // The TypeScript caller (apps/core/src/heartbeat/lease.ts) reads `claimed`, `lease_until`
    // and `reason` off the returned jsonb and is unchanged by this migration.
    expect(signature.rows).toEqual([
      {
        identity:
          'p_tenant_id uuid, p_message_id uuid, p_worker_id text, p_lease_duration_seconds integer',
        rettype: 'jsonb',
        lanname: 'plpgsql',
        prosecdef: false,
        pronargdefaults: 1,
      },
    ])
  })

  it('claims a failed message whose retry is due', async () => {
    await resetFixtureStates()

    const result = await claim(messages.failedDue, 'worker-a')
    expect(result.claimed).toBe(true)
    expect(typeof result.lease_until).toBe('string')

    const row = await client.query<{
      ai_processing_state: string
      enrich_lease_owner: string
      lease_in_future: boolean
    }>(
      `SELECT ai_processing_state::text AS ai_processing_state,
              enrich_lease_owner,
              enrich_lease_until > now() AS lease_in_future
         FROM public.email_message WHERE id = $1::uuid`,
      [messages.failedDue]
    )
    expect(row.rows).toEqual([
      { ai_processing_state: 'processing', enrich_lease_owner: 'worker-a', lease_in_future: true },
    ])
  })

  it('does not claim a failed message whose retry is still in the future', async () => {
    await resetFixtureStates()

    expect(await claim(messages.failedFuture, 'worker-a')).toEqual({
      claimed: false,
      reason: 'not_eligible_or_already_claimed',
    })

    const row = await client.query<{
      ai_processing_state: string
      enrich_lease_owner: string | null
    }>(
      `SELECT ai_processing_state::text AS ai_processing_state, enrich_lease_owner
         FROM public.email_message WHERE id = $1::uuid`,
      [messages.failedFuture]
    )
    expect(row.rows).toEqual([{ ai_processing_state: 'failed', enrich_lease_owner: null }])
  })

  it('does not claim a failed message with no scheduled retry', async () => {
    await resetFixtureStates()

    // NULL <= now() is NULL, so a retry-less failure stays unclaimable — the same
    // exclusion discovery already applies.
    expect(await claim(messages.failedNullRetry, 'worker-a')).toEqual({
      claimed: false,
      reason: 'not_eligible_or_already_claimed',
    })
  })

  it('still claims pending messages', async () => {
    await resetFixtureStates()

    expect((await claim(messages.pending, 'worker-a')).claimed).toBe(true)

    const row = await client.query<{ ai_processing_state: string; enrich_lease_owner: string }>(
      `SELECT ai_processing_state::text AS ai_processing_state, enrich_lease_owner
         FROM public.email_message WHERE id = $1::uuid`,
      [messages.pending]
    )
    expect(row.rows).toEqual([
      { ai_processing_state: 'processing', enrich_lease_owner: 'worker-a' },
    ])
  })

  it('preserves the spam_state precondition', async () => {
    await resetFixtureStates()

    expect(await claim(messages.spamNotDone, 'worker-a')).toEqual({
      claimed: false,
      reason: 'not_eligible_or_already_claimed',
    })
  })

  it('preserves lease exclusivity on a newly admitted failed message', async () => {
    await resetFixtureStates()

    expect((await claim(messages.exclusivity, 'worker-a')).claimed).toBe(true)

    // Second worker on the same failed-retry-due row: the row is now 'processing',
    // which the extended predicate does not admit.
    expect(await claim(messages.exclusivity, 'worker-b')).toEqual({
      claimed: false,
      reason: 'not_eligible_or_already_claimed',
    })

    const row = await client.query<{ enrich_lease_owner: string }>(
      `SELECT enrich_lease_owner FROM public.email_message WHERE id = $1::uuid`,
      [messages.exclusivity]
    )
    expect(row.rows).toEqual([{ enrich_lease_owner: 'worker-a' }])
  })

  it('is a no-op when re-applied over an already-fixed database', async () => {
    await applyMigrationAsFunctionOwner()

    expect(await readFunctionIdentity()).toEqual(identityBefore)

    await resetFixtureStates()
    expect((await claim(messages.failedDue, 'worker-c')).claimed).toBe(true)
  })
})
