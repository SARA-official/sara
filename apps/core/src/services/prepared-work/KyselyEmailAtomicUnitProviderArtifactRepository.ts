import { createHash } from 'node:crypto'

import type { Kysely, Selectable } from 'kysely'

import type { Database, ObjectRefTable } from '../../config/database'
import type { ObjectRef } from '../atomic-units/AtomicUnitTypes'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ARTIFACT_TYPE = 'tool_artifact' as const
const SOURCE_PROVIDER = 'sara-ai-runtime' as const
const PRIVACY_FLAGS = Object.freeze({
  schema: 'sara.email-atomic-unit-provider-artifact-privacy.v1',
  content_stored: false,
})

export interface RegisterEmailAtomicUnitProviderArtifactsInput {
  readonly tenantId: string
  readonly preparedJobId: string
  readonly attemptId: string
}

export interface EmailAtomicUnitProviderArtifactProvenance {
  readonly originRun: ObjectRef
  readonly originTurn: ObjectRef
  readonly terminalArtifact: ObjectRef
}

interface SuccessfulAttemptRow {
  readonly tenant_id: string
  readonly attempt_id: string
  readonly job_id: string | null
  readonly terminal_status: string
  readonly ended_at: Date
}

type ArtifactRow = Pick<
  Selectable<ObjectRefTable>,
  | 'id'
  | 'tenant_id'
  | 'workspace_id'
  | 'object_type'
  | 'object_id'
  | 'source_kind'
  | 'source_provider'
  | 'source_external_id'
  | 'source_account_id'
  | 'owner_user_id'
  | 'creator_user_id'
  | 'active_hat_id'
  | 'source_hash'
  | 'source_version'
  | 'visibility_scope'
  | 'privacy_flags'
  | 'no_ai_usage'
  | 'ai_enrichment_state'
  | 'deleted_at'
>

