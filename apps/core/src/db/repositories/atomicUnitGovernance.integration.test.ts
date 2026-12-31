import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { PreparedObjectMetadataService } from '../../services/prepared-metadata/PreparedObjectMetadataService'
import { bytes, emptyJsonObject, insertAtomicUnitAssessment, jsonText } from '../../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import { ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL } from '../../services/atomic-units/policies/AtomicUnitAuthorityPolicy'
import type { AtomicUnitGovernedActionInput } from '../../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { CHAT_AGREEMENT_CORRECTION_REVISION, OWN_STATEMENT_WITHDRAWAL_REVISION } from '../../services/atomic-units/AtomicUnitOwnStatementWithdrawalPolicy'
import { CHAT_MEMORY_AGREEMENT_PRODUCER } from '../../services/atomic-units/AtomicUnitTypes'
import { assertGovernedTargetReadable, hasFreshAgreementReplacement, KyselyAtomicUnitGovernedSemanticAdapter, settleContestedHeads } from './atomicUnitGovernance'

const workspace = '00000000-0000-0000-0000-000000000000'
const enabled = process.env.SARA_INTEGRATION_TESTS === '1'
let db: Kysely<Database> | undefined
afterAll(async () => { await db?.destroy() })

describe.skipIf(!enabled)('settle contested atomic-unit heads', () => {
  it.each([2, 1, 0])('keeps %i remaining sides correctly, preserving the trash', async remaining => {
    db ??= createTestDb()
    const rollback = new Error('rollback fixture')
    try {
      await db.transaction().execute(async (trx: Transaction<Database>) => {
        const tenantId = randomUUID(), userId = randomUUID(), groupId = randomUUID()
        const units = [randomUUID(), randomUUID()], key = bytes(), originalOp = randomUUID()
        await ensureTenant(trx, tenantId)
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
        const subject = await new PreparedObjectMetadataService(trx).registerObjectRef({ tenantId,
          objectType: 'tenant', objectId: tenantId, sourceKind: 'user_created', sourcePayload: { fixture: true } })
        const assessments: string[] = []
        for (const unit of units) {
          await trx.insertInto('atomic_unit').values({ id: unit, tenant_id: tenantId, workspace_key: workspace,
            subject_object_ref_id: subject.id, primary_scope_object_ref_id: subject.id, unit_type: 'observation',
            label_key: ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL, label_schema_version: 1, value_type: 'string',
            value_json: jsonText('TEST contradiction'), qualifier_schema_version: 1, qualifiers_json: emptyJsonObject,
            observed_at: new Date(), semantic_fingerprint: bytes(), canonical_meaning_hash: bytes(),
            fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(),
            creation_operation_id: randomUUID(), sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
          assessments.push(await insertAtomicUnitAssessment(trx, { tenantId, unitId: unit }))
          await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
            unit_id: unit, unit_sequence: 1, next_state: 'inactive', transition_type: 'created', reason_code: 'TEST',
            actor_type: 'system', transition_operation_id: randomUUID(), effective_at: new Date() } as never).execute()
          await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
            unit_id: unit, unit_sequence: 2, previous_state: 'inactive', next_state: 'contradicted',
            transition_type: 'contradicted', contradiction_group_id: groupId, reason_code: 'TEST', actor_type: 'system',
            transition_operation_id: randomUUID(), effective_at: new Date() } as never).execute()
        }
        await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
          unit_id: units[0], unit_sequence: 3, previous_state: 'inactive', next_state: 'contradicted',
          transition_type: 'head_contested', reason_code: 'TEST', actor_type: 'system', contradiction_group_id: groupId,
          transition_operation_id: originalOp, affected_head_key: key, expected_head_version: 0, resulting_head_version: 1,
          new_head_contradiction_group_id: groupId, new_head_exposure_state: 'contested', effective_at: new Date() } as never).execute()
        await trx.insertInto('atomic_unit_head').values({ tenant_id: tenantId, workspace_key: workspace,
          subject_object_ref_id: subject.id, primary_scope_object_ref_id: subject.id, label_key: ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL,
          label_semantic_major_version: 1, cardinality_key: 'singleton', head_key_hash: key, current_unit_id: null,
          current_assessment_id: null, contradiction_group_id: groupId, exposure_state: 'contested', head_version: 1,
          winning_operation_id: originalOp } as never).execute()
        for (const unit of units.slice(remaining)) {
          await sql`INSERT INTO public.atomic_unit_trash (tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed)
            VALUES (${tenantId}::uuid,${workspace}::uuid,${unit}::uuid,NOW(),${userId}::uuid,NOW()+interval '30 days',${randomUUID()}::uuid,'[]'::jsonb,false)`.execute(trx)
        }
        await settleContestedHeads(trx, { tenantId, unitId: units[1]!, operationId: randomUUID(),
          actor: 'deterministic_runtime', reasonCode: 'TEST' })
        const head = await trx.selectFrom('atomic_unit_head').select(['exposure_state','current_unit_id',
          'current_assessment_id','contradiction_group_id','head_version']).where('tenant_id','=',tenantId).executeTakeFirstOrThrow()
        expect(head).toMatchObject({ exposure_state: remaining === 2 ? 'contested' : remaining === 1 ? 'active' : 'inactive',
          current_unit_id: remaining === 1 ? units[0] : null, current_assessment_id: remaining === 1 ? assessments[0] : null,
          contradiction_group_id: remaining === 2 ? groupId : null, head_version: remaining === 2 ? 1 : 2 })
        const trash = await trx.selectFrom('atomic_unit_trash').select('unit_id').where('tenant_id','=',tenantId).where('deleted_at','is not',null).execute()
        expect(trash.map(row => row.unit_id).sort()).toEqual(units.slice(remaining).sort())
        if (remaining === 1) {
          const lifecycle = await trx.selectFrom('atomic_unit_transition').select('next_state').where('tenant_id','=',tenantId)
            .where('unit_id','=',units[0]!).where('affected_head_key','is',null).orderBy('unit_sequence','desc').executeTakeFirstOrThrow()
          expect(lifecycle.next_state).toBe('active')
        }
        throw rollback
      })
      throw new Error('Fixture transaction unexpectedly committed')
    } catch (error) { if (error !== rollback) throw error }
  })
})

