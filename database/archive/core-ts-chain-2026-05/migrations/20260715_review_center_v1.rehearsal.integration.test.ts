import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260715_review_center_v1'

const databaseUrl = process.env.SARA_REVIEW_CENTER_REHEARSAL_DATABASE_URL
const rehearsal = databaseUrl ? describe.sequential : describe.skip
const hashes = {
  packet: 'a'.repeat(64),
  reviewerPacket: 'b'.repeat(64),
  source: 'c'.repeat(64),
  policy: 'd'.repeat(64),
  request: 'e'.repeat(64),
  artifact: 'f'.repeat(64),
  signedPayload: '1'.repeat(64),
  event: '2'.repeat(64),
  key: '3'.repeat(64),
} as const
const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  batchA: randomUUID(),
  batchB: randomUUID(),
  itemA: randomUUID(),
  reviewer: randomUUID(),
  keyEnvelope: randomUUID(),
  decision: randomUUID(),
  observationForm: randomUUID(),
  handoff: randomUUID(),
  event: randomUUID(),
}
const reviewTables = [
  { name: 'review_batch', canUpdate: true },
  { name: 'review_item', canUpdate: true },
  { name: 'review_draft', canUpdate: true },
  { name: 'review_decision', canUpdate: false },
  { name: 'review_observation_form', canUpdate: false },
  { name: 'review_evaluation_handoff', canUpdate: true },
  { name: 'review_event', canUpdate: false },
  { name: 'review_reviewer_key_envelope', canUpdate: false },
  { name: 'review_reviewer_key_revocation', canUpdate: false },
  { name: 'review_bulk_preview', canUpdate: false },
  { name: 'review_bulk_preview_item', canUpdate: false },
  { name: 'review_bulk_confirmation', canUpdate: false },
] as const

let pool: pg.Pool | null = null
let client: pg.PoolClient | null = null

