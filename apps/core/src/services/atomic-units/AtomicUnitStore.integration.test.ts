import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { AuthenticatedJsonPayloadCipher } from '../../security/AuthenticatedJsonPayloadCipher'
import type { VersionedKeyRing } from '../../security/VersionedKeyRing'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  migrationSql,
  objectRefCompositeIndexPreflightSql,
} from '../../../../../database/archive/core-ts-chain-2026-05/migrations/20260712_atomic_units_shadow_foundation_v1'
import {
  AtomicUnitConflictError,
  AtomicUnitFenceError,
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  type AtomicObjectRef,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitCandidateRecord,
  type AtomicUnitHeadKey,
  type AtomicUnitMaterializationResult,
  type AtomicUnitRecord,
  type AtomicUnitSourceAddress,
  type KyselyAtomicUnitRuntimeReaders,
} from './AtomicUnitStore'
import { AtomicUnitReconciler } from './AtomicUnitReconciler'
import { AtomicUnitPayloadCipherAdapter } from './AtomicUnitPayloadCipherAdapter'
import { AtomicUnitPayloadRowCodec } from './AtomicUnitPayloadRowCodec'
import { ensureSemanticPayloadEncryptionScope } from './__tests__/semanticPayloadEncryptionScope'

const rehearsalDatabaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = rehearsalDatabaseUrl ? describe.sequential : describe.skip
const { Pool } = pg

const dropAtomicUnitSchemaForIsolatedTestSql = `
  DROP TABLE IF EXISTS public.atomic_unit_head CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_outbox CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_materialization_operation CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_transition CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_assessment CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_evidence CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_derivation_source CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_candidate_evidence CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_candidate_source CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_candidate CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_candidate_key_registry CASCADE;
  DROP TABLE IF EXISTS public.atomic_unit_tenant_fingerprint_key CASCADE;
`

const retractTransitionMigrationSql = readFileSync(new URL(
  '../../../../../database/migrations/V20261015232718__atomic_unit_transition_allow_retract_head_inactive.sql',
  import.meta.url
), 'utf8')

const hash = (octet: number): string => octet.toString(16).padStart(2, '0').repeat(32)

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  runtimeUser: randomUUID(),
  candidate: randomUUID(),
  rolloutFenceCandidate: randomUUID(),
  rollbackCandidate: randomUUID(),
  unit: randomUUID(),
  invalidatedUnit: randomUUID(),
  supersededUnit: randomUUID(),
  assessment: randomUUID(),
  sourceA: randomUUID(),
  evidenceA: randomUUID(),
  subjectA: randomUUID(),
  scopeA: randomUUID(),
  subjectB: randomUUID(),
  scopeB: randomUUID(),
}

const objectIds = {
  sourceA: randomUUID(),
  evidenceA: randomUUID(),
  subjectA: randomUUID(),
  scopeA: randomUUID(),
  subjectB: randomUUID(),
  scopeB: randomUUID(),
}

const sourceHash = hash(0x31)
const evidenceHash = hash(0x32)
const sensitiveValue = 'adapter integration protected fixture'

let adminPool: pg.Pool
let runtimePool: pg.Pool
let runtimeDb: Kysely<Database>
let store: AtomicUnitStore
let createStore: (db: Kysely<Database>) => AtomicUnitStore
let candidateRecord: AtomicUnitCandidateRecord
let unitRecord: AtomicUnitRecord
let assessmentRecord: AtomicUnitAssessmentRecord
let headKey: AtomicUnitHeadKey
let materialization: AtomicUnitMaterializationResult

function testKeyRing(): VersionedKeyRing {
  const key = 'atomic-unit-store-integration-key-material'
  return {
    domain: 'general',
    activeVersion: 'integration-v1',
    legacyVersion: null,
    source: 'file',
    activeKey: () => key,
    legacyKey: () => {
      throw new Error('legacy key unavailable')
    },
    keyForVersion: (version) => {
      if (version !== 'integration-v1') throw new Error('key unavailable')
      return key
    },
  }
}

function objectRef(
  objectRefId: string,
  objectType: AtomicObjectRef['objectType'],
  objectId: string
): AtomicObjectRef {
  return { objectRefId, objectType, objectId }
}

const refs = {
  subjectA: objectRef(ids.subjectA, 'initiative', objectIds.subjectA),
  scopeA: objectRef(ids.scopeA, 'initiative', objectIds.scopeA),
  sourceA: objectRef(ids.sourceA, 'email_message', objectIds.sourceA),
  evidenceA: objectRef(ids.evidenceA, 'document', objectIds.evidenceA),
  subjectB: objectRef(ids.subjectB, 'initiative', objectIds.subjectB),
  scopeB: objectRef(ids.scopeB, 'initiative', objectIds.scopeB),
}

function sourceAddress(overrides: Partial<AtomicUnitSourceAddress> = {}): AtomicUnitSourceAddress {
  return {
    object: refs.sourceA,
    sourceVersion: '1',
    sourceHash,
    addressHash: hash(0x33),
    role: 'origin',
    policyVersion: 1,
    sensitivity: 'internal',
    observedAt: new Date(),
    policySnapshot: { policy_version: 1, no_ai_usage: false },
    noAiUsage: false,
    ...overrides,
  }
}

function makeCandidate(
  overrides: Partial<AtomicUnitCandidateRecord> = {}
): AtomicUnitCandidateRecord {
  const createdAt = new Date()
  return {
    id: randomUUID(),
    tenantId: ids.tenantA,
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    status: 'pending',
    statusVersion: 0,
    producerIdempotencyKey: hash(0x10),
    semanticFingerprint: hash(0x11),
    canonicalMeaningHash: hash(0x12),
    subject: refs.subjectA,
    primaryScope: refs.scopeA,
    unitType: 'observation',
    labelKey: 'integration.generic_observation',
    labelSchemaVersion: 1,
    valueType: 'string',
    value: { type: 'string', value: sensitiveValue },
    qualifierSchemaVersion: 1,
    qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
    extractorKind: 'deterministic',
    extractorVersion: 'integration-v1',
    supportProposal: 'supported',
    persistenceIntent: 'object_scoped',
    proposalReasonCode: 'ADAPTER_INTEGRATION',
    limitations: {},
    sensitivity: 'sensitive',
    inheritedPolicy: { ai_usage: 'allowed' },
    trustTier: 'source_explicit',
    sourceSetHash: hash(0x13),
    evidenceSetHash: hash(0x14),
    fingerprintContractVersion: 1,
    sources: [sourceAddress({ observedAt: createdAt })],
    evidence: [
      {
        ...sourceAddress({
          object: refs.evidenceA,
          sourceHash: evidenceHash,
          addressHash: hash(0x34),
          observedAt: createdAt,
          sensitivity: 'sensitive',
        }),
        role: 'supporting',
        locatorType: 'whole_object',
        locator: { type: 'whole_object' },
        visibilityScope: 'tenant',
        trustTier: 'source_explicit',
      },
    ],
    originFence: {},
    expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
    createdAt,
    ...overrides,
  }
}