describe.skipIf(!enabled)('AU7 agreement confirmation authority', () => {
  it.each([
    { name: 'own agreement with a run, turn and proposal', allowed: true },
    { name: 'own attributed agreement', attributed: true, allowed: true },
    { name: 'another member confirmed the agreement', otherConfirmer: true, allowed: false },
    { name: 'the confirmation thread is not private', shared: true, allowed: false },
    { name: 'the confirmation is excluded from AI context', noContext: true, allowed: false },
    { name: 'the proposal belongs to another thread', foreignProposal: true, allowed: false },
    { name: 'an own-statement fact has an assistant source', ownStatementOnly: true, allowed: false },
  ])('$name', async scenario => {
    db ??= createTestDb()
    const rollback = new Error('rollback fixture')
    await expect(db.transaction().execute(async trx => {
      // These persisted AU7 revisions apply to the owner tenant on the normal adapter path.
      const tenantId = '00000000-0000-4000-8000-000000000001'
      const userId = randomUUID(), otherUserId = randomUUID(), unitId = randomUUID(), operationId = randomUUID()
      const threadId = randomUUID(), proposalThreadId = scenario.foreignProposal ? randomUUID() : threadId
      const confirmationId = randomUUID(), proposalId = randomUUID()
      const agentId = randomUUID(), sessionId = randomUUID(), turnId = randomUUID(), runId = randomUUID()
      const confirmerId = scenario.otherConfirmer ? otherUserId : userId
      const confirmedBy = scenario.attributed ? 'owner_attributed' : 'owner'
      const labelKey = scenario.ownStatementOnly ? 'chat.source_fact' : 'chat.confirmed_decision'
      const revision = scenario.ownStatementOnly ? OWN_STATEMENT_WITHDRAWAL_REVISION : CHAT_AGREEMENT_CORRECTION_REVISION
      const objectFamily = scenario.ownStatementOnly ? 'user' : 'chat_thread'
      const expectedHeadVersions = { [bytes().toString('hex')]: 1 }
      const scope: AtomicUnitGovernedActionInput['scope'] = { tenantId, objectFamily, labelKey, consumerId: 's12-test', profileId: 's12-test',
        sourceClass: 'user_created', capabilityId: 's12-test', capabilityVersion: '1.0.0' }

      await ensureTenant(trx, tenantId)
      await sql`INSERT INTO auth.users (id, email)
        VALUES (${userId}::uuid, ${`${userId}@example.test`}), (${otherUserId}::uuid, ${`${otherUserId}@example.test`})`.execute(trx)
      await sql`INSERT INTO public.user_roles (tenant_id, user_id, role)
        VALUES (${tenantId}::uuid, ${userId}::uuid, 'admin'), (${tenantId}::uuid, ${otherUserId}::uuid, 'user')`.execute(trx)
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
      await sql`INSERT INTO public.chat_threads (id, tenant_id, owner_user_id, visibility)
        VALUES (${threadId}::uuid, ${tenantId}::uuid, ${userId}::uuid, ${scenario.shared ? 'tenant' : 'private'}),
          (${proposalThreadId}::uuid, ${tenantId}::uuid, ${userId}::uuid, 'private')
        ON CONFLICT (id) DO NOTHING`.execute(trx)
      await sql`INSERT INTO public.chat_messages (id, thread_id, role, content, ai_context_enabled, message_params)
        VALUES (${confirmationId}::uuid, ${threadId}::uuid, 'user', 'TEST confirmed', ${!scenario.noContext},
            ${jsonText({ sender: { class: confirmedBy } })}),
          (${proposalId}::uuid, ${proposalThreadId}::uuid, 'assistant', 'TEST proposal', true, '{}'::jsonb)`.execute(trx)
      await sql`INSERT INTO public.agent (id, tenant_id, name, role, agent_key, display_name)
        VALUES (${agentId}::uuid, ${tenantId}::uuid, 'S12 test', 'communicator', ${`s12-test-${agentId}`}, 'S12 test')`.execute(trx)
      await sql`INSERT INTO public.agent_session (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
        VALUES (${sessionId}::uuid, ${tenantId}::uuid, 'chat', 'chat_thread', ${threadId}::uuid, ${agentId}::uuid)`.execute(trx)
      await sql`INSERT INTO public.chat_turn (id, tenant_id, thread_id, user_message_id, requested_by_user_id, agent_id, agent_session_id)
        VALUES (${turnId}::uuid, ${tenantId}::uuid, ${threadId}::uuid, ${confirmationId}::uuid,
          ${confirmerId}::uuid, ${agentId}::uuid, ${sessionId}::uuid)`.execute(trx)
      await sql`INSERT INTO public.agent_session_run (id, session_id, tenant_id, run_type, chat_turn_id)
        VALUES (${runId}::uuid, ${sessionId}::uuid, ${tenantId}::uuid, 'chat', ${turnId}::uuid)`.execute(trx)

      const metadata = new PreparedObjectMetadataService(trx)
      const register = (objectType: string, objectId: string, creatorUserId?: string) =>
        metadata.registerObjectRef({ tenantId, objectType, objectId, ownerUserId: userId, creatorUserId,
          visibilityScope: 'scope', sourceKind: creatorUserId ? 'user_created' : 'system_created',
          sourcePayload: { fixture: objectId } })
      const thread = await register('chat_thread', threadId, userId)
      const confirmation = await register('chat_message', confirmationId, confirmerId)
      const proposal = await register('chat_message', proposalId)
      const turn = await register('chat_turn', turnId)
      const run = await register('chat_run', runId)
      await trx.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId, workspace_key: workspace,
        subject_object_ref_id: thread.id, primary_scope_object_ref_id: thread.id,
        unit_type: scenario.ownStatementOnly ? 'observation' : 'decision', label_key: labelKey, label_schema_version: 2,
        value_type: scenario.ownStatementOnly ? 'string' : 'structured',
        value_json: jsonText(scenario.ownStatementOnly ? 'TEST proposal'
          : { schema_id: 'decision.v1', fields: { summary: 'TEST proposal' } }),
        qualifier_schema_version: 1, qualifiers_json: scenario.ownStatementOnly ? emptyJsonObject :
          jsonText({ schema_id: 'agreement.v1', schema_version: 1, fields: {
            confirmation: 'confirmed', confirmed_by_class: confirmedBy } }),
        observed_at: new Date(), semantic_fingerprint: bytes(), canonical_meaning_hash: bytes(),
        fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(),
        creation_operation_id: randomUUID(), sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()

      for (const [source, evidenceRole] of [[confirmation, 'independent_confirmation'], [proposal, 'supporting'],
        ...(scenario.ownStatementOnly ? [] : [[turn, 'contextual'], [run, 'contextual']] as const)] as const) {
        const hash = Buffer.from(source.source_hash, 'hex')
        const address = bytes()
        await sql`INSERT INTO public.atomic_unit_derivation_source
          (tenant_id, unit_id, source_object_ref_id, source_version, source_hash, canonical_address_hash,
            consumption_role, observed_at, sensitivity, origin_operation_id)
          VALUES (${tenantId}::uuid, ${unitId}::uuid, ${source.id}::uuid, ${String(source.source_version)}, ${hash},
            ${address}, 'derivation', now(), 'internal', ${operationId}::uuid)`.execute(trx)
        await sql`INSERT INTO public.atomic_unit_evidence
          (tenant_id, unit_id, evidence_object_ref_id, source_version, source_hash, canonical_address_hash, locator_type,
            locator_json, evidence_role, visibility_scope, sensitivity, trust_tier, observed_at, origin_operation_id)
          VALUES (${tenantId}::uuid, ${unitId}::uuid, ${source.id}::uuid, ${String(source.source_version)}, ${hash}, ${address},
            'whole_object', '{}'::jsonb, ${evidenceRole}, 'scope', 'internal', 'first_party', now(), ${operationId}::uuid)`.execute(trx)
      }

      const decision = await sql<{ id: string }>`INSERT INTO public.atomic_unit_au7_governance_decision
        (tenant_id, consumer_id, object_family, profile_id, label_key, source_class, capability_id, capability_version,
          stage, enabled, decision_revision, evidence_hash, allowed_operations, decided_by)
        VALUES (${tenantId}::uuid, ${scope.consumerId}, ${objectFamily}, ${scope.profileId}, ${labelKey}, ${scope.sourceClass},
          ${scope.capabilityId}, ${scope.capabilityVersion}, 'default', true, ${revision}, ${bytes().toString('hex')},
          ARRAY['governed_update'], 'operator') RETURNING id`.execute(trx)
      await sql`INSERT INTO public.atomic_unit_governed_action
        (tenant_id, operation_id, request_id, action, target_kind, target_id, actor_user_id, governance_decision_id,
          expected_policy_revision, expected_head_versions, scope_json, payload_json, payload_hash)
        VALUES (${tenantId}::uuid, ${operationId}::uuid, ${operationId}, 'retract', 'unit', ${unitId}::uuid, ${userId}::uuid,
          ${decision.rows[0]!.id}::uuid, ${revision}, ${jsonText(expectedHeadVersions)}, ${jsonText(scope)},
          '{}'::jsonb, ${bytes().toString('hex')})`.execute(trx)
      await sql`INSERT INTO public.atomic_unit_trash
        (tenant_id, workspace_key, unit_id, deleted_at, deleted_by, purge_at, operation_id, heads_json, lifecycle_changed)
        VALUES (${tenantId}::uuid, ${workspace}::uuid, ${unitId}::uuid, now(), ${userId}::uuid, now() + interval '30 days',
          ${operationId}::uuid, '[]'::jsonb, false)`.execute(trx)

      // Both policies authorize before the exact-retry path, so only admitted callers can reach it.
      Object.defineProperty(trx, 'transaction', {
        value: () => ({ execute: (work: (transaction: Transaction<Database>) => unknown) => work(trx) }),
      })
      const input: AtomicUnitGovernedActionInput = { action: 'retract', scope, tenantId, actorUserId: userId,
        targetKind: 'unit', targetId: unitId, requestId: operationId, reasonCode: 'USER_WITHDREW',
        expectedRevision: null, expectedPolicyRevision: revision, expectedHeadVersions,
        correctionText: null, proposedScope: null, canonicalUpdate: null }
      const action = new KyselyAtomicUnitGovernedSemanticAdapter(trx).apply(input, operationId)
      if (scenario.allowed) {
        await expect(action).resolves.toMatchObject({ status: 'unit_retract', details: { exactRetry: true } })
        // Ordinary policies must check all sources too, even without the special agreement revision.
        await expect(assertGovernedTargetReadable(trx, { ...input, actorUserId: otherUserId }))
          .rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
        await sql`UPDATE chat_messages SET ai_context_enabled=false WHERE id=${proposalId}::uuid`.execute(trx)
        await expect(assertGovernedTargetReadable(trx, input)).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
      } else {
        await expect(action).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED', statusCode: 403,
          message: 'The original evidence does not prove your own current chat statement.' })
      }
      throw rollback
    })).rejects.toBe(rollback)
  })
})

