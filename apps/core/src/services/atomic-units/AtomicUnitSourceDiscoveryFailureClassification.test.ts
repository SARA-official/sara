import { describe, expect, it } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
import { AtomicUnitSourceDiscoveryService } from './AtomicUnitSourceDiscoveryService'
import type { AtomicUnitSourceDiscoveryAdapter } from './AtomicUnitSourceDiscoveryAdapter'

const tenantId = '11111111-1111-4111-8111-111111111111'
const policy = {
  revision: 'rules.sha256:aaaa',
  hash: 'a'.repeat(64),
  historyStartAt: null,
  historyEndAt: null,
  unboundedHistory: false,
}

const checkpointRow = {
  id: '33333333-3333-4333-8333-333333333333',
  tenant_id: tenantId,
  source_family: 'email_message',
  coverage_state: 'partial',
  control_state: 'active',
  scan_floor_at: new Date('2026-09-05T01:46:12.809Z'),
  cursor_completed_at: new Date('2026-09-05T02:21:20.465Z'),
  cursor_source_id: '22222222-2222-4222-8222-222222222222',
  admission_policy_revision: policy.revision,
  admission_policy_hash: policy.hash,
  gap_codes: [],
}

/** Raises the way an adapter does: a named code the service reads off the error. */
function raisingAdapter(code: string): AtomicUnitSourceDiscoveryAdapter {
  return {
    sourceFamily: 'email_message',
    admissionPolicyRevision: policy.revision,
    admissionPolicyHash: policy.hash,
    lookbackMs: 1_000,
    listTenantIds: async () => [tenantId],
    readAdmissionPolicy: async () => policy,
    readCandidates: async () => {
      throw Object.assign(new Error(code), { code })
    },
    dispatch: async () => ({ status: 'skipped', idempotent: false }),
  }
}

async function recordedFailure(code: string) {
  const { db, queries } = createRecordingKysely((index) => (index === 1 ? [checkpointRow] : []))
  const service = new AtomicUnitSourceDiscoveryService(db, { adapters: [raisingAdapter(code)] })

  await service.recoverFamily('email_message', { tenantIds: [tenantId], limit: 5 })

  const update = queries.at(-1)
  expect(update?.sql).toContain('update "semantic_source_admission_checkpoint"')
  return update!
}

describe('family discovery failure classification', () => {
  it('records a repository contract violation as not retryable', async () => {
    const update = await recordedFailure('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')

    expect(update.parameters).toContain('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')
    // The checkpoint's only statement about whether waiting helps. Recorded as retryable, a family
    // that raises the same violation from the same cursor on every tick reads as busy rather than
    // broken — which is how this one climbed past 5,000 attempts without anyone seeing it.
    expect(update.parameters).toContain(false)
    expect(update.parameters).not.toContain(true)
  })

  it('leaves an unproven failure retryable', async () => {
    const update = await recordedFailure('SOURCE_DISCOVERY_FAMILY_FAILED')

    // Only a code proven to fail identically on a repeat attempt may be called non-retryable.
    // Classifying the rest wholesale is a separate decision, so the default stays as it was.
    expect(update.parameters).toContain('SOURCE_DISCOVERY_FAMILY_FAILED')
    expect(update.parameters).toContain(true)
    expect(update.parameters).not.toContain(false)
  })
})
