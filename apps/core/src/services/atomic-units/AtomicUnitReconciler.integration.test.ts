import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import {
  AtomicUnitFingerprintService,
  type EncryptedTenantFingerprintKey,
  type FingerprintKeyEncryptionBoundary,
  type TenantFingerprintKeyStore,
} from './AtomicUnitFingerprintService'
import {
  AtomicUnitReconciler,
  type AtomicUnitAuthorityDecision,
  type AtomicUnitRegistryResolution,
} from './AtomicUnitReconciler'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  type AtomicObjectRef,
  type AtomicUnitCandidateRecord,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitSourceAddress,
  type AtomicUnitTransaction,
  type CurrentContextQuery,
  type KyselyAtomicUnitRuntimeReaders,
} from './AtomicUnitStore'

const rehearsalDatabaseUrl = process.env.SARA_ATOMIC_UNITS_REHEARSAL_DATABASE_URL
const rehearsal = rehearsalDatabaseUrl ? describe.sequential : describe.skip
const { Pool } = pg
const RETRYABLE_POSTGRES_CODES = new Set(['23505', '40001', '40P01', '55P03'])

class MemoryFingerprintKeyStore implements TenantFingerprintKeyStore {
  private readonly records = new Map<string, EncryptedTenantFingerprintKey>()

  async get(tenantId: string): Promise<EncryptedTenantFingerprintKey | undefined> {
    return this.records.get(tenantId)
  }

  async insertIfAbsent(
    record: EncryptedTenantFingerprintKey
  ): Promise<EncryptedTenantFingerprintKey> {
    const existing = this.records.get(record.tenantId)
    if (existing) return existing
    this.records.set(record.tenantId, record)
    return record
  }

  async compareAndSwap(
    expected: EncryptedTenantFingerprintKey,
    replacement: EncryptedTenantFingerprintKey
  ): Promise<boolean> {
    if (this.records.get(expected.tenantId) !== expected) return false
    this.records.set(replacement.tenantId, replacement)
    return true
  }
}

class DeterministicTestKeyEncryption implements FingerprintKeyEncryptionBoundary {
  async encrypt(plaintext: string): Promise<string> {
    return `test-kek-v1:${Buffer.from(plaintext, 'utf8').toString('base64')}`
  }

  async decrypt(ciphertext: string): Promise<string> {
    const [version, payload] = ciphertext.split(':')
    if (version !== 'test-kek-v1' || !payload) throw new Error('Invalid test key envelope.')
    return Buffer.from(payload, 'base64').toString('utf8')
  }
}

class TwoPartyBarrier {
  private arrivals = 0
  private release!: () => void
  private readonly released = new Promise<void>((resolve) => {
    this.release = resolve
  })

  async arrive(): Promise<void> {
    this.arrivals += 1
    if (this.arrivals === 2) this.release()
    await this.released
  }
}

class ObservedPersistenceAdapter implements AtomicUnitPersistenceAdapter {
  readonly postgresConflictCodes: string[] = []

  constructor(private readonly delegate: AtomicUnitPersistenceAdapter) {}

  async transaction<T>(work: (transaction: AtomicUnitTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.delegate.transaction(work)
    } catch (error) {
      const code = postgresErrorCode(error)
      if (code) this.postgresConflictCodes.push(code)
      throw error
    }
  }

  readCurrentContext(query: CurrentContextQuery) {
    return this.delegate.readCurrentContext(query)
  }

  listDependentUnitIds(input: Parameters<AtomicUnitPersistenceAdapter['listDependentUnitIds']>[0]) {
    return this.delegate.listDependentUnitIds(input)
  }

  readSourcePolicy(tenantId: string, workspaceKey: string, source: AtomicUnitSourceAddress) {
    return this.delegate.readSourcePolicy(tenantId, workspaceKey, source)
  }
}

function postgresErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== 'object') return undefined
    const record = current as { code?: unknown; cause?: unknown }
    if (typeof record.code === 'string') return record.code
    current = record.cause
  }
  return undefined
}

function contentHash(byte: number): string {
  return byte.toString(16).padStart(2, '0').repeat(32)
}

function physicalRef(
  objectRefId: string,
  objectType: AtomicObjectRef['objectType'],
  objectId: string
): AtomicObjectRef {
  return { objectRefId, objectType, objectId }
}

