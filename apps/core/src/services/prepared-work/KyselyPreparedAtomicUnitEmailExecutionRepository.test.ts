import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../semantic-memory/sources/EmailSemanticSourceAdmissionTrigger'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import { KyselyPreparedAtomicUnitEmailExecutionRepository } from './KyselyPreparedAtomicUnitEmailExecutionRepository'
import type { PreparedAtomicUnitEmailOutcomeCompletionInput } from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const JOB = '22222222-2222-4222-8222-222222222222'
const REF = '33333333-3333-4333-8333-333333333333'
const MESSAGE = '44444444-4444-4444-8444-444444444444'
const HASH = 'a'.repeat(64)
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', () => ({
  createSemanticSourceAdmissionService: () => ({ read: async () => ({
    admitted: true, applicable: true, sourceFamily: 'email_message', policyHash: HASH,
    object: { objectRefId: REF, objectType: 'email_message', objectId: MESSAGE,
      sourceHash: HASH, sourceVersion: '1' },
  }) }),
}))
vi.mock('./EmailAtomicUnitSettingsPolicyCompatibility', () => ({
  emailAtomicUnitPolicyCompatible: async () => true,
}))
vi.mock('../semantic-memory/admission/SemanticSourceOutcomeStore', () => ({
  SemanticSourceOutcomeStore: class { async record() {} },
}))

function recordingSettlementDb() {
  const profile = EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY.email_message
  const row = {
    id: JOB, requirement_id: JOB, object_ref_id: REF, object_id: MESSAGE,
    source_job_table: 'email_message', source_job_id: MESSAGE, object_type: 'email_message',
    source_hash: HASH, requirement_source_hash: HASH, object_source_hash: HASH,
    source_version: 1, requirement_source_version: 1, object_source_version: 1,
    processing_revision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
    requirement_processing_revision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
    admission_policy_revision: 'test-policy', requirement_admission_policy_revision: 'test-policy',
    admission_policy_hash: HASH, requirement_admission_policy_hash: HASH,
    requirement_key: 'atomic_units', lane_id: 'prepared.atomic_unit', lane_variant: profile,
    job_version: profile, lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
    registry_hash: PREPARATION_LANE_REGISTRY_HASH, input_fingerprint: HASH, is_current: true,
    attempt: 1, max_attempts: 3, metrics_json: {}, created_at: new Date(),
    object_updated_at: new Date(), deleted_at: null, no_ai_usage: false,
  }
  let consumed = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      if (/UPDATE prepared_email_paid_result/i.test(query.sql)) consumed = true
      return { rows: query.sql.startsWith('select ') ? [row] : [{ id: JOB }] }
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, isConsumed: () => consumed }
}

describe('email settlement retained paid result', () => {
  it.each([
    ['failed_terminal', 'EMAIL_MATERIALIZATION_VALIDATION_FAILED', false],
    ['processed_zero_units', null, true],
    ['failed_terminal', 'EMAIL_CANDIDATE_VALIDATION_REJECTED', true],
    ['failed_retryable', 'EMAIL_MATERIALIZATION_EXECUTION_FAILED', false],
  ] as const)('settles %s / %s with consumed=%s', async (outcome, code, consumed) => {
    const fixture = recordingSettlementDb()
    try {
      const input: PreparedAtomicUnitEmailOutcomeCompletionInput = {
        tenantId: TENANT, preparedJobId: JOB, workerId: 'test-worker', leaseGeneration: 1,
        outcome, processedUnitCount: 0, metrics: {},
        ...(code ? { failure: { code, class: 'validation' as const } } : {}),
      }
      await expect(new KyselyPreparedAtomicUnitEmailExecutionRepository(fixture.db).complete(input))
        .resolves.toMatchObject({ accepted: true, outcome })
      expect(fixture.isConsumed()).toBe(consumed)
    } finally { await fixture.db.destroy() }
  })
})
