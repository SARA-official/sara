import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'

import {
  preparedEmailSignalInvalidationLockIdentity,
  preparedObjectRequirementInvalidationLockIdentity,
} from './PreparedEmailSignalRefreshSchedule'
import {
  PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA,
  PREPARED_SEMANTIC_SOURCE_POLICY_VERSION,
  PreparedSemanticSourcePolicySchedule,
  semanticSourcePolicyJobIdentity,
} from './PreparedSemanticSourcePolicySchedule'

const tenantId = '10000000-0000-4000-8000-000000000001'
const checkpointId = '20000000-0000-4000-8000-000000000001'
const operationId = '30000000-0000-4000-8000-000000000001'
const policyHash = 'a'.repeat(64)

describe('PreparedSemanticSourcePolicySchedule', () => {
  it('binds automatic work to checkpoint, exact policy generation and change kind', () => {
    const contraction = semanticSourcePolicyJobIdentity({
      tenantId,
      checkpointId,
      policyRevision: `rules.sha256:${policyHash}`,
      policyHash,
      changeKind: 'contraction',
    })
    const expansion = semanticSourcePolicyJobIdentity({
      tenantId,
      checkpointId,
      policyRevision: `rules.sha256:${policyHash}`,
      policyHash,
      changeKind: 'expansion',
    })

    expect(contraction.sourceHash).toMatch(/^[a-f0-9]{64}$/)
    expect(contraction).not.toEqual(expansion)
    expect(contraction.idempotencyKey).toContain(checkpointId)
    expect(contraction.idempotencyKey).toContain(':automatic')
  })

  it('creates a distinct generation for explicit reprocessing without weakening exact retries', () => {
    const automatic = semanticSourcePolicyJobIdentity({
      tenantId,
      checkpointId,
      policyRevision: `rules.sha256:${policyHash}`,
      policyHash,
      changeKind: 'profile_change',
    })
    const explicit = semanticSourcePolicyJobIdentity({
      tenantId,
      checkpointId,
      policyRevision: `rules.sha256:${policyHash}`,
      policyHash,
      changeKind: 'profile_change',
      requestedOperationId: operationId,
    })

    expect(explicit).not.toEqual(automatic)
    expect(
      semanticSourcePolicyJobIdentity({
        tenantId,
        checkpointId,
        policyRevision: `rules.sha256:${policyHash}`,
        policyHash,
        changeKind: 'profile_change',
        requestedOperationId: operationId,
      })
    ).toEqual(explicit)
  })

  it('schedules only untracked Prepared Work with content-safe policy metadata', async () => {
    const ensure = vi.fn().mockResolvedValue({ id: 'prepared-job-1' })
    const schedule = new PreparedSemanticSourcePolicySchedule({} as never, { ensure })

    await schedule.ensureCheckpoint({
      tenantId,
      checkpointId,
      sourceFamily: 'email_message',
      policyRevision: `rules.sha256:${policyHash}`,
      policyHash,
      changeKind: 'expansion',
    })

    expect(ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        sourceJobTable: 'semantic_source_admission_checkpoint',
        sourceJobId: checkpointId,
        lane: 'prepared.refresh',
        requirementKey: null,
        admissionPolicyRevision: `rules.sha256:${policyHash}`,
        admissionPolicyHash: policyHash,
        jobVersion: PREPARED_SEMANTIC_SOURCE_POLICY_VERSION,
        metrics: {
          semantic_source_policy: {
            schema: PREPARED_SEMANTIC_SOURCE_POLICY_JOB_SCHEMA,
            checkpoint_id: checkpointId,
            source_family: 'email_message',
            policy: { revision: `rules.sha256:${policyHash}`, hash: policyHash },
            change_kind: 'expansion',
            requested_operation_id: null,
            cursor_object_ref_id: null,
          },
        },
      })
    )
  })

  it('does not schedule a policy transition whose source window predates Demo cutoff', async () => {
    const cutoff = new Date('2026-09-29T08:20:00Z')
    const { db, queries } = createRecordingKysely(() => [])
    const schedule = new PreparedSemanticSourcePolicySchedule(db)

    await expect(
      schedule.recoverOutstanding({
        tenantIds: [tenantId],
        limit: 5,
        sourceCutoffAt: cutoff,
      })
    ).resolves.toEqual([])

    expect(queries[0]!.sql).toContain('checkpoint.scan_floor_at >=')
    expect(queries[0]!.parameters).toContain(cutoff)
    expect(queries[0]!.sql).toContain('checkpoint.tenant_id IN')
  })
})

/**
 * The policy lifecycle service multi-row-invalidates
 * `prepared_object_requirement` for a whole tenant, the same shape #142 fixed for the mail-signal
 * path, and it did so without that path's advisory lock.
 *
 * The failure mode these guard is NOT "someone removes the lock" — it is subtler and it looks
 * like diligence: two call sites each holding a well-named private key. Two DIFFERENT advisory
 * keys exclude nothing, so the code would read as carefully serialized and serialize against
 * nobody. The invariant is therefore that both names resolve to one identical string.
 */
describe('tenant-wide prepared_object_requirement invalidation lock identity', () => {
  it('resolves both call sites to one identical key, or they serialize against nobody', () => {
    expect(preparedObjectRequirementInvalidationLockIdentity(tenantId)).toBe(
      preparedEmailSignalInvalidationLockIdentity(tenantId)
    )
  })

  it('pins the literal, because a rolling deploy that changes it unserializes the two versions', () => {
    // During a rolling deploy an old and a new instance holding different strings are mutually
    // unserialized for exactly the window the change is live. The value is therefore load-bearing
    // and the `prepared-email-signal-invalidation:` prefix is kept as historical, not tidied.
    expect(preparedObjectRequirementInvalidationLockIdentity(tenantId)).toBe(
      `prepared-email-signal-invalidation:${tenantId}`
    )
  })

  it('is per tenant, so unrelated tenants keep running in parallel', () => {
    const other = '10000000-0000-4000-8000-000000000002'
    expect(preparedObjectRequirementInvalidationLockIdentity(other)).not.toBe(
      preparedObjectRequirementInvalidationLockIdentity(tenantId)
    )
  })
})
