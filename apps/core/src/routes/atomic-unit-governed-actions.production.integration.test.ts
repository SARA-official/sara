import { randomUUID } from 'node:crypto'

import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../config/database'
import { registerRequestContextHooks } from '../middleware/request-context'
import {
  ATOMIC_UNIT_AU7_DECISION_SCHEMA,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from '../services/atomic-units/AtomicUnitAu7Governance'
import { CoreEngineAtomicUnitProposalAdapter } from '../services/atomic-units/AtomicUnitCoreEngineProposalAdapter'
import {
  AtomicUnitGovernedActionCoordinator,
  type AtomicUnitGovernedActionInput,
  type AtomicUnitGovernedActionRecord,
  type AtomicUnitGovernedActionStore,
  type AtomicUnitGovernedTransitionState,
} from '../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { enterDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb } from '../tests/heartbeat/test-fixtures'
import { atomicUnitGovernedActionRoutes } from './atomic-unit-governed-actions'

const tenantId = randomUUID()
const userId = randomUUID()
const agentId = randomUUID()
const hatId = randomUUID()
const interactionId = randomUUID()
const targetId = randomUUID()
const decisionId = randomUUID()
const tagName = `AU7 executor acceptance ${randomUUID().slice(0, 8)}`
const db = createTestDb()
const server = Fastify({ logger: false })

class IntegrationGovernedActionStore implements AtomicUnitGovernedActionStore {
  private current: AtomicUnitGovernedActionRecord | null = null

  async begin(input: {
    readonly operationId: string
    readonly payloadHash: string
    readonly governanceDecisionId: string
    readonly action: AtomicUnitGovernedActionInput
  }) {
    if (this.current) return { record: this.current, inserted: false }
    this.current = {
      id: randomUUID(),
      operationId: input.operationId,
      tenantId: input.action.tenantId,
      payloadHash: input.payloadHash,
      latestSequence: 1,
      latestState: 'requested',
      result: {},
      coreProposalId: null,
    }
    return { record: this.current, inserted: true }
  }

  async append(input: {
    readonly action: AtomicUnitGovernedActionRecord
    readonly expectedSequence: number
    readonly state: AtomicUnitGovernedTransitionState
    readonly result: Readonly<Record<string, unknown>>
    readonly compensation: Readonly<Record<string, unknown>>
    readonly coreProposalId: string | null
  }) {
    if (!this.current || this.current.latestSequence !== input.expectedSequence) return null
    this.current = {
      ...input.action,
      latestSequence: input.expectedSequence + 1,
      latestState: input.state,
      result: input.result,
      coreProposalId: input.coreProposalId,
    }
    return this.current
  }
}

function scope(): AtomicUnitAu7Scope {
  return {
    tenantId,
    consumerId: 'au7-production-executor-test',
    objectFamily: 'tag',
    profileId: 'default',
    labelKey: 'tag.name',
    sourceClass: 'user',
    capabilityId: 'atomic-unit-governed-actions',
    capabilityVersion: '1',
  }
}

const gate: AtomicUnitAu7GovernanceGate = {
  async resolve(requestedScope) {
    return {
      schema: ATOMIC_UNIT_AU7_DECISION_SCHEMA,
      scope: requestedScope,
      stage: 'canary',
      enabled: true,
      decisionId,
      decisionRevision: 'au7-executor-acceptance-v1',
      evidenceHash: 'a'.repeat(64),
      allowedOperations: ['governed_update'],
      decidedBy: 'operator',
    }
  },
}

const coordinator = new AtomicUnitGovernedActionCoordinator(
  gate,
  new IntegrationGovernedActionStore(),
  {
    async apply() {
      return { status: 'unit_correct', staleReadsBlocked: true, details: {} }
    },
  },
  new CoreEngineAtomicUnitProposalAdapter()
)

async function authenticated(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  request.tenantId = tenantId
  request.tenantRole = 'admin'
  request.user = {
    id: userId,
    email: `au7-${userId.slice(0, 8)}@example.invalid`,
    tenant_id: tenantId,
    tenant_role: 'admin',
  }
  enterDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false })
}

function requestBody() {
  return {
    scope: {
      consumer_id: scope().consumerId,
      object_family: scope().objectFamily,
      profile_id: scope().profileId,
      label_key: scope().labelKey,
      source_class: scope().sourceClass,
      capability_id: scope().capabilityId,
      capability_version: scope().capabilityVersion,
    },
    target_kind: 'unit',
    target_id: targetId,
    request_id: 'au7-production-executor-request',
    reason_code: 'USER_CORRECTION',
    expected_revision: null,
    expected_policy_revision: 'policy-v1',
    expected_head_versions: { ['b'.repeat(64)]: 1 },
    correction_text: 'Create the confirmed classification tag.',
    proposed_scope: null,
    canonical_update: {
      interaction_id: interactionId,
      agent_id: agentId,
      command: {
        intent: 'tag.create',
        payload: { name: tagName, color: 'green' },
      },
    },
  }
}