async function configureDedicatedRuntimeConnection(
  pool: pg.Pool,
  tenantId: string,
  userId: string
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('RESET ROLE')
    await client.query('SET ROLE sara_app')
    await client.query(
      `SELECT
         set_config('app.tenant_id', $1, false),
         set_config('app.user_id', $2, false),
         set_config('app.tenant_role', 'admin', false),
         set_config('app.is_platform_admin', 'false', false)`,
      [tenantId, userId]
    )
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    const context = await client.query<{
      tenant_id: string | null
      current_user: string
      default_isolation: string
    }>(
      `SELECT
         public.app_current_tenant_id()::text AS tenant_id,
         current_user,
         current_setting('default_transaction_isolation') AS default_isolation`
    )
    expect(context.rows).toEqual([
      {
        tenant_id: tenantId,
        current_user: 'sara_app',
        default_isolation: 'serializable',
      },
    ])
  } finally {
    client.release()
  }
}

async function assertFoundationReady(adminPool: pg.Pool): Promise<void> {
  const result = await adminPool.query<{ ready: boolean }>(`
    SELECT
      to_regclass('public.atomic_unit_candidate') IS NOT NULL
      AND to_regclass('public.atomic_unit') IS NOT NULL
      AND to_regclass('public.atomic_unit_materialization_operation') IS NOT NULL
      AND to_regclass('public.atomic_unit_outbox') IS NOT NULL
      AND to_regclass('public.atomic_unit_head') IS NOT NULL
      AND to_regprocedure(
        'public.atomic_unit_seal_candidate_v1(uuid,uuid,uuid,timestamp with time zone)'
      ) IS NOT NULL AS ready
  `)
  if (!result.rows[0]?.ready) {
    throw new Error(
      'The isolated rehearsal database does not contain the final AU1 shadow foundation.'
    )
  }
}

