import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import {
  KyselyProviderAttemptChainRollupRepository,
  type EvidenceResearchUsageChain,
} from './ProviderAttemptChainRollup'

const db = createTestDb()
const tenantId = randomUUID()

function attemptValues(input: { messageId: string; threadId: string }) {
  const id = randomUUID()
  return {
    id,
    idempotency_key: `provider-rollup-isolation:${id}`,
    tenant_id: tenantId,
    actor_kind: 'service' as const,
    actor_user_id: null,
    service_principal: 'provider-rollup-integration-test',
    logical_request_id: `logical:${id}`,
    trace_id: null,
    run_id: null,
    thread_id: input.threadId,
    job_id: null,
    message_id: input.messageId,
    batch_item_id: null,
    tool_round: null,
    retry_number: 0,
    parent_attempt_id: null,
    workload: 'evidence_research',
    runtime_key: 'evidence_research',
    lane: 'research',
    agent_id: null,
    hat_id: null,
    profile_id: null,
    binding_id: null,
    provider: 'openai',
    resolved_provider: 'openai',
    requested_model: 'test-model',
    resolved_model: 'test-model',
    credential_id: null,
    protocol: 'responses',
    endpoint_fingerprint: 'a'.repeat(64),
    stream_requested: false,
    request_max_output_tokens: null,
    started_at: new Date(),
    deadline_at: null,
    created_at: new Date(),
  }
}

describe('provider-attempt causal rollup repository', () => {
  beforeAll(async () => {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `provider-rollup-${tenantId.slice(0, 8)}` })
      .execute()
  })

  afterAll(async () => {
    try {
      await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    } finally {
      await db.destroy()
    }
  })

  it('does not charge an unrelated message from the same chat thread', async () => {
    const threadId = randomUUID()
    const causalMessageId = randomUUID()
    const causalAttempt = attemptValues({ messageId: causalMessageId, threadId })
    const unrelatedAttempt = attemptValues({ messageId: randomUUID(), threadId })
    await db.insertInto('ai_provider_attempt').values([causalAttempt, unrelatedAttempt]).execute()

    const chain: EvidenceResearchUsageChain = {
      tenantId,
      evidenceResearchRunId: randomUUID(),
      threadId,
      messageId: causalMessageId,
      chatTurnId: null,
      toolBrokerRunId: null,
      workPlannerRunId: null,
      workPlannerNodeIds: [],
      agentSessionRunIds: [],
      traceIds: [],
      provenance: [],
    }

    const rows = await new KyselyProviderAttemptChainRollupRepository(db).listAttempts(chain)

    expect(rows.map((row) => row.attemptId)).toEqual([causalAttempt.id])
    expect(rows).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ attemptId: unrelatedAttempt.id })])
    )
  })
})