beforeAll(async () => {
  const now = new Date()
  await db.transaction().execute(async (transaction) => {
    await transaction
      .insertInto('tenant')
      .values({
        id: tenantId,
        name: `au7-executor-${tenantId}`,
        settings: {},
        created_at: now,
        updated_at: now,
      })
      .execute()
    await transaction
      .insertInto('hats')
      .values({
        id: hatId,
        tenant_id: tenantId,
        name: 'Unassigned',
        description: 'AU7 production executor acceptance fixture',
        links: [],
        icon: 'Briefcase',
        color: 'green',
        sort_order: 0,
        prompt_fragment: null,
        is_default: true,
        is_system: false,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await transaction
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'AU7 Executor Acceptance Agent',
        agent_key: `au7-executor-${agentId}`,
        display_name: 'AU7 Executor Acceptance Agent',
        role: 'planner',
        capabilities: {},
        active_projects: [],
        status: 'active',
        default_role_id: null,
        policy_id: null,
        personality_profile_id: null,
        llm_profile_id: null,
        created_by: 'system',
        hat_id: hatId,
        avatar_url: null,
        avatar_storage_bucket: null,
        avatar_storage_path: null,
        avatar_content_type: null,
        avatar_uploaded_at: null,
        prompt_fragment: null,
        department: null,
        role_name: null,
        reports_to_role_name: null,
        presence: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await transaction
      .insertInto('interaction')
      .values({
        id: interactionId,
        tenant_id: tenantId,
        hat_id: hatId,
        person_id: null,
        project_id: null,
        external_id: `au7-executor-${interactionId}`,
        channel: 'chat',
        channel_thread_key: null,
        timestamp_start: now,
        timestamp_end: null,
        subject: 'AU7 production executor acceptance',
        direction: 'inbound',
        status: 'active',
        metadata: {},
        created_at: now,
        updated_at: now,
      })
      .execute()
  })

  registerRequestContextHooks(server)
  await server.register(atomicUnitGovernedActionRoutes, {
    authPreHandler: authenticated,
    operatorPreHandler: authenticated,
    createCoordinator: () => coordinator,
    createRelationCandidates: () => ({
      async propose() {
        throw new Error('Not used by this integration test.')
      },
    }),
    createRetirement: () => ({
      async retire() {
        throw new Error('Not used by this integration test.')
      },
      async restore() {
        throw new Error('Not used by this integration test.')
      },
    }),
  })
  await server.ready()
})

afterAll(async () => {
  await server.close()
  await closeDatabase()
  await db.deleteFrom('ai_proposal').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
  await db.destroy()
}, 60_000)

describe('AU7 governed action production CoreEngine integration', () => {
  it('creates a proposal, remains pending, then executes a registered business mutation with durable evidence', async () => {
    const proposed = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/correct',
      payload: requestBody(),
    })

    expect(proposed.statusCode, proposed.body).toBe(202)
    expect(proposed.json()).toMatchObject({
      status: 'proposal_pending_confirmation',
      governed_action: {
        state: 'proposal_pending_confirmation',
        canonicalUpdateProposal: { status: 'pending_confirmation' },
      },
    })
    expect(
      await db.selectFrom('tag').select('id').where('tenant_id', '=', tenantId).execute()
    ).toHaveLength(0)

    const proposal = await db
      .selectFrom('ai_proposal')
      .select(['id', 'status', 'type'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow()
    expect(proposal).toMatchObject({ status: 'proposed', type: 'action_plan' })
    const proposedObjectRef = await db
      .selectFrom('object_ref')
      .select(['object_type', 'object_id', 'source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'ai_proposal')
      .where('object_id', '=', proposal.id)
      .executeTakeFirstOrThrow()
    expect(proposedObjectRef).toMatchObject({
      object_type: 'ai_proposal',
      object_id: proposal.id,
    })

    const completed = await server.inject({
      method: 'POST',
      url: '/api/atomic-units/governed-actions/correct/confirm-execute',
      payload: requestBody(),
    })

    expect(completed.statusCode, completed.body).toBe(200)
    const completedBody = completed.json()
    expect(completedBody).toMatchObject({
      status: 'ok',
      governed_action: {
        state: 'completed',
        canonicalUpdateProposal: {
          status: 'executed',
          executionEvidence: {
            proposalId: proposal.id,
            mutationCount: 1,
            commandIntent: 'tag.create',
          },
        },
      },
    })

    const evidence = completedBody.governed_action.canonicalUpdateProposal.executionEvidence
    const durableLogs = await db
      .selectFrom('action_log')
      .select(['id', 'intent_json', 'result_json', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', [evidence.confirmationActionLogId, evidence.actionLogId])
      .execute()
    expect(durableLogs).toHaveLength(2)
    expect(
      durableLogs.map((row) => ({
        id: row.id,
        intent: row.intent_json.intent,
        status: row.status,
        execution: row.result_json.execution,
      }))
    ).toEqual(
      expect.arrayContaining([
        {
          id: evidence.confirmationActionLogId,
          intent: 'proposals.accept',
          status: 'success',
          execution: { status: 'executed', mutation_count: 1 },
        },
        {
          id: evidence.actionLogId,
          intent: 'tag.create',
          status: 'success',
          execution: { status: 'executed', mutation_count: 1 },
        },
      ])
    )
    await expect(
      db
        .selectFrom('tag')
        .select(['name', 'color'])
        .where('tenant_id', '=', tenantId)
        .where('name', '=', tagName)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ name: tagName, color: 'green' })
    await expect(
      db
        .selectFrom('ai_proposal')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', proposal.id)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ status: 'executed' })
    const executedObjectRef = await db
      .selectFrom('object_ref')
      .select('source_version')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'ai_proposal')
      .where('object_id', '=', proposal.id)
      .executeTakeFirstOrThrow()
    expect(Number(executedObjectRef.source_version)).toBeGreaterThan(
      Number(proposedObjectRef.source_version)
    )

    const allIntents = await sql<{ intent: string }>`
      SELECT intent_json ->> 'intent' AS intent
      FROM public.action_log
      WHERE tenant_id = ${tenantId}::uuid
      ORDER BY created_at ASC
    `.execute(db)
    expect(allIntents.rows.map((row) => row.intent)).toEqual([
      'proposals.create',
      'proposals.accept',
      'tag.create',
      'proposals.execute',
    ])
  })
})
