import { createHash } from 'crypto'
import { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  type PreparationRequirementKey,
} from './PreparationLaneRegistry'

export type PreparedReadinessProfile = 'metadata' | 'email_intelligence' | 'evidence' | 'retrieval'
export type PreparedAggregateReadinessStatus =
  | 'ready'
  | 'not_ready'
  | 'blocked_policy'
  | 'source_deleted'

const profileRequirements: Record<PreparedReadinessProfile, PreparationRequirementKey[]> = {
  metadata: ['metadata'],
  email_intelligence: ['metadata', 'email_signals'],
  evidence: ['text', 'chunks', 'document_signals', 'evidence_spans'],
  retrieval: ['text', 'chunks', 'embeddings', 'retrieval_index'],
}

export interface PreparedObjectReadinessResult {
  objectRefId: string
  profile: PreparedReadinessProfile
  status: PreparedAggregateReadinessStatus
  sourceHash: string
  registryHash: string
  tracked: boolean
  required: PreparationRequirementKey[]
  satisfied: PreparationRequirementKey[]
  missing: PreparationRequirementKey[]
  blocked: PreparationRequirementKey[]
  aggregateFingerprint: string
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export class PreparedObjectReadinessService {
  constructor(private readonly db: Kysely<Database>) {}

  async evaluate(input: {
    tenantId: string
    objectRefId: string
    profile: PreparedReadinessProfile
    now?: Date
  }): Promise<PreparedObjectReadinessResult> {
    const now = input.now ?? new Date()
    const objectRef = await this.db
      .selectFrom('object_ref')
      .select(['id', 'source_hash', 'no_ai_usage', 'deleted_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectRefId)
      .executeTakeFirstOrThrow()
    const rows = await this.db
      .selectFrom('prepared_object_requirement')
      .select([
        'requirement_key',
        'state',
        'readiness_status',
        'source_hash',
        'registry_hash',
        'output_fingerprint',
        'output_verified_at',
        'fresh_until',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRefId)
      .where('is_current', '=', true)
      .execute()

    const required = profileRequirements[input.profile]
    const tracked = rows.some((row) =>
      required.includes(row.requirement_key as PreparationRequirementKey)
    )
    const satisfied: PreparationRequirementKey[] = []
    const blocked: PreparationRequirementKey[] = []
    for (const key of required) {
      const variants = rows.filter((row) => row.requirement_key === key)
      const current = variants.some(
        (row) =>
          row.state === 'satisfied' &&
          row.readiness_status === 'ready' &&
          row.source_hash === objectRef.source_hash &&
          row.registry_hash === PREPARATION_LANE_REGISTRY_HASH &&
          Boolean(row.output_fingerprint && row.output_verified_at) &&
          (!row.fresh_until || row.fresh_until.getTime() > now.getTime())
      )
      if (current) satisfied.push(key)
      if (
        !current &&
        variants.some(
          (row) =>
            row.state === 'blocked_policy' ||
            row.state === 'blocked_unavailable' ||
            row.state === 'permanent_error' ||
            row.state === 'tombstoned'
        )
      ) {
        blocked.push(key)
      }
    }
    const missing = required.filter((key) => !satisfied.includes(key))
    const status: PreparedAggregateReadinessStatus = objectRef.deleted_at
      ? 'source_deleted'
      : objectRef.no_ai_usage
        ? 'blocked_policy'
        : missing.length === 0
          ? 'ready'
          : 'not_ready'
    const identity = {
      object_ref_id: objectRef.id,
      profile: input.profile,
      status,
      source_hash: objectRef.source_hash,
      registry_hash: PREPARATION_LANE_REGISTRY_HASH,
      tracked,
      required,
      satisfied,
      missing,
      blocked,
    }

    return {
      objectRefId: objectRef.id,
      profile: input.profile,
      status,
      sourceHash: objectRef.source_hash,
      registryHash: PREPARATION_LANE_REGISTRY_HASH,
      tracked,
      required: [...required],
      satisfied,
      missing,
      blocked,
      aggregateFingerprint: fingerprint(identity),
    }
  }
}
