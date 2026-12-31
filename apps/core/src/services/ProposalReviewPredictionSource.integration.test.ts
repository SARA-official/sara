import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'

vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))

import type { Database } from '../config/database'
import { assertGovernedTargetReadable } from '../db/repositories/atomicUnitGovernance'
import { MemoryFirewallService } from './memory/MemoryFirewallService'
import { cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../tests/heartbeat/test-fixtures'
import {
  DecisionObservationService,
  KyselyDecisionObservationStore,
} from './DecisionObservationService'
import {
  buildProposalReviewPredictionCapture,
  hashProposalReviewSnapshot,
  ProposalService,
  readProposalReviewSnapshot,
} from './ProposalService'
import {
  KyselyReviewCenterPredictionPersistence,
  ReviewCenterPredictionService,
  type ReviewCenterPredictionModel,
} from './review-center/ReviewCenterPredictionService'

/** Run with `pnpm test-db run --mode schema-v1 -- pnpm test:integration:core -- src/services/ProposalReviewPredictionSource.integration.test.ts`. */
describe('proposal review prediction source on Schema V1', () => {
  let db: Kysely<Database>
  let tenantId: string
  let otherTenantId: string
  let userId: string
  let hatId: string
  let agentId: string
  let interactionId: string
  let proposalId: string
  let proposalService: ProposalService

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    otherTenantId = id()
    userId = id()
    hatId = id()
    agentId = id()
    interactionId = id()
    proposalId = id()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
    await seedProposal('2026-10-07 15:04:05.123456+00')
    proposalService = new ProposalService(db, {
      async registerAIProposalById(registrationTenantId, registeredProposalId) {
        return {
          schema: 'sara.prepared-object-registration-result.v1',
          status: 'registered',
          tenantId: registrationTenantId,
          objectType: 'ai_proposal',
          objectId: registeredProposalId,
          objectRefId: id(),
        }
      },
    })
  })

  afterEach(async () => {
    const tenantIds = [tenantId, otherTenantId]
    await db.deleteFrom('decision_observation').where('tenant_id', 'in', tenantIds).execute()
    await db.deleteFrom('learning_event').where('tenant_id', 'in', tenantIds).execute()
    await db.deleteFrom('timeline_event').where('tenant_id', 'in', tenantIds).execute()
    await db.deleteFrom('ai_proposal').where('tenant_id', 'in', tenantIds).execute()
    await db.deleteFrom('interaction').where('tenant_id', 'in', tenantIds).execute()
    await db.deleteFrom('agent').where('tenant_id', 'in', tenantIds).execute()
    await db.deleteFrom('hats').where('tenant_id', 'in', tenantIds).execute()
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  async function seedProposal(updatedAt: string): Promise<void> {
    await sql`
      INSERT INTO public.hats (id, tenant_id, name)
      VALUES (${hatId}::uuid, ${tenantId}::uuid, 'L08 proposal review fixture')
    `.execute(db)
    await sql`
      INSERT INTO public.agent (
        id, name, role, tenant_id, agent_key, display_name, hat_id
      ) VALUES (
        ${agentId}::uuid, 'L08 fixture agent', 'communicator', ${tenantId}::uuid,
        ${`l08-${agentId.slice(0, 8)}`}, 'L08 fixture agent', ${hatId}::uuid
      )
    `.execute(db)
    await sql`
      INSERT INTO public.interaction (
        id, tenant_id, hat_id, channel, timestamp_start, direction
      ) VALUES (
        ${interactionId}::uuid, ${tenantId}::uuid, ${hatId}::uuid,
        'email', ${updatedAt}::timestamptz, 'inbound'
      )
    `.execute(db)
    await sql`
      INSERT INTO public.ai_proposal (
        id, interaction_id, agent_id, tenant_id, hat_id, type, status, title,
        summary, original_text, final_text, actions, plan, auto_execute, created_at, updated_at
      ) VALUES (
        ${proposalId}::uuid, ${interactionId}::uuid, ${agentId}::uuid,
        ${tenantId}::uuid, ${hatId}::uuid, 'email_draft', 'proposed',
        'Exact proposal snapshot', 'A bounded review fixture.',
        'Original proposed message', NULL, '[]'::jsonb, '{}'::jsonb, false,
        ${updatedAt}::timestamptz, ${updatedAt}::timestamptz
      )
    `.execute(db)
  }

  it('keeps team proposals and shared chats available, but follows mail, feed and private chat ownership', async () => {
    const colleague = id()
    const threadId = id()
    const taskId = id()
    const reader = (actor: string) => proposalService.getByIdForTenant(proposalId, tenantId, actor)
    const source = (kind: string, key: string, feature: string) => sql`
      UPDATE ai_proposal SET performance_metrics = ${JSON.stringify({
        source_entity_type: kind, source_entity_id: key, source_feature: feature,
        ...(feature === 'autonomy' ? { source_route: '/feed' } : {}),
      })}::jsonb WHERE id = ${proposalId}::uuid`.execute(db)
    const ownerOnly = async () => {
      expect((await reader(userId))?.id).toBe(proposalId)
      expect(await reader(colleague)).toBeUndefined()
      expect(await proposalService.list({ tenantId, userId: colleague })).toEqual([])
      expect(await proposalService.update(proposalId, { status: 'accepted' }, colleague, tenantId)).toBeNull()
      await expect(proposalService.delete(proposalId, tenantId, colleague)).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect((await reader(userId))?.status).toBe('proposed')
    }
    await sql`INSERT INTO auth.users (id) VALUES (${userId}::uuid), (${colleague}::uuid)`.execute(db)
    try {
      expect((await reader(colleague))?.id).toBe(proposalId)
      const accountId = await createIntegrationAccount(db, { tenantId, userId })
      const messageId = await createEmailMessage(db, { tenantId, userId, accountId })
      await source('email_message', messageId, 'mails')
      await sql`UPDATE ai_proposal SET performance_metrics = performance_metrics || '{"source_route":"/feed"}'::jsonb
        WHERE id = ${proposalId}::uuid`.execute(db)
      await ownerOnly()
      await sql`INSERT INTO prepared_feed_item (tenant_id, user_id, hat_id, source_type, source_id)
        VALUES (${tenantId}::uuid, ${userId}::uuid, ${hatId}::uuid, 'task', ${taskId}::uuid)`.execute(db)
      await source('task', taskId, 'autonomy')
      await ownerOnly()
      await sql`UPDATE ai_proposal SET performance_metrics = performance_metrics ||
        jsonb_build_object('source_user_id', ${userId}::text) WHERE id = ${proposalId}::uuid`.execute(db)
      await db.deleteFrom('prepared_feed_item').where('tenant_id', '=', tenantId).execute()
      await ownerOnly()
      await sql`INSERT INTO chat_threads (id, tenant_id, owner_user_id)
        VALUES (${threadId}::uuid, ${tenantId}::uuid, ${userId}::uuid)`.execute(db)
      await source('chat_thread', threadId, 'chat')
      await ownerOnly()
      const threadRef = id()
      const sharedRef = id()
      await sql`INSERT INTO object_ref (id, tenant_id, object_type, object_id, source_hash) VALUES
        (${threadRef}::uuid, ${tenantId}::uuid, 'chat_thread', ${threadId}::uuid, 'chat-fixture'),
        (${sharedRef}::uuid, ${tenantId}::uuid, 'task', ${taskId}::uuid, 'task-fixture')`.execute(db)
      await sql`INSERT INTO prepared_memory_candidate (tenant_id, object_ref_id, memory_type, memory_text, source_refs)
        VALUES (${tenantId}::uuid, ${sharedRef}::uuid, 'working_context', 'Fixture', ${JSON.stringify([
          'object_ref:' + sharedRef, 'object_ref:' + threadRef,
        ])}::jsonb)`.execute(db)
      const governed = (actorUserId: string, targetId: string) => db.transaction().execute(trx =>
        assertGovernedTargetReadable(trx, {
          tenantId, actorUserId, targetId, targetKind: 'candidate', action: 'confirm',
          scope: { tenantId, objectFamily: 'task', labelKey: 'working_context', consumerId: 'test',
            profileId: 'test', sourceClass: 'user', capabilityId: 'test', capabilityVersion: '1' },
          requestId: id(), reasonCode: 'USER_CONFIRMED', expectedRevision: 0, expectedPolicyRevision: null,
          expectedHeadVersions: {}, correctionText: null, proposedScope: null, canonicalUpdate: null,
        }))
      const queue = (actor: string) => new MemoryFirewallService(db).listReviewQueue({
        tenantId, userId: actor, audience: 'agent',
      })
      expect((await queue(userId)).memories).toHaveLength(1)
      expect((await queue(colleague)).memories).toHaveLength(0)
      const targetId = (await queue(userId)).memories[0]!.id
      await expect(governed(userId, targetId)).resolves.toMatchObject({ kind: 'memory' })
      await expect(governed(colleague, targetId)).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
      await sql`UPDATE chat_threads SET visibility = 'tenant' WHERE id = ${threadId}::uuid`.execute(db)
      expect((await reader(colleague))?.id).toBe(proposalId)
      expect((await queue(colleague)).memories).toHaveLength(1)
      await expect(governed(colleague, targetId)).resolves.toMatchObject({ kind: 'memory' })
      await proposalService.delete(proposalId, tenantId, colleague)
      expect(await reader(userId)).toBeUndefined()
    } finally {
      await db.deleteFrom('prepared_memory_candidate').where('tenant_id', '=', tenantId).execute()
      await db.deleteFrom('chat_threads').where('id', '=', threadId).execute()
      await db.deleteFrom('prepared_feed_item').where('tenant_id', '=', tenantId).execute()
      await scopedFixtureWrite(db, tenantId, async trx => {
        await trx.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('integration_account').where('tenant_id', '=', tenantId).execute()
      })
      await sql`DELETE FROM auth.users WHERE id IN (${userId}::uuid, ${colleague}::uuid)`.execute(db)
    }
  })

  function predictionService(options: {
    model: ReviewCenterPredictionModel
    authorize?: (input: { tenantId: string; userId: string }) => Promise<boolean>
    observations?: DecisionObservationService
  }): ReviewCenterPredictionService {
    return new ReviewCenterPredictionService({
      persistence: new KyselyReviewCenterPredictionPersistence(db),
      // Ordinary proposals deliberately use the existing owner without synthesizing a Review Center packet.
      source: {} as never,
      observations:
        options.observations ??
        new DecisionObservationService(new KyselyDecisionObservationStore(db)),
      model: options.model,
      authorizeReviewer: async () => false,
      authorizeProposalReviewer: options.authorize ?? (async () => true),
    })
  }

  async function currentCapture() {
    const snapshot = await readProposalReviewSnapshot(db, proposalId, tenantId)
    if (!snapshot) throw new Error('Proposal review fixture was not readable.')
    return {
      snapshot,
      capture: buildProposalReviewPredictionCapture({
        tenantId,
        userId,
        proposal: snapshot.proposal,
        revisionToken: snapshot.revisionToken,
      }),
    }
  }

  async function observation(idempotencyKey: string) {
    const result = await sql<{
      actual_choice: string | null
      capture_hash: string
      decision_context_hash: string | null
      occurred_at_token: string
      predicted_at_token: string | null
      predicted_choice: string | null
      source_refs: string[]
      situation_json: { proposal?: { proposal_revision?: string } }
      surprise_score: number | null
    }>`
      SELECT actual_choice, capture_hash, decision_context_hash,
             occurred_at::text AS occurred_at_token,
             predicted_at::text AS predicted_at_token,
             predicted_choice, source_refs, situation_json, surprise_score
        FROM public.decision_observation
       WHERE tenant_id = ${tenantId}::uuid
         AND idempotency_key = ${idempotencyKey}
    `.execute(db)
    return result.rows[0] ?? null
  }

  it('captures one exact pre-choice prediction, deduplicates retries, then attaches the model-free owner choice', async () => {
    const cutoffStore = new (class extends KyselyDecisionObservationStore {
      cutoffToken: string | null = null

      override async captureCutoffToken(): Promise<string> {
        this.cutoffToken = await super.captureCutoffToken()
        return this.cutoffToken
      }
    })(db)
    let modelCalls = 0
    const model: ReviewCenterPredictionModel = {
      async predict(input) {
        modelCalls += 1
        expect(cutoffStore.cutoffToken).not.toBeNull()
        expect(input.situation).toMatchObject({
          schema: 'sara.proposal-review-snapshot.v1',
          channel: 'ai_proposal',
          proposal: { status: 'proposed', original_text: 'Original proposed message' },
        })
        expect(input.situation).not.toHaveProperty('actual_choice')
        expect(input.situation.proposal).not.toHaveProperty('feedback_notes')
        return { choice: 'rejected', modelVersion: 'fixture-proposal-model-v1' }
      },
    }
    const predictions = predictionService({
      model,
      observations: new DecisionObservationService(cutoffStore),
    })
    const { capture, snapshot } = await currentCapture()
    expect(snapshot.revisionToken).toContain('.123456')
    const request = {
      tenantId,
      userId,
      proposalId,
      expectedRevision: capture.expectedRevision,
      expectedSourceHash: capture.expectedSourceHash,
    }

    await expect(predictions.captureProposal(request)).resolves.toBe('recorded')
    await expect(predictions.captureProposal(request)).resolves.toBe('already_recorded')
    expect(modelCalls).toBe(1)

    const prediction = await observation(capture.idempotencyKey)
    expect(prediction).toMatchObject({
      actual_choice: null,
      decision_context_hash: capture.decisionContextHash,
      occurred_at_token: cutoffStore.cutoffToken,
      predicted_choice: 'rejected',
      source_refs: capture.sourceRefs,
      situation_json: {
        proposal: { proposal_revision: snapshot.revisionToken },
      },
    })
    expect(prediction?.capture_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(prediction?.predicted_at_token).not.toBeNull()
    const chronology = await sql<{ cutoff_precedes_prediction: boolean }>`
      SELECT occurred_at < predicted_at AS cutoff_precedes_prediction
        FROM public.decision_observation
       WHERE tenant_id = ${tenantId}::uuid
         AND idempotency_key = ${capture.idempotencyKey}
    `.execute(db)
    expect(chronology.rows[0]?.cutoff_precedes_prediction).toBe(true)

    await proposalService.accept(proposalId, userId)
    const decided = await observation(capture.idempotencyKey)
    expect(decided).toMatchObject({
      actual_choice: 'accepted',
      predicted_choice: 'rejected',
      surprise_score: 1,
      source_refs: capture.sourceRefs,
    })
    expect(modelCalls).toBe(1)
  })

  it('keeps an owner choice when a provider result arrives late and discards that stale prediction', async () => {
    let markStarted!: () => void
    let resolvePrediction!: (value: { choice: 'accepted'; modelVersion: string }) => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const model: ReviewCenterPredictionModel = {
      predict: async () => {
        markStarted()
        return new Promise((resolve) => {
          resolvePrediction = resolve
        })
      },
    }
    const predictions = predictionService({ model })
    const { capture } = await currentCapture()
    const job = predictions.captureProposal({
      tenantId,
      userId,
      proposalId,
      expectedRevision: capture.expectedRevision,
      expectedSourceHash: capture.expectedSourceHash,
    })

    await started
    await proposalService.accept(proposalId, userId)
    resolvePrediction({ choice: 'accepted', modelVersion: 'fixture-late-model-v1' })

    await expect(job).resolves.toBe('stale')
    const row = await observation(capture.idempotencyKey)
    expect(row).toMatchObject({
      actual_choice: 'accepted',
      decision_context_hash: null,
      predicted_at_token: null,
      predicted_choice: null,
      source_refs: capture.sourceRefs,
    })
  })

  it('denies unauthorized opens and records an action from the locked current revision after a stale preflight', async () => {
    let modelCalls = 0
    const model: ReviewCenterPredictionModel = {
      async predict() {
        modelCalls += 1
        return { choice: 'accepted', modelVersion: 'fixture-never-called-v1' }
      },
    }
    const deniedPredictions = predictionService({
      model,
      authorize: async () => false,
    })
    const before = await currentCapture()
    const request = {
      tenantId,
      userId,
      proposalId,
      expectedRevision: before.capture.expectedRevision,
      expectedSourceHash: before.capture.expectedSourceHash,
    }

    await expect(deniedPredictions.captureProposal(request)).resolves.toBe('stale')
    const tenantScopedPredictions = predictionService({ model, authorize: async () => true })
    await expect(
      tenantScopedPredictions.captureProposal({
        ...request,
        tenantId: otherTenantId,
      })
    ).resolves.toBe('stale')
    expect(modelCalls).toBe(0)
    expect(await observation(before.capture.idempotencyKey)).toBeNull()

    await sql`
      UPDATE public.ai_proposal
         SET final_text = 'Changed after the visible-card preflight',
             updated_at = '2026-10-07 15:04:05.654321+00'::timestamptz
       WHERE tenant_id = ${tenantId}::uuid AND id = ${proposalId}::uuid
    `.execute(db)
    const afterChange = await currentCapture()
    expect(afterChange.snapshot.revisionToken).toContain('.654321')
    const stalePredictions = predictionService({ model })
    await expect(stalePredictions.captureProposal(request)).resolves.toBe('stale')
    expect(modelCalls).toBe(0)
    await proposalService.accept(proposalId, userId)

    const lockedSourceDecision = await observation(afterChange.capture.idempotencyKey)
    expect(lockedSourceDecision).toMatchObject({
      actual_choice: 'accepted',
      decision_context_hash: null,
      predicted_choice: null,
      source_refs: afterChange.capture.sourceRefs,
      situation_json: {
        proposal: {
          final_text: 'Changed after the visible-card preflight',
          proposal_revision: afterChange.snapshot.revisionToken,
        },
      },
    })
    expect(lockedSourceDecision?.source_refs).not.toEqual(before.capture.sourceRefs)
    expect(modelCalls).toBe(0)
  })

  it('captures a rejection and rationale without resolving a model', async () => {
    const { capture } = await currentCapture()

    await proposalService.reject(proposalId, 'The proposed wording is not appropriate.', userId)

    const rejected = await observation(capture.idempotencyKey)
    expect(rejected).toMatchObject({
      actual_choice: 'rejected',
      decision_context_hash: null,
      predicted_choice: null,
      source_refs: capture.sourceRefs,
    })
    const stored = await sql<{ explicit_rationale: string | null }>`
      SELECT explicit_rationale
        FROM public.decision_observation
       WHERE tenant_id = ${tenantId}::uuid
         AND idempotency_key = ${capture.idempotencyKey}
    `.execute(db)
    expect(stored.rows[0]?.explicit_rationale).toBe('The proposed wording is not appropriate.')
    const attempts = await db
      .selectFrom('ai_provider_attempt')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('logical_request_id', '=', capture.idempotencyKey)
      .execute()
    expect(attempts).toEqual([])
  })

  it('keeps proposal choice committed when the optional observation insert fails inside its savepoint', async () => {
    const suffix = tenantId.replaceAll('-', '')
    const triggerName = `l08_fail_proposal_observation_${suffix}`
    const functionName = `${triggerName}_fn`
    await sql
      .raw(
        `
      CREATE FUNCTION public.${functionName}() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tenant_id = '${tenantId}'::uuid THEN
          RAISE EXCEPTION 'fixture observation capture failure' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$
    `
      )
      .execute(db)
    await sql
      .raw(
        `
      CREATE TRIGGER ${triggerName}
      BEFORE INSERT ON public.decision_observation
      FOR EACH ROW EXECUTE FUNCTION public.${functionName}()
    `
      )
      .execute(db)

    try {
      await expect(proposalService.accept(proposalId, userId)).resolves.toMatchObject({
        status: 'accepted',
      })
      const rows = await db
        .selectFrom('decision_observation')
        .select('decision_id')
        .where('tenant_id', '=', tenantId)
        .execute()
      expect(rows).toEqual([])
      await expect(
        db
          .selectFrom('ai_proposal')
          .select('status')
          .where('id', '=', proposalId)
          .executeTakeFirst()
      ).resolves.toMatchObject({ status: 'accepted' })
    } finally {
      await sql.raw(`DROP TRIGGER ${triggerName} ON public.decision_observation`).execute(db)
      await sql.raw(`DROP FUNCTION public.${functionName}()`).execute(db)
    }
  })

  it('stores correction against the frozen pre-edit source and records a distinct null-outcome edit event', async () => {
    const { capture: priorCapture, snapshot: priorSnapshot } = await currentCapture()
    await proposalService.update(
      proposalId,
      { final_text: 'Corrected message', was_edited: true },
      userId
    )
    const afterSnapshot = await readProposalReviewSnapshot(db, proposalId, tenantId)
    if (!afterSnapshot) throw new Error('Edited proposal review fixture was not readable.')
    const edit = await db
      .selectFrom('learning_event')
      .select('label_json')
      .where('tenant_id', '=', tenantId)
      .where('target_id', '=', proposalId)
      .where('event_type', '=', 'proposal.edited')
      .executeTakeFirst()
    const corrected = await observation(priorCapture.idempotencyKey)

    expect(corrected).toMatchObject({
      actual_choice: 'corrected',
      decision_context_hash: null,
      predicted_choice: null,
      source_refs: priorCapture.sourceRefs,
      situation_json: {
        proposal: {
          final_text: null,
          proposal_revision: priorSnapshot.revisionToken,
        },
      },
    })
    expect(edit?.label_json).toMatchObject({
      event_type: 'proposal.edited',
      prior_snapshot_revision: priorSnapshot.revisionToken,
      prior_snapshot_hash: hashProposalReviewSnapshot(
        priorSnapshot.proposal,
        priorSnapshot.revisionToken
      ),
      outcome_class: null,
    })
    expect(edit?.label_json.new_snapshot_revision).toBe(afterSnapshot.revisionToken)
    expect(edit?.label_json.new_snapshot_hash).toBe(
      hashProposalReviewSnapshot(afterSnapshot.proposal, afterSnapshot.revisionToken)
    )
  })
})