function makeUnit(
  candidate: AtomicUnitCandidateRecord,
  overrides: Partial<AtomicUnitRecord> = {}
): AtomicUnitRecord {
  return {
    id: randomUUID(),
    tenantId: candidate.tenantId,
    workspaceKey: candidate.workspaceKey,
    schemaVersion: 1,
    semanticFingerprint: candidate.semanticFingerprint,
    canonicalMeaningHash: candidate.canonicalMeaningHash,
    subject: candidate.subject,
    primaryScope: candidate.primaryScope,
    unitType: candidate.unitType,
    labelKey: candidate.labelKey,
    labelSchemaVersion: candidate.labelSchemaVersion,
    valueType: candidate.valueType,
    value: candidate.value,
    qualifierSchemaVersion: candidate.qualifierSchemaVersion,
    qualifiers: candidate.qualifiers,
    fingerprintContractVersion: candidate.fingerprintContractVersion,
    originKind: 'candidate',
    originRef: candidate.id,
    creationOperationId: randomUUID(),
    sensitivity: candidate.sensitivity,
    retentionClass: 'object_project',
    observedAt: candidate.createdAt,
    createdAt: new Date(),
    ...overrides,
  }
}

function makeAssessment(unit: AtomicUnitRecord): AtomicUnitAssessmentRecord {
  return {
    id: randomUUID(),
    unitId: unit.id,
    tenantId: unit.tenantId,
    workspaceKey: unit.workspaceKey,
    supportState: 'supported',
    confirmationState: 'system_confirmed',
    authorityClass: 'source_explicit',
    confidenceKind: 'deterministic',
    limitations: [],
    sourceSetHash: candidateRecord.sourceSetHash,
    evidenceSetHash: candidateRecord.evidenceSetHash,
    authorityPolicyVersion: 'authority-v1',
    labelPolicyVersion: 'label-v1',
    assessorKind: 'integration',
    assessorVersion: 'v1',
    operationId: randomUUID(),
    createdAt: new Date(),
  }
}