describe.skipIf(!enabled)('AU7 agreement replacement freshness', () => {
  it('accepts a savepoint activation and rejects an earlier activation, foreign confirmation, and duplicate merge', async () => {
    const testDb = db ??= createTestDb()
    const tenantId = randomUUID()
    const actorUserId = randomUUID()
    const reasonMessageId = randomUUID()
    const input = { tenantId, actorUserId, reasonMessageId }

    try {
      const replacementId = await testDb.transaction().execute(async trx => {
        await ensureTenant(trx, tenantId)
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
        const metadata = new PreparedObjectMetadataService(trx)
        const subject = await metadata.registerObjectRef({ tenantId, objectType: 'tenant',
          objectId: tenantId, sourceKind: 'user_created', sourcePayload: { fixture: true } })
        const confirmation = await metadata.registerObjectRef({ tenantId, objectType: 'chat_message',
          objectId: reasonMessageId, sourceKind: 'user_created', sourcePayload: { fixture: true } })
        const { rows: [clock] } = await sql<{ created_at: Date }>`
          SELECT date_trunc('milliseconds', transaction_timestamp()) AS created_at
        `.execute(trx)
        const createdAt = clock!.created_at
        const sourceHash = Buffer.from(confirmation.source_hash, 'hex')
        const sourceVersion = String(confirmation.source_version)
        const meaning = {
          tenant_id: tenantId, workspace_key: workspace,
          subject_object_ref_id: subject.id, primary_scope_object_ref_id: subject.id,
          unit_type: 'decision', label_key: 'chat.confirmed_decision', label_schema_version: 2,
          value_type: 'structured', value_json: { schema_id: 'decision.v1', fields: { summary: 'TEST replacement' } },
          qualifier_schema_version: 1, qualifiers_json: { schema_id: 'agreement.v1', schema_version: 1,
            fields: { confirmation: 'confirmed', confirmed_by_class: 'owner' } },
          observed_at: createdAt, fingerprint_contract_version: 1, sensitivity: 'internal',
        } as const
        const materialize = async (outcome: 'activated' | 'duplicate_merged') => {
          const candidateId = randomUUID(), unitId = randomUUID(), operationId = randomUUID()
          const fingerprint = { semantic_fingerprint: bytes(), canonical_meaning_hash: bytes() }
          await trx.insertInto('atomic_unit_candidate').values({ ...meaning, ...fingerprint,
            id: candidateId, created_at: createdAt, expires_at: new Date(createdAt.getTime() + 60_000),
            extractor_kind: 'deterministic', extractor_version: 'test', support_proposal: 'supported',
            persistence_intent: 'object_scoped', proposal_reason_code: 'TEST', trust_tier: 'first_party',
            inherited_policy_json: { producer_key: CHAT_MEMORY_AGREEMENT_PRODUCER,
              source_actor_user_id: actorUserId, confirmation_message_id: reasonMessageId },
            producer_idempotency_key: bytes(), source_set_hash: bytes(), evidence_set_hash: bytes(),
            expected_source_count: 1, expected_evidence_count: 0,
          }).execute()
          await trx.insertInto('atomic_unit_candidate_source').values({ tenant_id: tenantId,
            candidate_id: candidateId, candidate_created_at: createdAt, source_object_ref_id: confirmation.id,
            source_version: sourceVersion, source_hash: sourceHash, source_role: 'origin', observed_at: createdAt,
            policy_snapshot_json: {}, sensitivity: 'internal', canonical_address_hash: bytes(),
          }).execute()
          await sql`SELECT public.atomic_unit_seal_candidate_v1(${tenantId}::uuid, ${workspace}::uuid,
            ${candidateId}::uuid, ${createdAt}::timestamptz)`.execute(trx)
          await trx.insertInto('atomic_unit').values({ ...meaning, ...fingerprint, id: unitId,
            creation_origin_kind: 'candidate', creation_origin_ref: candidateId,
            creation_operation_id: operationId, retention_class: 'tenant_memory',
          }).execute()
          const assessmentId = await insertAtomicUnitAssessment(trx, { tenantId, unitId })
          await trx.insertInto('atomic_unit_materialization_operation').values({ tenant_id: tenantId,
            workspace_key: workspace, candidate_id: candidateId, candidate_created_at: createdAt,
            reconciliation_policy_version: 'test', target_head_key: bytes(), outcome, reason_code: 'TEST',
            unit_id: unitId, assessment_id: assessmentId, operation_id: operationId, outcome_hash: bytes(),
          }).execute()
          await sql`INSERT INTO public.atomic_unit_evidence
            (tenant_id, unit_id, evidence_object_ref_id, source_version, source_hash, canonical_address_hash, locator_type,
              locator_json, evidence_role, visibility_scope, sensitivity, trust_tier, observed_at, origin_operation_id)
            VALUES (${tenantId}::uuid, ${unitId}::uuid, ${confirmation.id}::uuid, ${sourceVersion}, ${sourceHash}, ${bytes()},
              'whole_object', '{}'::jsonb, 'independent_confirmation', 'tenant', 'internal', 'first_party',
              ${createdAt}, ${operationId}::uuid)`.execute(trx)
          return unitId
        }

        await sql`SAVEPOINT agreement_effect`.execute(trx)
        const replacementId = await materialize('activated')
        const duplicateId = await materialize('duplicate_merged')
        await sql`RELEASE SAVEPOINT agreement_effect`.execute(trx)
        const savepointRow = await sql<{ from_savepoint: boolean }>`
          SELECT xmin <> pg_current_xact_id_if_assigned()::xid AS from_savepoint
          FROM public.atomic_unit WHERE tenant_id=${tenantId}::uuid AND id=${replacementId}::uuid
        `.execute(trx)
        expect(savepointRow.rows[0]?.from_savepoint).toBe(true)
        await expect(hasFreshAgreementReplacement(trx, input, replacementId)).resolves.toBe(true)
        await expect(hasFreshAgreementReplacement(trx, { ...input, reasonMessageId: randomUUID() }, replacementId)).resolves.toBe(false)
        await expect(hasFreshAgreementReplacement(trx, input, duplicateId)).resolves.toBe(false)
        return replacementId
      })

      await testDb.transaction().execute(async trx => {
        await sql`SELECT txid_current()`.execute(trx)
        await expect(hasFreshAgreementReplacement(trx, input, replacementId)).resolves.toBe(false)
      })
    } finally {
      await testDb.transaction().execute(async trx => {
        await trx.deleteFrom('atomic_unit_evidence').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('atomic_unit_materialization_operation').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('atomic_unit_assessment').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('atomic_unit').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('atomic_unit_candidate_source').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('atomic_unit_candidate').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
        await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
      })
    }
  })
})