rehearsal('Review Center persistence migration rehearsal', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1 })
    client = await pool.connect()
    await client.query('BEGIN')
    await client.query(migrationSql)
    await client.query(migrationSql)
    await client.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        ids.tenantA,
        `Review Center tenant A ${ids.tenantA.slice(0, 8)}`,
        ids.tenantB,
        `Review Center tenant B ${ids.tenantB.slice(0, 8)}`,
      ]
    )
    await insertBatch(ids.batchA, ids.tenantA, 'finalized')
    await insertBatch(ids.batchB, ids.tenantB, 'open')
    await insertFinalizedItem()
    await insertReviewerKeyEnvelope()
    await insertDecision()
    await insertObservationForm()
    await insertHandoff()
    await insertEvent()
  }, 30_000)

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK')
      client.release()
    }
    await pool?.end()
  }, 30_000)

  it('creates every Review Center table with forced RLS and runtime grants', async () => {
    const result = await client!.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      canSelect: boolean
      canInsert: boolean
      canUpdate: boolean
      canDelete: boolean
    }>(
      `
        SELECT
          relname,
          relrowsecurity,
          relforcerowsecurity,
          has_table_privilege('sara_app', oid, 'SELECT') AS "canSelect",
          has_table_privilege('sara_app', oid, 'INSERT') AS "canInsert",
          has_table_privilege('sara_app', oid, 'UPDATE') AS "canUpdate",
          has_table_privilege('sara_app', oid, 'DELETE') AS "canDelete"
        FROM pg_class
        WHERE relname = ANY($1::text[])
        ORDER BY relname
      `,
      [reviewTables.map((table) => table.name)]
    )

    expect(result.rows).toHaveLength(reviewTables.length)
    expect(result.rows).toEqual(
      [...reviewTables]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((table) => ({
          relname: table.name,
          relrowsecurity: true,
          relforcerowsecurity: true,
          canSelect: true,
          canInsert: true,
          canUpdate: table.canUpdate,
          canDelete: false,
        }))
    )

    const eventSequence = await client!.query<{
      canUse: boolean
      canSelect: boolean
    }>(
      `
        SELECT
          has_sequence_privilege(
            'sara_app', 'public.review_event_event_sequence_seq', 'USAGE'
          ) AS "canUse",
          has_sequence_privilege(
            'sara_app', 'public.review_event_event_sequence_seq', 'SELECT'
          ) AS "canSelect"
      `
    )
    expect(eventSequence.rows).toEqual([{ canUse: true, canSelect: true }])
  })

  it('isolates Review Center rows under sara_app', async () => {
    await client!.query('SET LOCAL ROLE sara_app')
    await client!.query("SELECT set_config('app.tenant_id', $1, true)", [ids.tenantA])

    try {
      const visible = await client!.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM public.review_batch ORDER BY tenant_id'
      )
      expect(visible.rows).toEqual([{ tenant_id: ids.tenantA }])

      const foreign = await client!.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM public.review_batch WHERE tenant_id = $1::uuid',
        [ids.tenantB]
      )
      expect(foreign.rows).toEqual([])

      const failure = await failureWithinSavepoint('cross_tenant_batch_insert', () =>
        insertBatch(randomUUID(), ids.tenantB, 'open')
      )
      expect(failure).toMatchObject({ code: '42501' })
    } finally {
      await client!.query('RESET ROLE')
    }
  })

  it('rejects updates and deletes to append-only review decisions and events', async () => {
    for (const [savepoint, statement] of [
      ['decision_update', 'UPDATE public.review_decision SET reason_code = $2 WHERE id = $1::uuid'],
      ['decision_delete', 'DELETE FROM public.review_decision WHERE id = $1::uuid'],
      ['event_update', 'UPDATE public.review_event SET event_type = $2 WHERE id = $1::uuid'],
      ['event_delete', 'DELETE FROM public.review_event WHERE id = $1::uuid'],
      [
        'observation_update',
        'UPDATE public.review_observation_form SET form_schema = $2 WHERE id = $1::uuid',
      ],
      ['observation_delete', 'DELETE FROM public.review_observation_form WHERE id = $1::uuid'],
    ] as const) {
      const failure = await failureWithinSavepoint(savepoint, () =>
        client!.query(
          statement,
          statement.includes('$2')
            ? [
                savepoint.startsWith('decision')
                  ? ids.decision
                  : savepoint.startsWith('observation')
                    ? ids.observationForm
                    : ids.event,
                'mutated',
              ]
            : [
                savepoint.startsWith('decision')
                  ? ids.decision
                  : savepoint.startsWith('observation')
                    ? ids.observationForm
                    : ids.event,
              ]
        )
      )
      expect(failure, savepoint).toMatchObject({ code: '55000' })
    }
  })

  it('rejects source binding mutations for finalized batches and items', async () => {
    const batchFailure = await failureWithinSavepoint('finalized_batch_binding', () =>
      client!.query('UPDATE public.review_batch SET packet_source_ref = $2 WHERE id = $1::uuid', [
        ids.batchA,
        'review-center://fixture/batch/mutated',
      ])
    )
    expect(batchFailure).toMatchObject({ code: '55000' })

    const itemFailure = await failureWithinSavepoint('finalized_item_binding', () =>
      client!.query('UPDATE public.review_item SET source_ref = $2 WHERE id = $1::uuid', [
        ids.itemA,
        'review-center://fixture/item/mutated',
      ])
    )
    expect(itemFailure).toMatchObject({ code: '55000' })
  })

  it('rehearses rollback within a savepoint and restores the outer transaction', async () => {
    await client!.query('SAVEPOINT rollback_rehearsal')
    await client!.query(rollbackSql)

    const removedTables = await client!.query<{ present: string | null }>(
      "SELECT to_regclass(format('public.%I', table_name))::text AS present FROM unnest($1::text[]) AS tables(table_name)",
      [reviewTables.map((table) => table.name)]
    )
    expect(removedTables.rows.every((row) => row.present === null)).toBe(true)

    const removedFunctions = await client!.query<{ present: string | null }>(
      `
        SELECT to_regprocedure(function_name)::text AS present
        FROM unnest($1::text[]) AS functions(function_name)
      `,
      [
        [
          'public.review_center_reject_append_only_change_v1()',
          'public.review_center_reject_source_binding_change_v1()',
        ],
      ]
    )
    expect(removedFunctions.rows.every((row) => row.present === null)).toBe(true)

    await client!.query('ROLLBACK TO SAVEPOINT rollback_rehearsal')
    const restored = await client!.query<{ present: string | null }>(
      "SELECT to_regclass('public.review_batch')::text AS present"
    )
    expect(restored.rows).toEqual([{ present: 'review_batch' }])
    await client!.query('RELEASE SAVEPOINT rollback_rehearsal')
  })
})

async function failureWithinSavepoint(
  savepoint: string,
  operation: () => Promise<unknown>
): Promise<unknown> {
  await client!.query(`SAVEPOINT ${savepoint}`)
  let failure: unknown = null
  try {
    await operation()
  } catch (error) {
    failure = error
  }
  await client!.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
  await client!.query(`RELEASE SAVEPOINT ${savepoint}`)
  return failure
}