rehearsal('AtomicUnitReconciler real PostgreSQL convergence', () => {
  it('converges two serializable sara_app callers on one complete durable result', async () => {
    const ids = {
      tenantA: randomUUID(),
      tenantB: randomUUID(),
      runtimeUserA: randomUUID(),
      runtimeUserB: randomUUID(),
      candidate: randomUUID(),
      subjectARef: randomUUID(),
      scopeARef: randomUUID(),
      sourceARef: randomUUID(),
      evidenceARef: randomUUID(),
      subjectBRef: randomUUID(),
      scopeBRef: randomUUID(),
    }
    const objectIds = {
      subjectA: randomUUID(),
      scopeA: randomUUID(),
      sourceA: randomUUID(),
      evidenceA: randomUUID(),
      subjectB: randomUUID(),
      scopeB: randomUUID(),
    }
    const sourceHash = contentHash(0x31)
    const evidenceHash = contentHash(0x32)
    const createdAt = new Date(Date.now() - 2_000)
    const observedAt = new Date(createdAt.getTime() - 1_000)
    const transactionNow = new Date(createdAt.getTime() + 1_000)
    const adminPool = new Pool({ connectionString: rehearsalDatabaseUrl, max: 2 })
    let runtimePoolA: pg.Pool | undefined
    let runtimePoolB: pg.Pool | undefined
    let runtimeDbA: Kysely<Database> | undefined
    let runtimeDbB: Kysely<Database> | undefined

    try {
      await assertFoundationReady(adminPool)
      await adminPool.query(
        `INSERT INTO public.tenant (id, name)
           VALUES ($1, $2), ($3, $4)`,
        [
          ids.tenantA,
          `AU reconciler A ${ids.tenantA.slice(0, 8)}`,
          ids.tenantB,
          `AU reconciler B ${ids.tenantB.slice(0, 8)}`,
        ]
      )
      await adminPool.query(
        `INSERT INTO public.object_ref (
             id, tenant_id, object_type, object_id, source_kind, source_hash,
             source_version, visibility_scope, no_ai_usage
           ) VALUES
             ($1, $2, 'initiative', $3, 'system_created', $15, 1, 'tenant', false),
             ($4, $2, 'initiative', $5, 'system_created', $15, 1, 'tenant', false),
             ($6, $2, 'email_message', $7, 'provider_synced', $16, 1, 'tenant', false),
             ($8, $2, 'document', $9, 'provider_synced', $17, 1, 'tenant', false),
             ($10, $11, 'initiative', $12, 'system_created', $15, 1, 'tenant', false),
             ($13, $11, 'initiative', $14, 'system_created', $15, 1, 'tenant', false)`,
        [
          ids.subjectARef,
          ids.tenantA,
          objectIds.subjectA,
          ids.scopeARef,
          objectIds.scopeA,
          ids.sourceARef,
          objectIds.sourceA,
          ids.evidenceARef,
          objectIds.evidenceA,
          ids.subjectBRef,
          ids.tenantB,
          objectIds.subjectB,
          ids.scopeBRef,
          objectIds.scopeB,
          contentHash(0x30),
          sourceHash,
          evidenceHash,
        ]
      )

      const keyStore = new MemoryFingerprintKeyStore()
      const fingerprints = new AtomicUnitFingerprintService(
        keyStore,
        new DeterministicTestKeyEncryption(),
        {
          randomBytes: () =>
            Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex'),
        }
      )
      await fingerprints.provisionTenantKey(ids.tenantA, 'test-kek-v1')

      const logicalSubject = {
        tenant_id: ids.tenantA,
        object_type: 'initiative' as const,
        object_id: objectIds.subjectA,
      }
      const logicalScope = {
        class: 'object' as const,
        ref: {
          tenant_id: ids.tenantA,
          object_type: 'initiative' as const,
          object_id: objectIds.scopeA,
        },
      }
      const meaning = {
        subject: logicalSubject,
        label: { key: 'initiative.observed_target_date', version: 1 },
        unit_type: 'observation' as const,
        value: { type: 'date' as const, value: '2026-08-15' },
        qualifiers: { schema_id: 'empty.v1' as const, schema_version: 1 as const, fields: {} },
        observed_at: observedAt.toISOString(),
      }
      const sourceEvidenceRef = {
        object: {
          tenant_id: ids.tenantA,
          object_type: 'email_message' as const,
          object_id: objectIds.sourceA,
        },
        source_version: '1',
        source_hash: sourceHash,
        locator: { type: 'whole_object' as const },
        role: 'supporting' as const,
        observed_at: observedAt.toISOString(),
        visibility_scope: 'tenant' as const,
        sensitivity: 'normal' as const,
        trust_tier: 'connected_provider' as const,
        allowed_use: ['candidate_generation' as const, 'context' as const],
      }
      const evidenceRef = {
        object: {
          tenant_id: ids.tenantA,
          object_type: 'document' as const,
          object_id: objectIds.evidenceA,
        },
        source_version: '1',
        source_hash: evidenceHash,
        locator: { type: 'whole_object' as const },
        role: 'supporting' as const,
        observed_at: observedAt.toISOString(),
        visibility_scope: 'tenant' as const,
        sensitivity: 'normal' as const,
        trust_tier: 'connected_provider' as const,
        allowed_use: ['candidate_generation' as const, 'context' as const],
      }
      const [semantic, canonicalMeaning, sourceSet, evidenceSet, sourceAddress, evidenceAddress] =
        await Promise.all([
          fingerprints.semanticFingerprint({
            tenantId: ids.tenantA,
            workspaceKey: TENANT_WORKSPACE_KEY,
            primaryScope: logicalScope,
            meaning,
          }),
          fingerprints.canonicalMeaningHash({
            tenantId: ids.tenantA,
            workspaceKey: TENANT_WORKSPACE_KEY,
            meaning,
            scopes: { primary: logicalScope, additional: [] },
          }),
          fingerprints.sourceSetHash(ids.tenantA, [sourceEvidenceRef]),
          fingerprints.evidenceSetHash(ids.tenantA, [evidenceRef]),
          fingerprints.evidenceAddressHash(ids.tenantA, sourceEvidenceRef),
          fingerprints.evidenceAddressHash(ids.tenantA, evidenceRef),
        ])
      const producer = await fingerprints.producerIdempotencyKey({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        producer: { kind: 'deterministic', key: 'au1-concurrency-suite', version: '1' },
        producerKey: `candidate:${ids.candidate}`,
        semanticFingerprint: semantic.value,
        sourceSetHash: sourceSet.value,
        evidenceSetHash: evidenceSet.value,
      })
      const targetHead = await fingerprints.headKey({
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        subject: logicalSubject,
        primaryScope: logicalScope,
        labelKey: meaning.label.key,
        labelSemanticMajorVersion: meaning.label.version,
        cardinalityKey: 'singleton',
      })
      const projectionDependency = await fingerprints.cardinalityKeyHash(
        ids.tenantA,
        'projection.initiative_context',
        objectIds.subjectA
      )

      const refs = {
        subject: physicalRef(ids.subjectARef, 'initiative', objectIds.subjectA),
        scope: physicalRef(ids.scopeARef, 'initiative', objectIds.scopeA),
        source: physicalRef(ids.sourceARef, 'email_message', objectIds.sourceA),
        evidence: physicalRef(ids.evidenceARef, 'document', objectIds.evidenceA),
      }
      const candidate: AtomicUnitCandidateRecord = {
        id: ids.candidate,
        tenantId: ids.tenantA,
        workspaceKey: TENANT_WORKSPACE_KEY,
        schemaVersion: 1,
        status: 'pending',
        statusVersion: 0,
        producerIdempotencyKey: producer.value,
        semanticFingerprint: semantic.value,
        canonicalMeaningHash: canonicalMeaning.value,
        subject: refs.subject,
        primaryScope: refs.scope,
        unitType: meaning.unit_type,
        labelKey: meaning.label.key,
        labelSchemaVersion: meaning.label.version,
        valueType: meaning.value.type,
        value: meaning.value,
        qualifierSchemaVersion: meaning.qualifiers.schema_version,
        qualifiers: meaning.qualifiers,
        observedAt,
        extractorKind: 'deterministic',
        extractorVersion: 'au1-concurrency-v1',
        supportProposal: 'supported',
        persistenceIntent: 'object_scoped',
        proposalReasonCode: 'PREPARED_OBSERVATION',
        limitations: {},
        sensitivity: 'internal',
        inheritedPolicy: { ai_usage: 'allowed', visibility: 'tenant' },
        trustTier: 'connected_provider',
        sourceSetHash: sourceSet.value,
        evidenceSetHash: evidenceSet.value,
        fingerprintContractVersion: semantic.contractVersion,
        sources: [
          {
            object: refs.source,
            sourceVersion: '1',
            sourceHash,
            addressHash: sourceAddress.value,
            role: 'origin',
            policyVersion: 1,
            sensitivity: 'internal',
            observedAt,
            policySnapshot: { policy_version: 1, no_ai_usage: false },
            noAiUsage: false,
          },
        ],
        evidence: [
          {
            object: refs.evidence,
            sourceVersion: '1',
            sourceHash: evidenceHash,
            addressHash: evidenceAddress.value,
            role: 'supporting',
            policyVersion: 1,
            sensitivity: 'internal',
            observedAt,
            policySnapshot: { policy_version: 1, no_ai_usage: false },
            noAiUsage: false,
            locatorType: 'whole_object',
            locator: { type: 'whole_object' },
            visibilityScope: 'tenant',
            trustTier: 'connected_provider',
          },
        ],
        originFence: {},
        expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1_000),
        createdAt,
      }

      runtimePoolA = new Pool({
        connectionString: rehearsalDatabaseUrl,
        max: 1,
        idleTimeoutMillis: 60_000,
      })
      runtimePoolB = new Pool({
        connectionString: rehearsalDatabaseUrl,
        max: 1,
        idleTimeoutMillis: 60_000,
      })
      await Promise.all([
        configureDedicatedRuntimeConnection(runtimePoolA, ids.tenantA, ids.runtimeUserA),
        configureDedicatedRuntimeConnection(runtimePoolB, ids.tenantA, ids.runtimeUserB),
      ])
      runtimeDbA = new Kysely<Database>({
        dialect: new PostgresDialect({ pool: runtimePoolA }),
      })
      runtimeDbB = new Kysely<Database>({
        dialect: new PostgresDialect({ pool: runtimePoolB }),
      })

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
      const baseAdapterA = new KyselyAtomicUnitPersistenceAdapter(
        runtimeDbA as unknown as AdapterDatabase,
        runtimeReaders
      )
      const baseAdapterB = new KyselyAtomicUnitPersistenceAdapter(
        runtimeDbB as unknown as AdapterDatabase,
        runtimeReaders
      )
      const observedAdapterA = new ObservedPersistenceAdapter(baseAdapterA)
      const observedAdapterB = new ObservedPersistenceAdapter(baseAdapterB)
      const storeA = new AtomicUnitStore(observedAdapterA)
      const storeB = new AtomicUnitStore(observedAdapterB)
      await storeA.intakeCandidate(candidate)

      const registryResolution: AtomicUnitRegistryResolution = {
        labelMajorVersion: 1,
        cardinality: 'single_current',
        cardinalityKey: 'singleton',
        targetHeadKeyHash: targetHead.value,
        projectionDependencyKeyHashes: [projectionDependency.value],
        authorityPolicyVersion: 'authority-v1',
        labelPolicyVersion: 'label-v1',
        retentionClass: 'object_project',
        sensitivity: 'normal',
      }
      const registry = { resolve: () => registryResolution }
      const validator = {
        revalidateForCommit: async () => ({
          eligible: true,
          reasonCode: 'VALIDATED',
        }),
      }
      const barrier = new TwoPartyBarrier()
      const authorityDecision: AtomicUnitAuthorityDecision = {
        activation: 'activate',
        headAction: 'select',
        strictWinner: true,
        reasonCodes: ['AUTHORITY_SELECTED'],
        authorityClass: 'source_explicit',
        supportState: 'supported',
        confirmationState: 'unreviewed',
        confidenceKind: 'deterministic',
        limitations: [],
      }
      const authority = {
        resolve: async () => {
          await barrier.arrive()
          return authorityDecision
        },
      }
      const retryDelaysA: number[] = []
      const retryDelaysB: number[] = []
      const reconcilerA = new AtomicUnitReconciler(storeA, registry, validator, authority, {
        fingerprints,
        now: () => new Date(transactionNow),
        sleep: async (milliseconds) => {
          retryDelaysA.push(milliseconds)
        },
        random: () => 0.5,
      })
      const reconcilerB = new AtomicUnitReconciler(storeB, registry, validator, authority, {
        fingerprints,
        now: () => new Date(transactionNow),
        sleep: async (milliseconds) => {
          retryDelaysB.push(milliseconds)
        },
        random: () => 0.5,
      })

      const [resultA, resultB] = await Promise.all([
        reconcilerA.reconcile(candidate.id),
        reconcilerB.reconcile(candidate.id),
      ])
      expect(resultA).toEqual(resultB)
      expect(resultA).toMatchObject({
        candidateId: candidate.id,
        disposition: 'accepted',
        outcome: 'activated',
        reasonCode: 'AUTHORITY_SELECTED',
        duplicateMerged: false,
        targetHeadKeyHash: targetHead.value,
        head: {
          headVersion: 1,
          exposureState: 'active',
        },
        outbox: {
          eventType: 'heads_changed',
          changedHeadKeyHashes: [targetHead.value],
          projectionDependencyKeyHashes: [projectionDependency.value],
        },
      })
      expect(resultA.outcomeHash).toMatch(/^[a-f0-9]{64}$/)
      expect(resultA.outbox.eventHash).toMatch(/^[a-f0-9]{64}$/)

      const observedPostgresCodes = [
        ...observedAdapterA.postgresConflictCodes,
        ...observedAdapterB.postgresConflictCodes,
      ]
      expect(observedPostgresCodes.some((code) => RETRYABLE_POSTGRES_CODES.has(code))).toBe(true)
      expect(retryDelaysA.length + retryDelaysB.length).toBeGreaterThanOrEqual(1)

      const durable = await adminPool.query<{
        candidate_count: string
        terminal_candidate_count: string
        unit_count: string
        derivation_count: string
        distinct_derivation_count: string
        evidence_count: string
        distinct_evidence_count: string
        assessment_count: string
        distinct_assessment_count: string
        transition_count: string
        distinct_transition_count: string
        materialization_count: string
        outbox_count: string
        head_count: string
      }>(
        `SELECT
             (SELECT count(*) FROM public.atomic_unit_candidate
                WHERE tenant_id = $1 AND id = $2)::text AS candidate_count,
             (SELECT count(*) FROM public.atomic_unit_candidate
                WHERE tenant_id = $1 AND id = $2 AND status = 'accepted'
                  AND status_version = 1 AND decision_operation_id = $3)::text
               AS terminal_candidate_count,
             (SELECT count(*) FROM public.atomic_unit
                WHERE tenant_id = $1 AND creation_origin_ref = $2)::text AS unit_count,
             (SELECT count(*) FROM public.atomic_unit_derivation_source
                WHERE tenant_id = $1 AND unit_id = $4)::text AS derivation_count,
             (SELECT count(DISTINCT (source_object_ref_id, source_version, source_hash))
                FROM public.atomic_unit_derivation_source
                WHERE tenant_id = $1 AND unit_id = $4)::text AS distinct_derivation_count,
             (SELECT count(*) FROM public.atomic_unit_evidence
                WHERE tenant_id = $1 AND unit_id = $4)::text AS evidence_count,
             (SELECT count(DISTINCT (canonical_address_hash, evidence_role, source_version, source_hash))
                FROM public.atomic_unit_evidence
                WHERE tenant_id = $1 AND unit_id = $4)::text AS distinct_evidence_count,
             (SELECT count(*) FROM public.atomic_unit_assessment
                WHERE tenant_id = $1 AND unit_id = $4)::text AS assessment_count,
             (SELECT count(DISTINCT assessment_operation_id)
                FROM public.atomic_unit_assessment
                WHERE tenant_id = $1 AND unit_id = $4)::text AS distinct_assessment_count,
             (SELECT count(*) FROM public.atomic_unit_transition
                WHERE tenant_id = $1 AND unit_id = $4)::text AS transition_count,
             (SELECT count(DISTINCT transition_operation_id)
                FROM public.atomic_unit_transition
                WHERE tenant_id = $1 AND unit_id = $4)::text AS distinct_transition_count,
             (SELECT count(*) FROM public.atomic_unit_materialization_operation
                WHERE tenant_id = $1 AND operation_id = $3)::text AS materialization_count,
             (SELECT count(*) FROM public.atomic_unit_outbox
                WHERE tenant_id = $1 AND operation_id = $3)::text AS outbox_count,
             (SELECT count(*) FROM public.atomic_unit_head
                WHERE tenant_id = $1 AND head_key_hash = decode($5, 'hex'))::text AS head_count`,
        [ids.tenantA, candidate.id, resultA.operationId, resultA.unitId, targetHead.value]
      )
      expect(durable.rows[0]).toEqual({
        candidate_count: '1',
        terminal_candidate_count: '1',
        unit_count: '1',
        derivation_count: '1',
        distinct_derivation_count: '1',
        evidence_count: '1',
        distinct_evidence_count: '1',
        assessment_count: '1',
        distinct_assessment_count: '1',
        transition_count: '2',
        distinct_transition_count: '2',
        materialization_count: '1',
        outbox_count: '1',
        head_count: '1',
      })

      const history = await adminPool.query<{
        unit_sequence: number
        previous_state: string | null
        next_state: string
        transition_type: string
        affected_head_key: string | null
        prior_head_unit_id: string | null
        new_head_unit_id: string | null
        prior_head_assessment_id: string | null
        new_head_assessment_id: string | null
        prior_head_exposure_state: string | null
        new_head_exposure_state: string | null
        expected_head_version: string | null
        resulting_head_version: string | null
      }>(
        `SELECT
             unit_sequence::int AS unit_sequence,
             previous_state, next_state, transition_type,
             CASE WHEN affected_head_key IS NULL THEN NULL
                  ELSE encode(affected_head_key, 'hex') END AS affected_head_key,
             prior_head_unit_id, new_head_unit_id,
             prior_head_assessment_id, new_head_assessment_id,
             prior_head_exposure_state, new_head_exposure_state,
             expected_head_version::text, resulting_head_version::text
           FROM public.atomic_unit_transition
           WHERE tenant_id = $1 AND unit_id = $2
           ORDER BY unit_sequence`,
        [ids.tenantA, resultA.unitId]
      )
      expect(history.rows).toEqual([
        {
          unit_sequence: 1,
          previous_state: null,
          next_state: 'inactive',
          transition_type: 'created',
          affected_head_key: null,
          prior_head_unit_id: null,
          new_head_unit_id: null,
          prior_head_assessment_id: null,
          new_head_assessment_id: null,
          prior_head_exposure_state: null,
          new_head_exposure_state: null,
          expected_head_version: null,
          resulting_head_version: null,
        },
        {
          unit_sequence: 2,
          previous_state: 'inactive',
          next_state: 'active',
          transition_type: 'activated',
          affected_head_key: targetHead.value,
          prior_head_unit_id: null,
          new_head_unit_id: resultA.unitId,
          prior_head_assessment_id: null,
          new_head_assessment_id: resultA.assessmentId,
          prior_head_exposure_state: null,
          new_head_exposure_state: 'active',
          expected_head_version: '0',
          resulting_head_version: '1',
        },
      ])

      const durableHead = await adminPool.query<{
        current_unit_id: string
        current_assessment_id: string
        exposure_state: string
        head_version: string
        winning_operation_id: string
        target_head_key: string
        outcome_hash: string
        event_hash: string
        changed_head_key: string
      }>(
        `SELECT
             head.current_unit_id,
             head.current_assessment_id,
             head.exposure_state,
             head.head_version::text,
             head.winning_operation_id,
             encode(materialization.target_head_key, 'hex') AS target_head_key,
             encode(materialization.outcome_hash, 'hex') AS outcome_hash,
             encode(outbox.event_hash, 'hex') AS event_hash,
             encode(outbox.changed_head_keys[1], 'hex') AS changed_head_key
           FROM public.atomic_unit_head AS head
           JOIN public.atomic_unit_materialization_operation AS materialization
             ON materialization.tenant_id = head.tenant_id
            AND materialization.operation_id = head.winning_operation_id
           JOIN public.atomic_unit_outbox AS outbox
             ON outbox.tenant_id = materialization.tenant_id
            AND outbox.operation_id = materialization.operation_id
           WHERE head.tenant_id = $1 AND head.head_key_hash = decode($2, 'hex')`,
        [ids.tenantA, targetHead.value]
      )
      expect(durableHead.rows).toEqual([
        {
          current_unit_id: resultA.unitId,
          current_assessment_id: resultA.assessmentId,
          exposure_state: 'active',
          head_version: '1',
          winning_operation_id: resultA.operationId,
          target_head_key: targetHead.value,
          outcome_hash: resultA.outcomeHash,
          event_hash: resultA.outbox.eventHash,
          changed_head_key: targetHead.value,
        },
      ])

      await configureDedicatedRuntimeConnection(runtimePoolB, ids.tenantB, ids.runtimeUserB)
      const crossTenant = await runtimePoolB.query<{
        tenant_id: string | null
        candidate_count: string
        unit_count: string
        head_count: string
        materialization_count: string
        outbox_count: string
      }>(
        `SELECT
             public.app_current_tenant_id()::text AS tenant_id,
             (SELECT count(*) FROM public.atomic_unit_candidate)::text AS candidate_count,
             (SELECT count(*) FROM public.atomic_unit)::text AS unit_count,
             (SELECT count(*) FROM public.atomic_unit_head)::text AS head_count,
             (SELECT count(*) FROM public.atomic_unit_materialization_operation)::text
               AS materialization_count,
             (SELECT count(*) FROM public.atomic_unit_outbox)::text AS outbox_count`
      )
      expect(crossTenant.rows).toEqual([
        {
          tenant_id: ids.tenantB,
          candidate_count: '0',
          unit_count: '0',
          head_count: '0',
          materialization_count: '0',
          outbox_count: '0',
        },
      ])
    } finally {
      if (runtimeDbA) await runtimeDbA.destroy()
      else if (runtimePoolA) await runtimePoolA.end()
      if (runtimeDbB) await runtimeDbB.destroy()
      else if (runtimePoolB) await runtimePoolB.end()

      await adminPool.query(`DELETE FROM public.tenant WHERE id = ANY($1::uuid[])`, [
        [ids.tenantA, ids.tenantB],
      ])
      const remaining = await adminPool.query<{ count: string }>(
        `SELECT (
             (SELECT count(*) FROM public.tenant WHERE id = ANY($1::uuid[])) +
             (SELECT count(*) FROM public.object_ref WHERE tenant_id = ANY($1::uuid[])) +
             (SELECT count(*) FROM public.atomic_unit_candidate
                WHERE tenant_id = ANY($1::uuid[])) +
             (SELECT count(*) FROM public.atomic_unit WHERE tenant_id = ANY($1::uuid[])) +
             (SELECT count(*) FROM public.atomic_unit_materialization_operation
                WHERE tenant_id = ANY($1::uuid[])) +
             (SELECT count(*) FROM public.atomic_unit_outbox
                WHERE tenant_id = ANY($1::uuid[])) +
             (SELECT count(*) FROM public.atomic_unit_head
                WHERE tenant_id = ANY($1::uuid[]))
           )::text AS count`,
        [[ids.tenantA, ids.tenantB]]
      )
      expect(remaining.rows).toEqual([{ count: '0' }])
      await adminPool.end()
    }
  }, 60_000)
})