async function ensureAtomicUnitSchema(): Promise<void> {
  const client = await adminPool.connect()
  try {
    const preflight = await client.query<{ ready: boolean }>(`
      SELECT EXISTS (
        SELECT 1
        FROM pg_index AS index_record
        JOIN pg_class AS index_relation ON index_relation.oid = index_record.indexrelid
        WHERE index_record.indrelid = 'public.object_ref'::regclass
          AND index_relation.relname = 'idx_object_ref_tenant_id_id_unique'
          AND index_record.indisunique
          AND index_record.indisvalid
          AND index_record.indisready
      ) AS ready
    `)
    if (!preflight.rows[0].ready) {
      await client.query(objectRefCompositeIndexPreflightSql)
    }

    const schema = await client.query<{ ready: boolean }>(`
      SELECT
        to_regclass('public.atomic_unit_candidate') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'atomic_unit_derivation_source'
            AND column_name = 'observed_at'
        )
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'atomic_unit_materialization_operation'
            AND column_name = 'reason_code'
        )
        AND to_regprocedure(
          'public.atomic_unit_resolve_object_ref_v1(uuid,uuid)'
        ) IS NOT NULL
        AND to_regprocedure(
          'public.atomic_unit_put_fingerprint_key_if_absent_v1(uuid,bytea,bytea,bytea,text,integer)'
        ) IS NOT NULL
        AND to_regprocedure(
          'public.atomic_unit_compare_and_swap_fingerprint_key_v1(uuid,bytea,bytea,bytea,text,integer,bytea,bytea,bytea,text)'
        ) IS NOT NULL AS ready
    `)
    if (!schema.rows[0].ready) {
      if (
        (
          await client.query<{ exists: boolean }>(
            `SELECT to_regclass('public.atomic_unit_candidate') IS NOT NULL AS exists`
          )
        ).rows[0].exists
      ) {
        await client.query(dropAtomicUnitSchemaForIsolatedTestSql)
      }
      await client.query('BEGIN')
      try {
        await client.query(migrationSql)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      }
    }
    await client.query('BEGIN')
    try {
      await client.query(retractTransitionMigrationSql)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  } finally {
    client.release()
  }
}

async function setRuntimeTenant(tenantId: string): Promise<void> {
  const client = await runtimePool.connect()
  try {
    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT
         set_config('app.tenant_id', $1, false),
         set_config('app.user_id', $2, false),
         set_config('app.tenant_role', 'admin', false),
         set_config('app.is_platform_admin', 'false', false)`,
      [tenantId, ids.runtimeUser]
    )
    const context = await client.query<{
      current_tenant_id: string | null
      current_user: string
      subject_visible: boolean
      scope_visible: boolean
    }>(
      `SELECT
         public.app_current_tenant_id()::text AS current_tenant_id,
         current_user,
         public.atomic_unit_object_ref_visible_v1($1, $2) AS subject_visible,
         public.atomic_unit_object_ref_visible_v1($1, $3) AS scope_visible`,
      [
        tenantId,
        tenantId === ids.tenantA ? ids.subjectA : ids.subjectB,
        tenantId === ids.tenantA ? ids.scopeA : ids.scopeB,
      ]
    )
    expect(context.rows).toEqual([
      {
        current_tenant_id: tenantId,
        current_user: 'sara_app',
        subject_visible: true,
        scope_visible: true,
      },
    ])
  } finally {
    client.release()
  }
}

async function seedFixtures(): Promise<void> {
  await adminPool.query(
    `INSERT INTO public.tenant (id, name)
     VALUES ($1, $2), ($3, $4)`,
    [
      ids.tenantA,
      `Atomic adapter A ${ids.tenantA.slice(0, 8)}`,
      ids.tenantB,
      `Atomic adapter B ${ids.tenantB.slice(0, 8)}`,
    ]
  )
  await adminPool.query(
    `INSERT INTO public.object_ref (
       id, tenant_id, object_type, object_id, source_kind, source_hash,
       source_version, visibility_scope, no_ai_usage
     ) VALUES
       ($1, $2, 'initiative', $3, 'system_created', $13, 1, 'tenant', false),
       ($4, $2, 'initiative', $5, 'system_created', $13, 1, 'tenant', false),
       ($6, $2, 'email_message', $7, 'provider_synced', $14, 1, 'tenant', false),
       ($8, $2, 'document', $9, 'provider_synced', $15, 1, 'tenant', false),
       ($10, $11, 'initiative', $12, 'system_created', $13, 1, 'tenant', false),
       ($16, $11, 'initiative', $17, 'system_created', $13, 1, 'tenant', false)`,
    [
      ids.subjectA,
      ids.tenantA,
      objectIds.subjectA,
      ids.scopeA,
      objectIds.scopeA,
      ids.sourceA,
      objectIds.sourceA,
      ids.evidenceA,
      objectIds.evidenceA,
      ids.subjectB,
      ids.tenantB,
      objectIds.subjectB,
      hash(0x30),
      sourceHash,
      evidenceHash,
      ids.scopeB,
      objectIds.scopeB,
    ]
  )
}

async function fixtureCounts(): Promise<number> {
  const result = await adminPool.query<{ count: string }>(
    `SELECT (
       (SELECT count(*) FROM public.atomic_unit_candidate WHERE tenant_id = ANY($1::uuid[])) +
       (SELECT count(*) FROM public.atomic_unit WHERE tenant_id = ANY($1::uuid[])) +
       (SELECT count(*) FROM public.atomic_unit_materialization_operation
          WHERE tenant_id = ANY($1::uuid[])) +
       (SELECT count(*) FROM public.atomic_unit_outbox WHERE tenant_id = ANY($1::uuid[])) +
       (SELECT count(*) FROM public.object_ref WHERE tenant_id = ANY($1::uuid[]))
     )::text AS count`,
    [[ids.tenantA, ids.tenantB]]
  )
  return Number(result.rows[0].count)
}

rehearsal('KyselyAtomicUnitPersistenceAdapter isolated PostgreSQL integration', () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: rehearsalDatabaseUrl, max: 2 })
    await ensureAtomicUnitSchema()
    // This suite is written against a post-Database-v0 database and fails twice over on a bare
    // `--mode baseline` one: `setRuntimeTenant`'s `atomic_unit_object_ref_visible_v1` probe returns
    // false because that SECURITY DEFINER function has no policy over forced-RLS `object_ref`, and
    // protected payload inserts then fail with `invalid input syntax for type integer` because
    // `value_key_version` is still INTEGER while the row codec writes a string key version.
    await ensureSemanticPayloadEncryptionScope(adminPool)
    await seedFixtures()

    runtimePool = new Pool({ connectionString: rehearsalDatabaseUrl, max: 1 })
    runtimeDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool: runtimePool }) })

    const runtimeReaders: KyselyAtomicUnitRuntimeReaders = {
      readSourcePolicy: async ({ tenantId, source }) => {
        const result = await adminPool.query<{
          source_hash: string
          source_version: string
          no_ai_usage: boolean
          deleted_at: Date | null
        }>(
          `SELECT source_hash, source_version::text, no_ai_usage, deleted_at
           FROM public.object_ref
           WHERE tenant_id = $1 AND id = $2`,
          [tenantId, source.object.objectRefId]
        )
        const row = result.rows[0]
        if (!row) {
          return {
            exists: false,
            visible: false,
            noAiUsage: false,
            deleted: false,
            policyVersion: source.policyVersion,
          }
        }
        return {
          exists: true,
          visible: true,
          noAiUsage: Boolean(row.no_ai_usage),
          deleted: Boolean(row.deleted_at),
          sourceVersion: String(row.source_version),
          sourceHash: String(row.source_hash),
          policyVersion: source.policyVersion,
        }
      },
      readOriginFence: async ({ candidate }) => candidate.originFence,
    }
    type AdapterDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]
    const payloadCodec = new AtomicUnitPayloadRowCodec(
      new AtomicUnitPayloadCipherAdapter(
        new AuthenticatedJsonPayloadCipher({ keyRing: testKeyRing() })
      )
    )
    createStore = (db) => new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(
      db as unknown as AdapterDatabase, runtimeReaders, payloadCodec
    ))
    store = createStore(runtimeDb)
    candidateRecord = makeCandidate({ id: ids.candidate })
  }, 30_000)

  beforeEach(async () => {
    await setRuntimeTenant(ids.tenantA)
  })

  afterAll(async () => {
    if (runtimePool) {
      const client = await runtimePool.connect()
      try {
        await client.query('RESET ROLE')
      } finally {
        client.release()
      }
    }
    if (runtimeDb) await runtimeDb.destroy()
    if (adminPool) {
      await adminPool.query(`DELETE FROM public.tenant WHERE id = ANY($1::uuid[])`, [
        [ids.tenantA, ids.tenantB],
      ])
      expect(await fixtureCounts()).toBe(0)
      await adminPool.end()
    }
  }, 30_000)

  it('atomically inserts and seals candidate children and accepts only exact retries', async () => {
    const inserted = await store.intakeCandidate(candidateRecord)
    const physicalChildren = await adminPool.query<{
      source_count: string
      evidence_count: string
      candidate_created_at: Date
      source_created_at: Date | null
      candidate_value_json_is_null: boolean
      candidate_value_ciphertext_present: boolean
      candidate_qualifiers_json_is_null: boolean
      candidate_qualifiers_ciphertext_present: boolean
      evidence_locator_json_is_null: boolean
      evidence_locator_ciphertext_present: boolean
    }>(
      `SELECT
         (SELECT count(*) FROM public.atomic_unit_candidate_source
          WHERE tenant_id = $1 AND candidate_id = $2)::text AS source_count,
         (SELECT count(*) FROM public.atomic_unit_candidate_evidence
          WHERE tenant_id = $1 AND candidate_id = $2)::text AS evidence_count,
         candidate_record.created_at AS candidate_created_at,
         candidate_record.value_json IS NULL AS candidate_value_json_is_null,
         candidate_record.value_ciphertext IS NOT NULL AS candidate_value_ciphertext_present,
         candidate_record.qualifiers_json IS NULL AS candidate_qualifiers_json_is_null,
         candidate_record.qualifiers_ciphertext IS NOT NULL
           AS candidate_qualifiers_ciphertext_present,
         (SELECT source_record.candidate_created_at
          FROM public.atomic_unit_candidate_source AS source_record
          WHERE source_record.tenant_id = $1 AND source_record.candidate_id = $2
          LIMIT 1) AS source_created_at,
         (SELECT evidence_record.locator_json IS NULL
          FROM public.atomic_unit_candidate_evidence AS evidence_record
          WHERE evidence_record.tenant_id = $1 AND evidence_record.candidate_id = $2
          LIMIT 1) AS evidence_locator_json_is_null,
         (SELECT evidence_record.locator_ciphertext IS NOT NULL
          FROM public.atomic_unit_candidate_evidence AS evidence_record
          WHERE evidence_record.tenant_id = $1 AND evidence_record.candidate_id = $2
          LIMIT 1) AS evidence_locator_ciphertext_present
       FROM public.atomic_unit_candidate AS candidate_record
       WHERE candidate_record.tenant_id = $1 AND candidate_record.id = $2`,
      [ids.tenantA, ids.candidate]
    )
    expect(physicalChildren.rows[0]).toMatchObject({
      source_count: '1',
      evidence_count: '1',
      candidate_value_json_is_null: true,
      candidate_value_ciphertext_present: true,
      candidate_qualifiers_json_is_null: true,
      candidate_qualifiers_ciphertext_present: true,
      evidence_locator_json_is_null: true,
      evidence_locator_ciphertext_present: true,
    })
    expect(physicalChildren.rows[0].source_created_at?.toISOString()).toBe(
      physicalChildren.rows[0].candidate_created_at.toISOString()
    )
    const runtimeVisibility = await runtimePool.query<{
      tenant_id: string | null
      candidate_visible: boolean
      source_visible: boolean
      visible_source_count: string
      visible_evidence_count: string
    }>(
      `SELECT
         public.app_current_tenant_id()::text AS tenant_id,
         public.atomic_unit_candidate_visible_v1($1, $2, $3, $4) AS candidate_visible,
         public.atomic_unit_object_ref_visible_v1($1, $5) AS source_visible,
         (SELECT count(*) FROM public.atomic_unit_candidate_source
          WHERE tenant_id = $1 AND candidate_id = $3)::text AS visible_source_count,
         (SELECT count(*) FROM public.atomic_unit_candidate_evidence
          WHERE tenant_id = $1 AND candidate_id = $3)::text AS visible_evidence_count`,
      [
        ids.tenantA,
        TENANT_WORKSPACE_KEY,
        ids.candidate,
        physicalChildren.rows[0].candidate_created_at,
        ids.sourceA,
      ]
    )
    expect(runtimeVisibility.rows[0]).toMatchObject({
      tenant_id: ids.tenantA,
      candidate_visible: true,
      source_visible: true,
      visible_source_count: '1',
      visible_evidence_count: '1',
    })
    expect(inserted).toMatchObject({ id: ids.candidate, status: 'pending' })
    expect(inserted.value).toEqual(candidateRecord.value)
    expect(inserted.qualifiers).toEqual(candidateRecord.qualifiers)
    expect(inserted.evidence[0].locator).toEqual(candidateRecord.evidence[0].locator)
    expect(inserted.sealedAt).toBeInstanceOf(Date)
    expect(inserted.sources).toHaveLength(1)
    expect(inserted.evidence).toHaveLength(1)

    await expect(store.intakeCandidate(candidateRecord)).resolves.toMatchObject({
      id: ids.candidate,
      semanticFingerprint: candidateRecord.semanticFingerprint,
    })
    await expect(
      store.intakeCandidate({
        ...candidateRecord,
        value: { type: 'string', value: 'unequal retry' },
      })
    ).rejects.toBeInstanceOf(AtomicUnitConflictError)
  })

  it('returns an ordinary disabled materializer rollout and rolls back pending AU writes', async () => {
    const fencedCandidate = makeCandidate({
      id: ids.rolloutFenceCandidate,
      producerIdempotencyKey: hash(0x18),
      semanticFingerprint: hash(0x19),
      canonicalMeaningHash: hash(0x1a),
    })

    await expect(
      store.transaction(async (transaction) => {
        expect(await transaction.insertCandidate(fencedCandidate)).toBe('inserted')
        const rollout = await transaction.lockAndReadMaterializationAllowed({
          tenant_id: ids.tenantA,
          capability_id: 'atomic-units.email-message-extraction',
          capability_version: '1.0.0',
        })
        expect(rollout).toMatchObject({
          state: 'decision_missing',
          materialization_enabled: false,
        })
        if (!rollout.materialization_enabled) {
          throw new Error('EMAIL_ATOMIC_UNIT_MATERIALIZATION_DISABLED')
        }
      })
    ).rejects.toThrow('EMAIL_ATOMIC_UNIT_MATERIALIZATION_DISABLED')

    const persisted = await adminPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM public.atomic_unit_candidate
       WHERE tenant_id = $1 AND id = $2`,
      [ids.tenantA, ids.rolloutFenceCandidate]
    )
    expect(persisted.rows[0].count).toBe('0')
  })

  it('persists the complete unit graph, head, materialization, outbox, and exact replay', async () => {
    const now = new Date()
    unitRecord = makeUnit(candidateRecord, { id: ids.unit, createdAt: now })
    assessmentRecord = makeAssessment(unitRecord)
    headKey = {
      tenantId: ids.tenantA,
      workspaceKey: TENANT_WORKSPACE_KEY,
      subject: refs.subjectA,
      primaryScope: refs.scopeA,
      labelKey: candidateRecord.labelKey,
      labelMajorVersion: 1,
      cardinalityKey: 'singleton',
      headKeyHash: hash(0x40),
    }
    const activationOperationId = randomUUID()

    await store.transaction(async (transaction) => {
      expect(await transaction.insertUnit(unitRecord)).toBe('inserted')
      expect(
        await transaction.appendDerivation({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          source: candidateRecord.sources[0],
          operationId: activationOperationId,
          createdAt: now,
        })
      ).toBe('inserted')
      expect(
        await transaction.appendEvidence({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          evidence: candidateRecord.evidence[0],
          operationId: activationOperationId,
          createdAt: now,
        })
      ).toBe('inserted')
      expect(
        await transaction.appendEvidence({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          evidence: candidateRecord.evidence[0],
          operationId: activationOperationId,
          createdAt: now,
        })
      ).toBe('exists')
      expect(await transaction.appendAssessment(assessmentRecord)).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          sequence: 1,
          nextState: 'inactive',
          transitionType: 'created',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: now,
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          sequence: 2,
          previousState: 'inactive',
          nextState: 'active',
          transitionType: 'activated',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: activationOperationId,
          headKey,
          nextHeadUnitId: unitRecord.id,
          nextAssessmentId: assessmentRecord.id,
          nextHeadExposureState: 'active',
          expectedHeadVersion: 0,
          resultingHeadVersion: 1,
          createdAt: now,
        })
      ).toBe('inserted')

      const head = await transaction.compareAndSetHead({
        key: headKey,
        expectedVersion: 0,
        next: {
          currentUnitId: unitRecord.id,
          currentAssessmentId: assessmentRecord.id,
          exposureState: 'active',
          winningOperationId: activationOperationId,
          updatedAt: now,
        },
      })
      expect(head).toMatchObject({ currentUnitId: unitRecord.id, headVersion: 1 })
      expect(
        await transaction.compareAndSetCandidateStatus({
          candidateId: candidateRecord.id,
          expectedStatus: 'pending',
          expectedVersion: 0,
          nextStatus: 'accepted',
          operationId: activationOperationId,
          reasonCode: 'MATERIALIZED',
          decidedAt: now,
        })
      ).toBe(true)

      materialization = {
        operationId: activationOperationId,
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        candidateId: candidateRecord.id,
        candidateCreatedAt: candidateRecord.createdAt,
        reconciliationPolicyVersion: 'integration-v1',
        targetHeadKeyHash: headKey.headKeyHash,
        outcome: 'activated',
        outcomeHash: hash(0x41),
        disposition: 'accepted',
        reasonCode: 'MATERIALIZED',
        unitId: unitRecord.id,
        assessmentId: assessmentRecord.id,
        head,
        duplicateMerged: false,
        outbox: {
          eventType: 'heads_changed',
          changedHeadKeyHashes: [headKey.headKeyHash],
          sourceObjectRefIds: [refs.sourceA.objectRefId, refs.evidenceA.objectRefId],
          projectionDependencyKeyHashes: [hash(0x42)],
          eventHash: hash(0x43),
        },
        createdAt: now,
      }
      expect(await transaction.recordMaterialization(materialization)).toBe('inserted')
      expect(await transaction.recordMaterialization(materialization)).toBe('exists')
      await expect(
        transaction.recordMaterialization({
          ...materialization,
          reasonCode: 'UNEQUAL_RETRY',
        })
      ).rejects.toBeInstanceOf(AtomicUnitConflictError)
    })

    await store.transaction(async (transaction) => {
      await expect(
        transaction.getMaterialization(materialization.operationId)
      ).resolves.toMatchObject({
        candidateId: candidateRecord.id,
        unitId: unitRecord.id,
        assessmentId: assessmentRecord.id,
        outcome: 'activated',
        outbox: { eventType: 'heads_changed' },
      })
      expect(await transaction.insertUnit(unitRecord)).toBe('exists')
      await expect(
        transaction.insertUnit({
          ...unitRecord,
          value: { type: 'string', value: 'unequal protected retry' },
        })
      ).rejects.toBeInstanceOf(AtomicUnitConflictError)
    })

    const physicalUnit = await adminPool.query<{
      value_json_is_null: boolean
      value_ciphertext_present: boolean
      qualifiers_json_is_null: boolean
      qualifiers_ciphertext_present: boolean
      locator_json_is_null: boolean
      locator_ciphertext_present: boolean
    }>(
      `SELECT
         unit_record.value_json IS NULL AS value_json_is_null,
         unit_record.value_ciphertext IS NOT NULL AS value_ciphertext_present,
         unit_record.qualifiers_json IS NULL AS qualifiers_json_is_null,
         unit_record.qualifiers_ciphertext IS NOT NULL AS qualifiers_ciphertext_present,
         evidence_record.locator_json IS NULL AS locator_json_is_null,
         evidence_record.locator_ciphertext IS NOT NULL AS locator_ciphertext_present
       FROM public.atomic_unit AS unit_record
       JOIN public.atomic_unit_evidence AS evidence_record
         ON evidence_record.tenant_id = unit_record.tenant_id
        AND evidence_record.workspace_key = unit_record.workspace_key
        AND evidence_record.unit_id = unit_record.id
       WHERE unit_record.tenant_id = $1 AND unit_record.id = $2`,
      [ids.tenantA, ids.unit]
    )
    expect(physicalUnit.rows[0]).toEqual({
      value_json_is_null: true,
      value_ciphertext_present: true,
      qualifiers_json_is_null: true,
      qualifiers_ciphertext_present: true,
      locator_json_is_null: true,
      locator_ciphertext_present: true,
    })
  })

  it('reuses identical lineage across materializations and keeps the first insertion provenance', async () => {
    const first = makeCandidate({
      producerIdempotencyKey: hash(0xb1),
      semanticFingerprint: hash(0xb2),
      canonicalMeaningHash: hash(0xb3),
    })
    const repeat = makeCandidate({
      producerIdempotencyKey: hash(0xb4),
      semanticFingerprint: first.semanticFingerprint,
      canonicalMeaningHash: first.canonicalMeaningHash,
      sources: first.sources,
      evidence: first.evidence,
    })
    const independent = makeCandidate({
      producerIdempotencyKey: hash(0xb5),
      semanticFingerprint: hash(0xb6),
      canonicalMeaningHash: hash(0xb7),
      value: { type: 'string', value: 'independent integration assertion' },
    })
    const firstAt = new Date(Date.now())
    const laterAt = new Date(firstAt.getTime() + 1_000)
    const withStore = <T>(tenantId: string, work: (scoped: AtomicUnitStore) => Promise<T>) =>
      runWithDatabaseTenantContext({ tenantId, userId: ids.runtimeUser, tenantRole: 'admin' }, () =>
        runtimeDb.transaction().execute((db) => work(createStore(db)))
      )
    const digest = {
      algorithm: 'HMAC-SHA-256' as const, contractVersion: 1, keyVersion: 1, value: hash(0xb8),
    }
    const reconcile = (scoped: AtomicUnitStore, now: Date) => new AtomicUnitReconciler(
      scoped,
      { resolve: () => ({
        labelMajorVersion: 1, cardinality: 'historical_event', targetHeadKeyHash: hash(0xb9),
        projectionDependencyKeyHashes: [], authorityPolicyVersion: 'authority-v1',
        labelPolicyVersion: 'label-v1', retentionClass: 'object_project', sensitivity: 'normal',
      }) },
      { revalidateForCommit: async () => ({ eligible: true, reasonCode: 'VALIDATED' }) },
      { resolve: async () => ({
        activation: 'activate', headAction: 'historical_only', strictWinner: false,
        reasonCodes: ['AUTHORITY_SELECTED'], authorityClass: 'source_explicit',
        supportState: 'supported', confirmationState: 'unreviewed',
        confidenceKind: 'deterministic', limitations: [],
      }) },
      { now: () => now, fingerprints: {
        operationOutcomeHash: async () => digest, outboxEventHash: async () => digest,
      } }
    )

    const original = await withStore(ids.tenantA, async (scoped) => {
      await scoped.intakeCandidate(first)
      return reconcile(scoped, firstAt).reconcile(first.id)
    })
    const duplicate = await withStore(ids.tenantA, async (scoped) => {
      await scoped.intakeCandidate(repeat)
      return reconcile(scoped, laterAt).reconcile(repeat.id)
    })
    const next = await withStore(ids.tenantA, async (scoped) => {
      await scoped.intakeCandidate(independent)
      return reconcile(scoped, laterAt).reconcile(independent.id)
    })
    expect(duplicate).toMatchObject({ outcome: 'duplicate_merged', unitId: original.unitId })
    expect(duplicate.operationId).not.toBe(original.operationId)
    expect(next).toMatchObject({ outcome: 'historical_only', disposition: 'accepted' })
    expect(next.unitId).not.toBe(original.unitId)

    const originalLineage = {
      tenantId: ids.tenantA, workspaceKey: TENANT_WORKSPACE_KEY, unitId: original.unitId!,
      operationId: original.operationId, createdAt: firstAt,
    }
    const source = first.sources[0]
    const evidence = first.evidence[0]
    const laterLineage = { ...originalLineage, operationId: duplicate.operationId, createdAt: laterAt }
    await withStore(ids.tenantA, async (scoped) => {
      await expect(reconcile(scoped, laterAt).reconcile(repeat.id)).resolves.toMatchObject({
        operationId: duplicate.operationId, unitId: original.unitId, outcome: 'duplicate_merged',
      })
      await scoped.transaction(async (transaction) => {
        await expect(transaction.appendDerivation({ ...originalLineage, source })).resolves.toBe('exists')
        await expect(transaction.appendEvidence({ ...originalLineage, evidence })).resolves.toBe('exists')
        await expect(transaction.appendDerivation({ ...originalLineage, createdAt: laterAt, source }))
          .rejects.toBeInstanceOf(AtomicUnitConflictError)
        await expect(transaction.appendEvidence({ ...originalLineage, createdAt: laterAt, evidence }))
          .rejects.toBeInstanceOf(AtomicUnitConflictError)
        await expect(transaction.appendDerivation({ ...laterLineage, source: { ...source, sourceVersion: '2' } }))
          .rejects.toBeInstanceOf(AtomicUnitConflictError)
        await expect(transaction.appendEvidence({ ...laterLineage, evidence: { ...evidence, quote: 'different quote' } }))
          .rejects.toBeInstanceOf(AtomicUnitConflictError)
      })
    })
    await setRuntimeTenant(ids.tenantB)
    await withStore(ids.tenantB, (scoped) => scoped.transaction(async (transaction) => {
      await expect(transaction.appendDerivation({ ...laterLineage, source })).rejects.toBeInstanceOf(AtomicUnitFenceError)
      await expect(transaction.appendEvidence({ ...laterLineage, evidence })).rejects.toBeInstanceOf(AtomicUnitFenceError)
    }))

    const provenance = await adminPool.query(
      `SELECT 'derivation' AS kind, origin_operation_id, created_at
       FROM public.atomic_unit_derivation_source WHERE tenant_id = $1 AND unit_id = $2
       UNION ALL
       SELECT 'evidence', origin_operation_id, created_at
       FROM public.atomic_unit_evidence WHERE tenant_id = $1 AND unit_id = $2 ORDER BY kind`,
      [ids.tenantA, original.unitId]
    )
    expect(provenance.rows).toEqual(['derivation', 'evidence'].map((kind) => ({
      kind, origin_operation_id: original.operationId, created_at: firstAt,
    })))
  })

  it('hydrates contested assertions under RLS and round-trips the hash cursor', async () => {
    const contestedCandidate = makeCandidate({
      id: randomUUID(),
      producerIdempotencyKey: hash(0x81),
      semanticFingerprint: hash(0x82),
      canonicalMeaningHash: hash(0x83),
      value: { type: 'string', value: 'contested adapter fixture' },
    })
    const persistedCandidate = await store.intakeCandidate(contestedCandidate)
    const contestedUnit = makeUnit(persistedCandidate, {
      semanticFingerprint: hash(0x82),
      canonicalMeaningHash: hash(0x83),
    })
    const contestedAssessment = makeAssessment(contestedUnit)
    const contradictionGroupId = randomUUID()
    const operationId = randomUUID()
    const now = new Date()

    await store.transaction(async (transaction) => {
      expect(await transaction.insertUnit(contestedUnit)).toBe('inserted')
      expect(
        await transaction.appendDerivation({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: contestedUnit.id,
          source: contestedCandidate.sources[0],
          operationId,
          createdAt: now,
        })
      ).toBe('inserted')
      expect(
        await transaction.appendEvidence({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: contestedUnit.id,
          evidence: contestedCandidate.evidence[0],
          operationId,
          createdAt: now,
        })
      ).toBe('inserted')
      expect(await transaction.appendAssessment(contestedAssessment)).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: contestedUnit.id,
          sequence: await transaction.nextTransitionSequence(contestedUnit.id),
          nextState: 'inactive',
          transitionType: 'created',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: now,
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          sequence: await transaction.nextTransitionSequence(unitRecord.id),
          previousState: 'active',
          nextState: 'contradicted',
          transitionType: 'contradicted',
          reasonCode: 'CONFLICTING_ASSERTION',
          actorType: 'system',
          operationId: randomUUID(),
          contradictionGroupId,
          createdAt: now,
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: contestedUnit.id,
          sequence: await transaction.nextTransitionSequence(contestedUnit.id),
          previousState: 'inactive',
          nextState: 'contradicted',
          transitionType: 'contradicted',
          reasonCode: 'CONFLICTING_ASSERTION',
          actorType: 'system',
          operationId,
          headKey,
          priorHeadUnitId: unitRecord.id,
          priorAssessmentId: assessmentRecord.id,
          contradictionGroupId,
          nextContradictionGroupId: contradictionGroupId,
          priorHeadExposureState: 'active',
          nextHeadExposureState: 'contested',
          expectedHeadVersion: 1,
          resultingHeadVersion: 2,
          createdAt: now,
        })
      ).toBe('inserted')
      const contestedHead = await transaction.compareAndSetHead({
        key: headKey,
        expectedVersion: 1,
        next: {
          contradictionGroupId,
          exposureState: 'contested',
          winningOperationId: operationId,
          updatedAt: now,
        },
      })
      expect(contestedHead).toMatchObject({
        contradictionGroupId,
        exposureState: 'contested',
        headVersion: 2,
      })
    })

    const page = await store.adapter.readCurrentContextPage?.({
      tenantId: ids.tenantA,
      workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [refs.subjectA],
      limit: 1,
    })
    expect(page?.entries).toHaveLength(1)
    expect(page?.entries[0]).toMatchObject({ cursor: headKey.headKeyHash })
    expect(page?.entries[0].row?.contestedAssertions).toHaveLength(2)
    expect(
      page?.entries[0].row?.contestedAssertions?.every(
        (assertion) => assertion.sources.length === 1 && assertion.evidence.length === 1
      )
    ).toBe(true)
    await expect(
      store.adapter.readCurrentContext({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [refs.subjectA],
        limit: 1,
        after: headKey.headKeyHash,
      })
    ).resolves.toEqual([])
    await expect(
      store.adapter.readCurrentContext({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [refs.subjectA],
        limit: 1,
        after: JSON.stringify(headKey),
      })
    ).rejects.toBeInstanceOf(AtomicUnitConflictError)
  })

  it('excludes terminal lifecycle states and fails closed after source policy changes', async () => {
    await store.transaction(async (transaction) => {
      await expect(
        transaction.findEligibleUnitByFingerprint({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          semanticFingerprint: unitRecord.semanticFingerprint,
        })
      ).resolves.toMatchObject({ id: unitRecord.id })

      const sequence = await transaction.nextTransitionSequence(unitRecord.id)
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: unitRecord.id,
          sequence,
          previousState: 'active',
          nextState: 'invalidated',
          transitionType: 'source_invalidated',
          reasonCode: 'SOURCE_POLICY_CHANGED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      await expect(
        transaction.findEligibleUnitByFingerprint({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          semanticFingerprint: unitRecord.semanticFingerprint,
        })
      ).resolves.toBeUndefined()
    })

    const supersededCandidate = makeCandidate({
      id: randomUUID(),
      producerIdempotencyKey: hash(0x51),
      semanticFingerprint: hash(0x52),
      canonicalMeaningHash: hash(0x53),
    })
    const persistedSupersededCandidate = await store.intakeCandidate(supersededCandidate)
    const superseded = makeUnit(persistedSupersededCandidate, {
      id: ids.supersededUnit,
      semanticFingerprint: hash(0x52),
      canonicalMeaningHash: hash(0x53),
    })
    await store.transaction(async (transaction) => {
      expect(await transaction.insertUnit(superseded)).toBe('inserted')
      expect(
        await transaction.appendDerivation({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: superseded.id,
          source: supersededCandidate.sources[0],
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: superseded.id,
          sequence: 1,
          nextState: 'inactive',
          transitionType: 'created',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: superseded.id,
          sequence: 2,
          previousState: 'inactive',
          nextState: 'active',
          transitionType: 'activated',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: superseded.id,
          sequence: 3,
          previousState: 'active',
          nextState: 'superseded',
          transitionType: 'superseded',
          reasonCode: 'NEWER_ASSERTION',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      await expect(
        transaction.findEligibleUnitByFingerprint({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          semanticFingerprint: superseded.semanticFingerprint,
        })
      ).resolves.toBeUndefined()
    })

    const retractedCandidate = makeCandidate({
      id: randomUUID(), producerIdempotencyKey: hash(0x54),
      semanticFingerprint: hash(0x55), canonicalMeaningHash: hash(0x56),
    })
    const persistedRetractedCandidate = await store.intakeCandidate(retractedCandidate)
    const retracted = makeUnit(persistedRetractedCandidate, {
      id: randomUUID(), semanticFingerprint: hash(0x55), canonicalMeaningHash: hash(0x56),
    })
    const retractedAssessment = makeAssessment(retracted)
    const retractedHeadKey: AtomicUnitHeadKey = {
      ...headKey, labelKey: retracted.labelKey, headKeyHash: hash(0x57),
    }
    await store.transaction(async (transaction) => {
      expect(await transaction.insertUnit(retracted)).toBe('inserted')
      expect(await transaction.appendAssessment(retractedAssessment)).toBe('inserted')
      expect(await transaction.appendDerivation({ tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY, unitId: retracted.id,
        source: retractedCandidate.sources[0], operationId: randomUUID(),
        createdAt: new Date() })).toBe('inserted')
      for (const transition of [
        { sequence: 1, previousState: undefined, nextState: 'inactive' as const,
          transitionType: 'created', reasonCode: 'MATERIALIZED' },
        { sequence: 2, previousState: 'inactive' as const, nextState: 'active' as const,
          transitionType: 'activated', reasonCode: 'MATERIALIZED' },
        { sequence: 3, previousState: 'active' as const, nextState: 'inactive' as const,
          transitionType: 'user_retract', reasonCode: 'USER_RETRACTION',
          headKey: retractedHeadKey, priorHeadUnitId: retracted.id,
          priorAssessmentId: retractedAssessment.id, priorHeadExposureState: 'active' as const,
          nextHeadExposureState: 'inactive' as const, expectedHeadVersion: 1,
          resultingHeadVersion: 2 },
      ]) {
        expect(await transaction.appendTransition({ id: randomUUID(), tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY, unitId: retracted.id, ...transition,
          actorType: 'user', operationId: randomUUID(), createdAt: new Date() })).toBe('inserted')
      }
      await expect(transaction.findEligibleUnitByFingerprint({ tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        semanticFingerprint: retracted.semanticFingerprint,
      })).resolves.toBeUndefined()
    })

    const ordinaryInactiveCandidate = makeCandidate({ id: randomUUID(),
      producerIdempotencyKey: hash(0x58), semanticFingerprint: hash(0x59),
      canonicalMeaningHash: hash(0x5a) })
    const persistedOrdinaryInactiveCandidate = await store.intakeCandidate(ordinaryInactiveCandidate)
    const ordinaryInactive = makeUnit(persistedOrdinaryInactiveCandidate, { id: randomUUID(),
      semanticFingerprint: hash(0x59), canonicalMeaningHash: hash(0x5a) })
    await store.transaction(async (transaction) => {
      expect(await transaction.insertUnit(ordinaryInactive)).toBe('inserted')
      expect(await transaction.appendDerivation({ tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY, unitId: ordinaryInactive.id,
        source: ordinaryInactiveCandidate.sources[0], operationId: randomUUID(),
        createdAt: new Date() })).toBe('inserted')
      expect(await transaction.appendTransition({ id: randomUUID(), tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY, unitId: ordinaryInactive.id, sequence: 1,
        nextState: 'inactive', transitionType: 'created', reasonCode: 'MATERIALIZED',
        actorType: 'system', operationId: randomUUID(), createdAt: new Date() })).toBe('inserted')
      await expect(transaction.findEligibleUnitByFingerprint({ tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        semanticFingerprint: ordinaryInactive.semanticFingerprint,
      })).resolves.toMatchObject({ id: ordinaryInactive.id })
    })

    const policyCandidate = makeCandidate({
      id: randomUUID(),
      producerIdempotencyKey: hash(0x61),
      semanticFingerprint: hash(0x62),
      canonicalMeaningHash: hash(0x63),
    })
    const persistedPolicyCandidate = await store.intakeCandidate(policyCandidate)
    const policyUnit = makeUnit(persistedPolicyCandidate, {
      id: ids.invalidatedUnit,
      semanticFingerprint: hash(0x62),
      canonicalMeaningHash: hash(0x63),
    })
    await store.transaction(async (transaction) => {
      expect(await transaction.insertUnit(policyUnit)).toBe('inserted')
      expect(
        await transaction.appendDerivation({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: policyUnit.id,
          source: policyCandidate.sources[0],
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: policyUnit.id,
          sequence: 1,
          nextState: 'inactive',
          transitionType: 'created',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
      expect(
        await transaction.appendTransition({
          id: randomUUID(),
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          unitId: policyUnit.id,
          sequence: 2,
          previousState: 'inactive',
          nextState: 'active',
          transitionType: 'activated',
          reasonCode: 'MATERIALIZED',
          actorType: 'system',
          operationId: randomUUID(),
          createdAt: new Date(),
        })
      ).toBe('inserted')
    })

    await adminPool.query(`UPDATE public.object_ref SET no_ai_usage = true WHERE id = $1`, [
      ids.sourceA,
    ])
    expect(
      await store.adapter.readCurrentContext({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [refs.subjectA],
        limit: 10,
      })
    ).toEqual([])
    await store.transaction(async (transaction) => {
      await expect(
        transaction.findEligibleUnitByFingerprint({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          semanticFingerprint: policyUnit.semanticFingerprint,
        })
      ).resolves.toBeUndefined()
    })

    await adminPool.query(
      `UPDATE public.object_ref SET no_ai_usage = false, deleted_at = NOW() WHERE id = $1`,
      [ids.sourceA]
    )
    expect(
      await store.adapter.readCurrentContext({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [refs.subjectA],
        limit: 10,
      })
    ).toEqual([])
    await store.transaction(async (transaction) => {
      await expect(
        transaction.findEligibleUnitByFingerprint({
          tenantId: ids.tenantA,
          workspaceKey: TENANT_WORKSPACE_KEY,
          semanticFingerprint: policyUnit.semanticFingerprint,
        })
      ).resolves.toBeUndefined()
    })
    await adminPool.query(
      `UPDATE public.object_ref SET no_ai_usage = false, deleted_at = NULL WHERE id = $1`,
      [ids.sourceA]
    )
  })

  it('enforces cross-tenant isolation and rolls failed adapter transactions back', async () => {
    await setRuntimeTenant(ids.tenantB)
    await store.transaction(async (transaction) => {
      await expect(transaction.getCandidate(ids.candidate)).resolves.toBeUndefined()
    })
    expect(
      await store.adapter.readCurrentContext({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subjects: [refs.subjectA],
        limit: 10,
      })
    ).toEqual([])

    await setRuntimeTenant(ids.tenantA)
    const rollbackCandidate = makeCandidate({
      id: ids.rollbackCandidate,
      producerIdempotencyKey: hash(0x71),
      semanticFingerprint: hash(0x72),
      canonicalMeaningHash: hash(0x73),
    })
    await expect(
      store.transaction(async (transaction) => {
        expect(await transaction.insertCandidate(rollbackCandidate)).toBe('inserted')
        throw new Error('intentional rollback')
      })
    ).rejects.toThrow('intentional rollback')

    const persisted = await adminPool.query(
      `SELECT id FROM public.atomic_unit_candidate WHERE tenant_id = $1 AND id = $2`,
      [ids.tenantA, ids.rollbackCandidate]
    )
    expect(persisted.rows).toHaveLength(0)
  })
})