/** Registers content-free ObjectRefs only after authoritative successful provider accounting. */
export class KyselyEmailAtomicUnitProviderArtifactRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async registerSuccessful(
    input: RegisterEmailAtomicUnitProviderArtifactsInput
  ): Promise<EmailAtomicUnitProviderArtifactProvenance> {
    if (
      !UUID_PATTERN.test(input.tenantId) ||
      !UUID_PATTERN.test(input.preparedJobId) ||
      !UUID_PATTERN.test(input.attemptId) ||
      input.preparedJobId === input.attemptId
    ) {
      fail('EMAIL_ATOMIC_UNIT_PROVIDER_ARTIFACT_IDENTITY_INVALID')
    }

    return this.db.transaction().execute(async (transaction) => {
      const attempt = (await transaction
        .selectFrom('ai_provider_attempt as attempt')
        .innerJoin('ai_provider_attempt_outcome as outcome', (join) =>
          join
            .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
            .onRef('outcome.attempt_id', '=', 'attempt.id')
        )
        .select([
          'attempt.tenant_id',
          'attempt.id as attempt_id',
          'attempt.job_id',
          'outcome.terminal_status',
          'outcome.ended_at',
        ])
        .where('attempt.tenant_id', '=', input.tenantId)
        .where('attempt.id', '=', input.attemptId)
        .where('attempt.job_id', '=', input.preparedJobId)
        .where('outcome.terminal_status', '=', 'succeeded')
        .executeTakeFirst()) as SuccessfulAttemptRow | undefined
      if (
        !attempt ||
        attempt.tenant_id !== input.tenantId ||
        attempt.attempt_id !== input.attemptId ||
        attempt.job_id !== input.preparedJobId ||
        attempt.terminal_status !== 'succeeded' ||
        !(attempt.ended_at instanceof Date) ||
        !Number.isFinite(attempt.ended_at.getTime())
      ) {
        fail('EMAIL_ATOMIC_UNIT_PROVIDER_ATTEMPT_INELIGIBLE')
      }

      const runHash = artifactSourceHash('run', input)
      const terminalHash = artifactSourceHash('terminal', input)
      await transaction
        .insertInto('object_ref')
        .values([
          artifactInsert(input.tenantId, input.preparedJobId, runHash),
          artifactInsert(input.tenantId, input.attemptId, terminalHash),
        ])
        .onConflict((conflict) =>
          conflict.columns(['tenant_id', 'object_type', 'object_id']).doNothing()
        )
        .execute()

      const rows = (await transaction
        .selectFrom('object_ref')
        .select([
          'id',
          'tenant_id',
          'workspace_id',
          'object_type',
          'object_id',
          'source_kind',
          'source_provider',
          'source_external_id',
          'source_account_id',
          'owner_user_id',
          'creator_user_id',
          'active_hat_id',
          'source_hash',
          'source_version',
          'visibility_scope',
          'privacy_flags',
          'no_ai_usage',
          'ai_enrichment_state',
          'deleted_at',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('object_type', '=', ARTIFACT_TYPE)
        .where('object_id', 'in', [input.preparedJobId, input.attemptId])
        .execute()) as ArtifactRow[]

      const run = rows.find((row) => row.object_id === input.preparedJobId)
      const terminal = rows.find((row) => row.object_id === input.attemptId)
      if (
        !artifactMatches(run, input.tenantId, input.preparedJobId, runHash) ||
        !artifactMatches(terminal, input.tenantId, input.attemptId, terminalHash)
      ) {
        fail('EMAIL_ATOMIC_UNIT_PROVIDER_ARTIFACT_CONFLICT')
      }

      const originRun: ObjectRef = {
        tenant_id: input.tenantId,
        object_type: ARTIFACT_TYPE,
        object_id: input.preparedJobId,
      }
      const terminalArtifact: ObjectRef = {
        tenant_id: input.tenantId,
        object_type: ARTIFACT_TYPE,
        object_id: input.attemptId,
      }
      return { originRun, originTurn: terminalArtifact, terminalArtifact }
    })
  }
}

function artifactInsert(tenantId: string, objectId: string, sourceHash: string) {
  return {
    tenant_id: tenantId,
    workspace_id: null,
    object_type: ARTIFACT_TYPE,
    object_id: objectId,
    source_kind: 'system_created' as const,
    source_provider: SOURCE_PROVIDER,
    source_external_id: null,
    source_account_id: null,
    owner_user_id: null,
    creator_user_id: null,
    active_hat_id: null,
    source_hash: sourceHash,
    source_version: 1,
    visibility_scope: 'tenant',
    privacy_flags: { ...PRIVACY_FLAGS },
    no_ai_usage: false,
    ai_enrichment_state: 'completed' as const,
    enrichment_error: null,
    deleted_at: null,
  }
}

function artifactSourceHash(
  kind: 'run' | 'terminal',
  input: RegisterEmailAtomicUnitProviderArtifactsInput
): string {
  const identity =
    kind === 'run'
      ? {
          schema: 'sara.email-atomic-unit-provider-run.v1',
          tenant_id: input.tenantId,
          prepared_job_id: input.preparedJobId,
        }
      : {
          schema: 'sara.email-atomic-unit-provider-terminal.v1',
          tenant_id: input.tenantId,
          prepared_job_id: input.preparedJobId,
          provider_attempt_id: input.attemptId,
        }
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function artifactMatches(
  row: ArtifactRow | undefined,
  tenantId: string,
  objectId: string,
  sourceHash: string
): row is ArtifactRow {
  const privacy = asRecord(row?.privacy_flags)
  return Boolean(
    row &&
    row.tenant_id === tenantId &&
    row.workspace_id === null &&
    row.object_type === ARTIFACT_TYPE &&
    row.object_id === objectId &&
    row.source_kind === 'system_created' &&
    row.source_provider === SOURCE_PROVIDER &&
    row.source_external_id === null &&
    row.source_account_id === null &&
    row.owner_user_id === null &&
    row.creator_user_id === null &&
    row.active_hat_id === null &&
    row.source_hash === sourceHash &&
    row.source_version === 1 &&
    row.visibility_scope === 'tenant' &&
    privacy?.schema === PRIVACY_FLAGS.schema &&
    privacy.content_stored === false &&
    row.no_ai_usage === false &&
    row.ai_enrichment_state === 'completed' &&
    row.deleted_at === null
  )
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function fail(code: string): never {
  const error = new Error(code) as Error & { code: string }
  error.code = code
  throw error
}