async function insertBatch(
  id: string,
  tenantId: string,
  status: 'open' | 'finalized'
): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_batch (
        id, tenant_id, source_kind, packet_source_ref, reviewer_packet_source_ref,
        policy_source_ref, packet_hash, reviewer_packet_hash, source_snapshot_hash,
        policy_hash, policy_version, schema_version, status
      ) VALUES (
        $1::uuid, $2::uuid, 'fixture', $3, $4, $5, $6, $7, $8, $9,
        'review-policy-v1', 'review-schema-v1', $10
      )
    `,
    [
      id,
      tenantId,
      `review-center://fixture/batch/${id}`,
      `review-center://fixture/reviewer-packet/${id}`,
      `review-center://fixture/policy/${id}`,
      hashes.packet,
      hashes.reviewerPacket,
      hashes.source,
      hashes.policy,
      status,
    ]
  )
}

async function insertFinalizedItem(): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_item (
        id, tenant_id, batch_id, source_item_ref, source_ref, source_hash, lane,
        schema_version, review_type, title, source_label, review_reason, risk, status
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, 'fixture-item-a', 'review-center://fixture/item/a',
        $4, 'au3', 'review-schema-v1', 'quality', 'Fixture review item',
        'Fixture source', 'Fixture review reason', 'medium', 'finalized'
      )
    `,
    [ids.itemA, ids.tenantA, ids.batchA, hashes.source]
  )
}

async function insertReviewerKeyEnvelope(): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_reviewer_key_envelope (
        id, tenant_id, reviewer_user_id, key_id, key_version, public_key_pem,
        public_key_fingerprint, encrypted_private_key, wrapping_key_version, created_by
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, 'fixture-key-a', 1, 'fixture-public-key', $4,
        'fixture-encrypted-key', 'fixture-wrapping-v1', $3::uuid
      )
    `,
    [ids.keyEnvelope, ids.tenantA, ids.reviewer, hashes.key]
  )
}

async function insertDecision(): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_decision (
        id, tenant_id, batch_id, item_id, reviewer_user_id, key_envelope_id,
        idempotency_key, request_hash, item_revision, human_decision, mapped_outcome,
        mapped_disposition_class, reason_code, packet_hash, reviewer_packet_hash,
        source_hash, policy_hash, policy_version, decision_artifact_json,
        decision_artifact_hash, signed_payload_hash, signature_base64, finalized_at
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
        'fixture-decision-a', $7, 1, 'correct_as_shown', 'include_verified',
        'verified_safe_observation', 'fixture', $8, $9, $10, $11, 'review-policy-v1',
        '{}'::jsonb, $12, $13, 'fixture-signature', NOW()
      )
    `,
    [
      ids.decision,
      ids.tenantA,
      ids.batchA,
      ids.itemA,
      ids.reviewer,
      ids.keyEnvelope,
      hashes.request,
      hashes.packet,
      hashes.reviewerPacket,
      hashes.source,
      hashes.policy,
      hashes.artifact,
      hashes.signedPayload,
    ]
  )
}

async function insertObservationForm(): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_observation_form (
        id, tenant_id, batch_id, item_id, decision_id, reviewer_user_id,
        form_revision, lane, form_schema, source_item_ref, reviewer_packet_hash,
        measurement_artifact_ref, measurement_artifact_hash,
        measurement_artifact_schema, form_json, form_hash, observation_json,
        observation_hash
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
        1, 'au3', 'sara.review-center.observation-form.au3.v1', 'fixture-item-a',
        $7, 'tool-broker-artifact:00000000-0000-0000-0000-000000000001',
        $8, 'fixture.measurement.v1', '{}'::jsonb, $9, '{}'::jsonb, $10
      )
    `,
    [
      ids.observationForm,
      ids.tenantA,
      ids.batchA,
      ids.itemA,
      ids.decision,
      ids.reviewer,
      hashes.reviewerPacket,
      hashes.source,
      hashes.artifact,
      hashes.signedPayload,
    ]
  )
}

async function insertHandoff(): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_evaluation_handoff (
        id, tenant_id, batch_id, source_kind, status
      ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'au3_representative_v2', 'pending')
    `,
    [ids.handoff, ids.tenantA, ids.batchA]
  )
}

async function insertEvent(): Promise<void> {
  await client!.query(
    `
      INSERT INTO public.review_event (
        id, tenant_id, batch_id, item_id, decision_id, actor_user_id, event_type,
        event_hash
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
        'fixture_finalized', $7
      )
    `,
    [ids.event, ids.tenantA, ids.batchA, ids.itemA, ids.decision, ids.reviewer, hashes.event]
  )
}
