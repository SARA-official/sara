import { readKnowledge, withPointParents } from './knowledgeRead'
import { chatSourceAdmissionSql } from '../../services/chat/ChatMessageSender'
/** Canonical, typed atomic-unit governance persistence operations.
 * Existing authorization fences and transaction/lock order remain part of each operation. */
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { CHAT_NOTE_RETIREMENT_SCOPE, isOwnedChatNoteRetraction, readChatNoteHistoricalCorrectionState } from '../../services/atomic-units/ChatNoteRetractionPolicy'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import { OWN_STATEMENT_WITHDRAWAL_REVISION, OWN_RUN_FACT_WITHDRAWAL_REVISION,
  OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION, CHAT_AGREEMENT_CORRECTION_REVISION, CHAT_AGREEMENT_CORRECTION_REVERT_REVISION, OWN_SOURCE_FACT_CORRECTION_REVISION,
  OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION, OWNER_SOURCE_FACT_CORRECTION_SCOPE } from '../../services/atomic-units/AtomicUnitOwnStatementWithdrawalPolicy'
import { candidateSourcesReadable, memoryObjectReadable, MemoryFirewallService } from '../../services/memory/MemoryFirewallService'
import { resolvePreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import { SemanticSourceAdmissionService } from '../../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { createKyselySemanticSourceAdmissionReadRepository } from '../../services/semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository'
import { mailboxReadSourcePredicate } from '../../services/MailboxReadAccess'
import { emailMessageCorrespondencePredicate } from '../../services/MailIdentityService'
import { redactSensitiveText } from '../../services/logging/SensitiveLogRedaction'
import type {
  AtomicUnitGovernedActionInput,
  AtomicUnitGovernedSemanticPort,
  AtomicUnitGovernedSemanticResult,
} from '../../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { AtomicUnitGovernedActionError } from '../../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { createAtomicUnitFingerprintRuntime } from '../../services/atomic-units/AtomicUnitRuntimeFactory'
import {
  KyselyAtomicUnitPersistenceAdapter,
  canonicalJson,
  stableHash,
  stableOperationId,
  copyAtomicUnitLineage,
  type AtomicObjectRef,
} from '../../services/atomic-units/AtomicUnitStore'
import { AtomicUnitPayloadRowCodec } from '../../services/atomic-units/AtomicUnitPayloadRowCodec'
import { AtomicUnitPayloadCipherAdapter } from '../../services/atomic-units/AtomicUnitPayloadCipherAdapter'
import {
  agreementQualifierSchema,
  CHAT_MEMORY_AGREEMENT_PRODUCER,
  DecisionStructuredValueSchema,
  CommitmentStructuredValueSchema,
  DevStatementQualifierSetSchema,
  ScopeClassSchema,
  ScopeRefSchema,
  PreferenceStructuredValueSchema,
  SaraWorkingNoteStructuredValueSchema,
  SourceLiteralStructuredValueSchema,
  StringValueSchema,
  type AssertionMeaning,
  type ScopeRef,
} from '../../services/atomic-units/AtomicUnitTypes'
import { ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL } from '../../services/atomic-units/policies/AtomicUnitAuthorityPolicy'

/*
 * Row locks: only `atomic_unit_head` (FOR UPDATE) and `object_ref` (FOR SHARE OF) are locked here.
 * `atomic_unit`, `atomic_unit_transition`, `atomic_unit_assessment` and `atomic_unit_governed_action`
 * are app-append-only: `sara_app` holds SELECT+INSERT and no UPDATE/DELETE, and RLS gives it no
 * UPDATE policy there. Postgres requires UPDATE privilege (and a passing UPDATE policy) for any
 * FOR SHARE/FOR UPDATE, so locking those rows failed live with `permission denied` (wiki 1.9,
 * 2026-10-16) -- and it protected nothing: no runtime writer can change or delete those rows, and a
 * row lock never blocks the INSERTs a concurrent action would make. Concurrent actions on the same
 * unit or operation are serialized by the two advisory locks `apply` takes first, the head
 * FOR UPDATE, and the head trigger's transition fence. Do not add row locks on those tables.
 */
const GOVERNANCE_PREPARED_MEMORY_CANDIDATE_COLUMNS = ['id', 'tenant_id', 'object_ref_id', 'memory_type', 'memory_text', 'confidence_score', 'candidate_status', 'candidate_source', 'evidence', 'ai_knowledge_record_id', 'schema_version', 'source_hash', 'idempotency_key', 'policy_state', 'sensitive_category', 'review_required', 'reviewed_by', 'reviewed_at', 'rejection_reason', 'contradiction_refs', 'source_refs', 'valid_from', 'valid_until', 'decay_after', 'supersedes_candidate_id', 'invalidated_at', 'created_at', 'updated_at'] as const
const GOVERNANCE_PREPARED_OBJECT_RELATION_CANDIDATE_COLUMNS = ['id', 'tenant_id', 'source_object_ref_id', 'target_object_ref_id', 'target_object_type', 'target_object_id', 'relation_type', 'relation_label', 'confidence_score', 'candidate_status', 'candidate_source', 'evidence', 'promoted_relationship_id', 'target_label', 'verified_snippet_ids', 'conflict_flags', 'reasoning_summary', 'schema_version', 'resolution_tier', 'source_hash', 'idempotency_key', 'policy_state', 'reviewed_by', 'reviewed_at', 'rejection_reason', 'supersedes_candidate_id', 'invalidated_at', 'expires_at', 'created_at', 'updated_at'] as const
const GOVERNANCE_PREPARED_CANDIDATE_REVIEW_EVENT_COLUMNS = ['id', 'tenant_id', 'candidate_kind', 'candidate_id', 'action', 'actor_user_id', 'reason', 'decision_json', 'created_at'] as const
const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
/** Must equal ObjectWikiRenderer.OWNER_CORRECTION_LIMITATION: the wiki renders such units verbatim. */
const OWNER_CORRECTION_LIMITATION = 'OWNER_CORRECTION'
const USER_PREFERENCE_LABELS = new Set([
  'user.terminology_preference',
  'user.scheduling_preference',
  'user.communication_preference',
  'user.weekly_priority',
])
type QueryDb = Kysely<Database> | Transaction<Database>
type TransactionDb = Transaction<Database>

export const CHAT_RULE_SCOPE_REINTERPRETATION = 'CHAT_RULE_SCOPE_REINTERPRETATION_V1'
export interface LegacyChatRuleScopeTarget {
  tenantId: string; userId: string; unitId: string; before: Date
}
export function legacyChatRuleHasTestMarker(sources:readonly {title:string|null;test_origin:boolean}[]) {
  return sources.some(source=>source.test_origin||/\bTEST(?:\b|[_-])/iu.test(source.title??''))
}

/** Metadata only. AU4 remains the reader of the statement; ChatReadGateway reads its source text. */
export async function readLegacyChatRuleScopeFence(db: QueryDb, input: LegacyChatRuleScopeTarget) {
  db = db.isTransaction ? db : resolveTenantConnection(input.tenantId)
  const unit = await readKnowledge('unit').selectAs(db, 'unit')
    .innerJoin('object_ref as subject', join => join.onRef('subject.id', '=', 'unit.subject_object_ref_id').onRef('subject.tenant_id', '=', 'unit.tenant_id'))
    .innerJoin('object_ref as scope', join => join.onRef('scope.id', '=', 'unit.primary_scope_object_ref_id').onRef('scope.tenant_id', '=', 'unit.tenant_id'))
    .select(['unit.id', 'unit.created_at', 'scope.object_id as thread_id'])
    .where('unit.tenant_id', '=', input.tenantId).where('unit.workspace_key', '=', WORKSPACE_KEY)
    .where('unit.id', '=', input.unitId).where('unit.label_key', '=', 'chat.stable_constraint')
    .where('unit.created_at', '<', input.before).where('subject.object_type', '=', 'user')
    .where('subject.object_id', '=', input.userId).where('scope.object_type', '=', 'chat_thread')
    .where('subject.deleted_at', 'is', null).where('subject.no_ai_usage', '=', false)
    .where('scope.deleted_at', 'is', null).where('scope.no_ai_usage', '=', false).executeTakeFirst()
  if (!unit) throw invalidTarget('Not an available legacy own-user rule with thread scope.')
  const sourceQuery = db.selectFrom(sql<{ source_id: string; message_id: string; source_version: string; source_hash: string; source_text_hash: string;
    current_source_hash: string; title: string | null; test_origin: boolean }>`(
    SELECT source.id::text AS source_id, message.id message_id, source.source_version, encode(source.source_hash,'hex') source_hash,
      ref.source_hash current_source_hash, md5(COALESCE(message.content,'')) source_text_hash, thread.title,
      COALESCE(message.message_params->>'origin','') IN ('acceptance','test') test_origin
    ${readKnowledge('source', 'local').from} source
    JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    JOIN chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
    JOIN chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.unitId}::uuid AND thread.id=${unit.thread_id}::uuid
      AND thread.owner_user_id=${input.userId}::uuid AND thread.visibility='private'
      AND message.role='user' AND message.semantic_type='plain' AND message.deleted_at IS NULL
      AND message.ai_context_enabled AND message.superseded_by_message_id IS NULL
      AND ${chatSourceAdmissionSql('message.message_params')}
      AND ref.creator_user_id=${input.userId}::uuid AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
      AND source.source_version=ref.source_version::text AND encode(source.source_hash,'hex')=ref.source_hash
    ORDER BY source.id
  
)`.as('matched')).select(['source_id', 'message_id', 'source_version', 'source_hash', 'source_text_hash', 'current_source_hash', 'title', 'test_origin'])
  const sources: { message_id: string; source_version: string; source_hash: string; source_text_hash: string; current_source_hash: string; title: string | null; test_origin: boolean }[] = []
  let sourceAfter: string | null = null
  do {
    const page = await keysetPage({ query: sourceQuery, key: 'source_id', after: sourceAfter })
    sources.push(...page.rows.map(({ source_id: _sourceId, ...source }) => source))
    sourceAfter = page.next
  } while (sourceAfter !== null)
  const count = await readKnowledge('source').select(db).select(eb => eb.fn.countAll().as('n'))
    .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', WORKSPACE_KEY)
    .where('unit_id', '=', input.unitId).executeTakeFirstOrThrow()
  if (!sources.length || Number(count.n) !== sources.length) throw stale()
  const headQuery = readKnowledge('head').select(db).select(['head_key_hash', 'head_version', 'current_assessment_id', 'exposure_state'])
    .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', WORKSPACE_KEY)
    .where('current_unit_id', '=', input.unitId).orderBy('head_key_hash')
  const heads: Pick<import('kysely').Selectable<Database['atomic_unit_head']>, 'head_key_hash' | 'head_version' | 'current_assessment_id' | 'exposure_state'>[] = []
  let headAfter: string | null = null
  do {
    const page = await keysetPage({ query: headQuery, key: 'head_key_hash', after: headAfter })
    heads.push(...page.rows)
    headAfter = page.next
  } while (headAfter !== null)
  if (!heads.length || heads.some(h => h.exposure_state !== 'active')) throw stale()
  const policy = await readAtomicUnitGovernedFence(db as Kysely<Database>, input.tenantId, input.unitId)
  if (!policy) throw stale()
  return { threadId: unit.thread_id, sources, policyRevision: policy.policyRevision,
    headVersions: Object.fromEntries(heads.map(h => [h.head_key_hash.toString('hex'), Number(h.head_version)])),
    digest: stableHash('chat-rule-scope-source-v1', { unit, sources, heads, policy }) }
}

/** One-time S2c policy reinterpretation, through the existing AU7 store/CAS and lineage codecs.
 * No public action or tool accepts this policy authority. Ordinary AU7 correction is unchanged. */
export async function reinterpretLegacyChatRuleScope(db: Kysely<Database>, input: LegacyChatRuleScopeTarget & {
  scope: 'thread' | 'user'; expectedDigest: string
}) {
  db = db.isTransaction ? db : resolveTenantConnection(input.tenantId)
  const operationId = stableOperationId('chat-rule-scope-reinterpretation-v1', { tenant: input.tenantId, unit: input.unitId })
  return db.transaction().setIsolationLevel('read committed').execute(async trx => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${operationId},0))`.execute(trx)
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:unit:${input.unitId}`},0))`.execute(trx)
    const membership = await trx.selectFrom('user_roles').select('role').where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId).where('role', 'in', ['admin','user']).forShare().execute()
    if (!membership.length) throw invalidTarget('Current workspace membership is required.')
    await sql`SELECT ref.id FROM object_ref ref ${readKnowledge('unit', 'local').join} unit
      ON unit.tenant_id=ref.tenant_id AND (ref.id=unit.subject_object_ref_id OR ref.id=unit.primary_scope_object_ref_id)
      WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${WORKSPACE_KEY}::uuid
        AND unit.id=${input.unitId}::uuid ORDER BY ref.id FOR SHARE OF ref`.execute(trx)
    const owner=await readKnowledge('unit').selectAs(trx, 'unit').innerJoin('object_ref as subject',join=>join
      .onRef('subject.id','=','unit.subject_object_ref_id').onRef('subject.tenant_id','=','unit.tenant_id'))
      .select('unit.id').where('unit.tenant_id','=',input.tenantId).where('unit.id','=',input.unitId)
      .where('unit.label_key','=','chat.stable_constraint').where('subject.object_type','=','user')
      .where('subject.object_id','=',input.userId).where('subject.deleted_at','is',null).where('subject.no_ai_usage','=',false).executeTakeFirst()
    if(!owner) throw invalidTarget('The rule must belong to the current user.')
    const existing = await readKnowledge('transition').select(trx).select(['next_state', 'superseding_unit_id', 'reason_code','origin_turn_id'])
      .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', WORKSPACE_KEY)
      .where('unit_id', '=', input.unitId).where('reason_code', 'like', `${CHAT_RULE_SCOPE_REINTERPRETATION}:%`).executeTakeFirst()
    if (existing) {
      if(existing.reason_code!==`${CHAT_RULE_SCOPE_REINTERPRETATION}:${input.scope}`) throw stale()
      return { unitId: existing.superseding_unit_id ?? input.unitId, operationId, exactRetry: true, reason: existing.reason_code,originTurnId:existing.origin_turn_id??undefined }
    }
    // Lock membership before checking it, and keep all source/message/privacy rows stable to commit.
    const flags = await trx.selectFrom('tenant_settings').select('value')
      .where('tenant_id', '=', input.tenantId).where('key','=','chat.memory_pass').forShare().executeTakeFirst()
    // Activation remains the planner/Dev Master's responsibility; this method never flips it.
    const { readChatMemoryPassFlags } = await import('../../services/chat/memory-pass/ChatMemoryPassTrigger')
    const enabled = await readChatMemoryPassFlags(trx, input.tenantId)
    if (!flags || !enabled.enabled || enabled.dry_run || !enabled.catalog_variant) throw invalidTarget('Memory pass writes are disabled.')
    const target={tenantId:input.tenantId,actorUserId:input.userId,targetId:input.unitId}
    await assertOwnChatStatement(trx, target)
    await readHeads(trx, target)
    const fence = await readLegacyChatRuleScopeFence(trx, input)
    if (fence.digest !== input.expectedDigest) throw stale()
    const codec = new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter())
    const adapter = new KyselyAtomicUnitPersistenceAdapter(trx as never, {
      readSourcePolicy:async()=>undefined, readOriginFence:async()=>undefined,
    }, codec)
    return adapter.transaction(async store => {
      const prior = await store.getUnit(input.unitId), state = await store.getLatestTransition(input.unitId)
      const assessment = await store.getLatestAssessment(input.unitId)
      if (!prior || state?.nextState !== 'active' || !assessment || assessment.authorityClass !== 'user_explicit' || assessment.supportState!=='supported' ||
        prior.assertionGroupId || prior.conditionGroupId) throw stale()
      if(redactSensitiveText(JSON.stringify(prior.value))!==JSON.stringify(prior.value)) throw invalidTarget('A credential cannot be copied as a rule.')
      const heads = await store.listHeadsForUnit(input.unitId)
      if (heads.some(h => h.key.primaryScope.objectRefId !== prior.primaryScope.objectRefId || h.currentAssessmentId!==assessment.id)) throw stale()
      const markedTest = legacyChatRuleHasTestMarker(fence.sources)
      if (markedTest && input.scope !== 'thread') throw invalidTarget('Marked test rules must remain in their thread.')
      const reason = `${CHAT_RULE_SCOPE_REINTERPRETATION}:${input.scope}`
      const now = new Date()
      let nextId = input.scope==='thread' ? prior.id : stableOperationId('chat-rule-scope-unit-v1',operationId)
      let mergedHead:typeof heads[number]|undefined, nextAssessment=assessment
      const origin = await readKnowledge('transition').select(trx).select(['origin_run_id','origin_turn_id'])
        .where('tenant_id','=',input.tenantId).where('workspace_key','=',WORKSPACE_KEY).where('unit_id','=',prior.id)
        .where('origin_turn_id','is not',null).orderBy('unit_sequence').executeTakeFirst()
      if(!origin?.origin_turn_id) throw invalidTarget('An original turn is required for the visible scope receipt.')
      const provenance = {originRunId:origin?.origin_run_id??undefined,originTurnId:origin?.origin_turn_id??undefined}
      const nextAssessmentId=stableOperationId('chat-rule-scope-assessment-v1',operationId)
      let nextKey=heads[0]!.key
      if (input.scope==='user') {
        const fingerprints=createAtomicUnitFingerprintRuntime(trx).fingerprints
        const subject={tenant_id:input.tenantId,object_type:prior.subject.objectType,object_id:prior.subject.objectId}
        const primary={class:'user' as const,ref:subject}
        const meaning={subject,label:{key:prior.labelKey,version:prior.labelSchemaVersion},unit_type:prior.unitType,
          value:prior.value,qualifiers:prior.qualifiers,observed_at:prior.observedAt.toISOString(),
          ...((prior.validFrom||prior.validUntil)?{valid_time:{...(prior.validFrom?{from:prior.validFrom.toISOString()}:{}),
            ...(prior.validUntil?{until:prior.validUntil.toISOString()}: {})}}:{})} as AssertionMeaning
        const semantic=await fingerprints.semanticFingerprint({tenantId:input.tenantId,workspaceKey:WORKSPACE_KEY,primaryScope:primary,meaning})
        const canonical=await fingerprints.canonicalMeaningHash({tenantId:input.tenantId,workspaceKey:WORKSPACE_KEY,meaning,scopes:{primary,additional:[]}})
        const {chatAtomicUnitCardinalityKey}=await import('../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
        const cardinalityKey=chatAtomicUnitCardinalityKey(prior)
        if(!cardinalityKey) throw stale()
        const head=await fingerprints.headKey({tenantId:input.tenantId,workspaceKey:WORKSPACE_KEY,subject,primaryScope:primary,
          labelKey:prior.labelKey,labelSemanticMajorVersion:prior.labelSchemaVersion,cardinalityKey})
        nextKey={...nextKey,primaryScope:prior.subject,cardinalityKey,headKeyHash:head.value}
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${nextKey.headKeyHash},0))`.execute(trx)
        const targetHead=await store.getHead(nextKey)
        if(targetHead) {
          if(targetHead.exposureState!=='active'||!targetHead.currentUnitId) throw stale()
          const target={tenantId:input.tenantId,actorUserId:input.userId,targetId:targetHead.currentUnitId}
          await assertOwnChatStatement(trx,target)
          await readHeads(trx,target)
          const targetUnit=await store.getUnit(targetHead.currentUnitId),targetState=await store.getLatestTransition(targetHead.currentUnitId)
          const targetAssessment=await store.getLatestAssessment(targetHead.currentUnitId)
          if(!targetUnit||targetState?.nextState!=='active'||targetAssessment?.authorityClass!=='user_explicit'||targetAssessment.supportState!=='supported'||
            targetHead.currentAssessmentId!==targetAssessment.id||
            targetUnit.subject.objectRefId!==prior.subject.objectRefId||targetUnit.primaryScope.objectRefId!==prior.subject.objectRefId||
            targetUnit.labelKey!==prior.labelKey||targetUnit.labelSchemaVersion!==prior.labelSchemaVersion||
            targetUnit.conditionGroupId||targetUnit.assertionGroupId||canonicalJson(targetUnit.value)!==canonicalJson(prior.value)||
            canonicalJson(targetUnit.qualifiers)!==canonicalJson(prior.qualifiers)||
            targetUnit.validFrom?.toISOString()!==prior.validFrom?.toISOString()||targetUnit.validUntil?.toISOString()!==prior.validUntil?.toISOString()) throw stale()
          mergedHead=targetHead;nextId=targetUnit.id;nextAssessment=targetAssessment
        } else {
          if(await store.insertUnit({...prior,id:nextId,primaryScope:prior.subject,semanticFingerprint:semantic.value,
            canonicalMeaningHash:canonical.value,creationOperationId:operationId,createdAt:now})!=='inserted') throw stale()
        }
        await copyAtomicUnitLineage(trx,{tenantId:input.tenantId,priorUnitId:prior.id,nextUnitId:nextId,operationId,createdAt:now})
        if(!mergedHead) await store.appendTransition({id:stableOperationId('chat-rule-scope-created-v1',operationId),tenantId:input.tenantId,
          workspaceKey:WORKSPACE_KEY,unitId:nextId,sequence:1,nextState:'inactive',transitionType:'created',reasonCode:reason,
          actorType:'deterministic_runtime',operationId:stableOperationId('chat-rule-scope-created-op-v1',operationId),createdAt:now,...provenance})
      }
      const fingerprints=createAtomicUnitFingerprintRuntime(trx).fingerprints,lineage=await store.listUnitLineage(nextId)
      const sourceSetHash=await fingerprints.lineageAddressSetHash(input.tenantId,'derivation',lineage.filter(l=>l.kind==='derivation'))
      const evidenceSetHash=await fingerprints.lineageAddressSetHash(input.tenantId,'evidence',lineage.filter(l=>l.kind==='evidence'))
      await store.appendAssessment({...nextAssessment,id:nextAssessmentId,unitId:nextId,
        sourceSetHash:sourceSetHash.value,evidenceSetHash:evidenceSetHash.value,
        limitations:[...new Set([...nextAssessment.limitations,...assessment.limitations,reason])],
        assessorKind:markedTest?'deterministic':'model',assessorVersion:'chat-rule-scope.v1',operationId,createdAt:now})
      for (const [index,head] of heads.entries()) {
        const op=stableOperationId('chat-rule-scope-old-head-v1',{operationId,head:head.key.headKeyHash})
        const retained=input.scope==='thread'
        await store.appendTransition({id:stableOperationId('chat-rule-scope-old-row-v1',op),tenantId:input.tenantId,workspaceKey:WORKSPACE_KEY,
          unitId:prior.id,sequence:await store.nextTransitionSequence(prior.id),previousState:retained||index===0?'active':'archived',
          nextState:retained?'active':'archived',transitionType:retained||index>0?'reassessed':'archived',reasonCode:reason,
          actorType:'deterministic_runtime',operationId:op,headKey:head.key,supersedingUnitId:retained?undefined:nextId,
          priorHeadUnitId:prior.id,nextHeadUnitId:retained?prior.id:undefined,priorAssessmentId:head.currentAssessmentId,
          nextAssessmentId:retained?nextAssessmentId:undefined,priorHeadExposureState:head.exposureState,
          nextHeadExposureState:retained?'active':'hidden',expectedHeadVersion:head.headVersion,resultingHeadVersion:head.headVersion+1,
          createdAt:now,...provenance})
        if (!await store.compareAndSetHead({key:head.key,expectedVersion:head.headVersion,next:{
          currentUnitId:retained?prior.id:undefined,currentAssessmentId:retained?nextAssessmentId:undefined,
          exposureState:retained?'active':'hidden',winningOperationId:op,updatedAt:now}})) throw stale()
      }
      if(input.scope==='user') {
        const op=stableOperationId('chat-rule-scope-new-head-v1',operationId)
        await store.appendTransition({id:stableOperationId('chat-rule-scope-new-row-v1',op),tenantId:input.tenantId,workspaceKey:WORKSPACE_KEY,
          unitId:nextId,sequence:await store.nextTransitionSequence(nextId),previousState:mergedHead?'active':'inactive',nextState:'active',transitionType:mergedHead?'reassessed':'activated',reasonCode:reason,
          actorType:'deterministic_runtime',operationId:op,headKey:nextKey,nextHeadUnitId:nextId,nextAssessmentId,
          priorHeadUnitId:mergedHead?.currentUnitId,priorAssessmentId:mergedHead?.currentAssessmentId,
          priorHeadExposureState:mergedHead?.exposureState,nextHeadExposureState:'active',expectedHeadVersion:mergedHead?.headVersion??0,
          resultingHeadVersion:(mergedHead?.headVersion??0)+1,createdAt:now,...provenance})
        if(!await store.compareAndSetHead({key:nextKey,expectedVersion:mergedHead?.headVersion??0,next:{currentUnitId:nextId,currentAssessmentId:nextAssessmentId,
          exposureState:'active',winningOperationId:op,updatedAt:now}})) throw stale()
      }
      return {unitId:nextId,operationId,exactRetry:false,reason,originTurnId:origin.origin_turn_id}
    })
  })
}

type CanonicalCandidate =
  | {
      readonly kind: 'relation'
      readonly candidate: Database['prepared_object_relation_candidate']
    }
  | { readonly kind: 'memory'; readonly candidate: Database['prepared_memory_candidate'] }

const headSchema = z.object({
  head_key_hash: z.string().regex(/^[a-f0-9]{64}$/),
  head_version: z.coerce.number().int().positive(),
  current_assessment_id: z.string().uuid(),
  exposure_state: z.enum(['active', 'contested', 'inactive', 'hidden']),
  contradiction_group_id: z.string().uuid().nullable().optional(),
})

const compensationHeadSchema = z.object({
  head_key_hash: z.string().regex(/^[a-f0-9]{64}$/),
  head_version: z.coerce.number().int().positive(),
  current_unit_id: z.string().uuid().nullable(),
  current_assessment_id: z.string().uuid().nullable(),
  contradiction_group_id: z.string().uuid().nullable(),
  exposure_state: z.enum(['active', 'contested', 'inactive', 'hidden']),
})

const compensationSourceTransitionSchema = z.object({
  prior_head_assessment_id: z.string().uuid(),
  transition_type: z.string(),
})

const unitSchema = z.object({
  id: z.string().uuid(),
  subject_object_ref_id: z.string().uuid(),
  primary_scope_object_ref_id: z.string().uuid(),
  label_key: z.string().min(1),
  label_schema_version: z.coerce.number().int().positive(),
  semantic_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
})

const sourceFenceSchema = z.object({
  source_object_ref_id: z.string().uuid(),
  source_version: z.string(),
  source_hash: z.string().regex(/^[a-f0-9]{64}$/),
  current_source_version: z.coerce.number().int().nonnegative(),
  current_source_hash: z.string(),
  deleted: z.boolean(),
  no_ai_usage: z.boolean(),
  policy_snapshot_json: z.record(z.string(), z.unknown()),
})

const assessmentSchema = z.object({
  limitations_json: z.unknown().optional(),
  resolved_authority_class: z.string().optional(),
  confirmation_state: z.string().optional(),
  id: z.string().uuid(),
  support_state: z.enum([
    'supported',
    'partially_supported',
    'unknown',
    'contradicted',
    'not_supported',
  ]),
  source_set_hash: z.string().regex(/^[a-f0-9]{64}$/),
  evidence_set_hash: z.string().regex(/^[a-f0-9]{64}$/),
  authority_policy_version: z.string().min(1),
  label_policy_version: z.string().min(1),
})

const appliedTransitionSchema = z.object({
  transition_type: z.string().min(1),
  next_state: z.enum(['superseded', 'invalidated']),
})

const lifecycleFenceSchema = z.object({
  unit_sequence: z.coerce.number().int().positive(),
  next_state: z.enum(['inactive', 'active', 'contested', 'contradicted', 'superseded', 'invalidated', 'expired', 'archived']),
})

/** Check only the named targets, including their evidence and replacement, before any
 * replay or write. The review queue owns native object access, and AU4 owns private
 * scope and semantic source policy. A hidden row must not shorten the set silently. */
export async function assertGovernedTargetReadable(db: QueryDb, input: AtomicUnitGovernedActionInput) {
  if (input.targetKind === 'candidate') {
    const candidate = await resolveCanonicalCandidate(db, input)
    if (!candidate) throw notFound()
    return candidate
  }
  if (input.targetKind !== 'unit') throw notFound()
  const actor = { tenantId: input.tenantId, userId: input.actorUserId }
  const access = await resolvePreparedObjectMailboxAccess(db, { ...actor, use: 'reading' })
  const ids = [input.targetId, ...(input.existingReplacementUnitId ? [input.existingReplacementUnitId] : [])]
  const { rows } = await withPointParents(db, reader => sql<{
    unit_id: string; label_key: string; object_family: string; ref_id: string
    readable: boolean; is_source: boolean; policy: Record<string, unknown> | null
  }>`
    WITH targets AS MATERIALIZED (
      SELECT u.id, u.tenant_id, u.workspace_key, u.label_key, subject.object_type AS object_family,
        u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id
      ${readKnowledge('unit').from} u
      JOIN public.object_ref subject ON subject.tenant_id = u.tenant_id AND subject.id = u.subject_object_ref_id
      WHERE u.tenant_id = ${input.tenantId}::uuid AND u.workspace_key = ${WORKSPACE_KEY}::uuid
        AND u.id = ANY(${ids}::uuid[])
    ), governed_sources AS (
      SELECT u.id, x.ref_id, false AS is_source, NULL::jsonb AS policy
      FROM targets u CROSS JOIN LATERAL (VALUES (u.subject_object_ref_id), (u.primary_scope_object_ref_id),
        (u.value_object_ref_id)) AS x(ref_id) WHERE x.ref_id IS NOT NULL
      UNION ALL
      SELECT u.id, s.source_object_ref_id, true, s.policy_snapshot_json
      FROM targets u ${readKnowledge('source').join} s
        ON s.tenant_id=u.tenant_id AND s.workspace_key=u.workspace_key AND s.unit_id=u.id
      UNION ALL
      SELECT u.id, e.evidence_object_ref_id, false, e.policy_snapshot_json
      FROM targets u ${readKnowledge('evidence').join} e
        ON e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id
    )
    SELECT u.id AS unit_id, u.label_key, u.object_family, s.ref_id, s.is_source, s.policy,
      (candidate_ref.id IS NOT NULL AND ${memoryObjectReadable(access)}) AS readable
    FROM targets u JOIN governed_sources s ON s.id=u.id
    LEFT JOIN public.object_ref candidate_ref ON candidate_ref.tenant_id=u.tenant_id AND candidate_ref.id=s.ref_id
  `.execute(reader))
  const target = rows.find(row => row.unit_id === input.targetId.toLowerCase())
  if (!target || rows.some(row => !row.readable) || ids.some(id =>
    !rows.some(row => row.unit_id === id.toLowerCase() && row.is_source))) throw notFound()
  if (target.label_key !== input.scope.labelKey || target.object_family !== input.scope.objectFamily) throw stale()
  await assertReadableRefs(db, actor, rows)
  return null
}

async function assertReadableRefs(db: QueryDb, actor: { tenantId: string; userId: string },
  rows: readonly { ref_id: string; policy: Record<string, unknown> | null }[]) {
  const { KyselyAtomicContextRepository } = await import('../../services/atomic-units/AtomicContextService')
  const objectRefIds = unique(rows.map(row => row.ref_id.toLowerCase()))
  const subjects = await new KyselyAtomicContextRepository(db).resolveReadableSubjects({ ...actor, objectRefIds })
  if (objectRefIds.some(id => !subjects.has(id))) throw notFound()
  const sources = rows.filter(row => row.policy !== null)
  if (!sources.length) return subjects
  const admission = new SemanticSourceAdmissionService(createKyselySemanticSourceAdmissionReadRepository(db, {
    tenantId: actor.tenantId, objectRefIds,
    programLineage: sources.flatMap(row => row.policy?.chat_program === undefined ? [] : [row.policy.chat_program]),
  }), { ignoreHistoryWindow: true })
  const results = await Promise.all(sources.map(row => admission.read({
    ...actor, objectRefId: row.ref_id, policySnapshot: row.policy!,
  })))
  if (results.some(result => !result?.admitted)) throw notFound()
  return subjects
}

export class KyselyAtomicUnitGovernedSemanticAdapter implements AtomicUnitGovernedSemanticPort {
  constructor(private readonly db: Kysely<Database>) {}

  async apply(
    input: AtomicUnitGovernedActionInput,
    operationId: string
  ): Promise<AtomicUnitGovernedSemanticResult> {
    const db = this.db.isTransaction ? this.db : resolveTenantConnection(input.tenantId)
    const agreementCorrection = input.reasonMessageId !== undefined
    if (agreementCorrection && !db.isTransaction) throw invalidTarget('Agreement replacement must share its memory-pass transaction.')
    // Inspect the persisted decision attached by the canonical coordinator, not any client field.
    // Existing operator/policy decisions keep their existing semantics.
    const policy = await sql<{ decision_revision: string }>`
      SELECT decision.decision_revision
      FROM public.atomic_unit_governed_action action
      JOIN public.atomic_unit_au7_governance_decision decision
        ON decision.tenant_id=action.tenant_id AND decision.id=action.governance_decision_id
      WHERE action.tenant_id=${input.tenantId}::uuid AND action.operation_id=${operationId}::uuid
    `.execute(db)
    const revision = policy.rows[0]?.decision_revision
    const ownStatementOnly = revision === OWN_STATEMENT_WITHDRAWAL_REVISION || revision === OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION
    const ownerFactPolicy = revision === OWN_SOURCE_FACT_CORRECTION_REVISION || revision === OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION
    const ownerCorrection = revision === OWN_SOURCE_FACT_CORRECTION_REVISION
    if (ownerFactPolicy && (input.tenantId !== input.scope.tenantId ||
        Object.entries(OWNER_SOURCE_FACT_CORRECTION_SCOPE).some(([key, value]) =>
          (input.scope as unknown as Record<string, unknown>)?.[key] !== value) || input.targetKind !== 'unit' ||
        !['retract', 'reinstate', ...(ownerCorrection ? ['correct'] : [])].includes(input.action))) {
      throw new AtomicUnitGovernedActionError('AU7_OPERATION_DENIED',
        'This owner source-fact policy does not permit the requested action or scope.', 403)
    }
    const agreementPolicy = revision === CHAT_AGREEMENT_CORRECTION_REVISION || revision === CHAT_AGREEMENT_CORRECTION_REVERT_REVISION
    if (agreementPolicy && (input.tenantId !== input.scope.tenantId ||
      input.scope.labelKey !== 'chat.confirmed_decision' || input.targetKind !== 'unit' ||
      !['chat_thread', 'initiative', 'company', 'task'].includes(input.scope.objectFamily) ||
      !['retract', 'reinstate', ...(revision === CHAT_AGREEMENT_CORRECTION_REVISION ? ['correct'] : [])].includes(input.action) ||
      (input.action === 'correct' && (!input.existingReplacementUnitId || !input.reasonMessageId)))) {
      throw new AtomicUnitGovernedActionError('AU7_OPERATION_DENIED', 'This policy does not permit the requested agreement action.', 403)
    }
    const ownRunFacts = revision === OWN_RUN_FACT_WITHDRAWAL_REVISION
    const chatNoteOnly = revision === CHAT_NOTE_RETIREMENT_SCOPE.decision_revision
    if ((ownStatementOnly || ownRunFacts) && (input.targetKind !== 'unit' ||
        !['retract', 'reinstate'].includes(input.action))) {
      throw new AtomicUnitGovernedActionError('AU7_OPERATION_DENIED',
        'This policy permits only withdrawal and restoration of your own chat statements.', 403)
    }
    if (chatNoteOnly && (input.targetKind !== 'unit' || input.scope.labelKey !== CHAT_NOTE_RETIREMENT_SCOPE.label_key
      || input.scope.objectFamily !== CHAT_NOTE_RETIREMENT_SCOPE.object_family
      || !['retract', 'reinstate', 'correct'].includes(input.action))) {
      throw new AtomicUnitGovernedActionError('AU7_OPERATION_DENIED',
        'This policy permits only owned session-note withdrawal, restoration and correction.', 403)
    }
    const applyTransaction = async (transaction: TransactionDb) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${operationId}, 0))`.execute(
        transaction
      )
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:${input.targetKind}:${input.targetId}`}, 0))`.execute(
        transaction
      )
      if ((chatNoteOnly || agreementCorrection) && input.action === 'correct') {
        // Same sequence mutex as the canonical unit store, before mutable source/head locks.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`atomic-unit-transition-sequence:${input.targetId}`}, 0))`.execute(transaction)
      }
      if (chatNoteOnly && !await isOwnedChatNoteRetraction(transaction, input)) throw stale()
      if (ownStatementOnly) await assertOwnChatStatement(transaction, input)
      if (agreementPolicy && input.action !== 'correct') await assertOwnAgreementConfirmation(transaction, input)
      if (ownRunFacts) await assertOwnChatOrRunFact(transaction, input)
      if (ownerFactPolicy) await assertOwnOwnerSourceFact(transaction, input)
      if (input.decisionCorrection && input.scope.labelKey === 'chat.source_fact' && !ownerFactPolicy)
        await assertOwnChatOrRunFact(transaction, input)
      const candidate = await assertGovernedTargetReadable(transaction, input)
      if (input.action === 'reject' || (input.action === 'confirm' && input.targetKind !== 'unit')) {
        return decideCandidate(transaction, input, operationId, candidate)
      }
      if (input.action === 'reinstate') {
        if (input.targetKind !== 'unit') throw notFound()
        const restored = await restoreTrashedUnit(transaction, input, operationId)
        if (restored) return restored
      }
      if (isCompensationAction(input.action)) {
        return compensateUnitHead(transaction, input, operationId)
      }
      if (input.action === 'promote_scope') {
        return proposeScopePromotion(transaction, input, operationId, candidate)
      }
      if (input.action === 'confirm') {
        return confirmUnitHeads(transaction, input, operationId)
      }
      if (input.action === 'correct') {
        return correctUnitHeads(transaction, input, operationId)
      }
      return blockUnitHeads(transaction, input, operationId)
    }
    // A caller can retire knowledge and its source atomically. Use its transaction
    // for the existing authorization, head fences and transitions.
    const inSourceTransaction = db.isTransaction && (input.action === 'retract' || input.targetKind === 'candidate')
    const result = agreementCorrection || inSourceTransaction
      ? await applyTransaction(db as TransactionDb)
      : await db.transaction().execute(applyTransaction)
    if (!agreementCorrection && input.action === 'correct' && result.status === 'unit_correct' &&
      result.details.exposureState === 'active' && typeof result.details.replacementUnitId === 'string') {
      try {
        // Never hand a transaction handle to the queue: a correction must be committed before
        // its exact still-current replacement can be discovered and indexed.
        const { PreparedRetrievalPipelineService } = await import('../../services/prepared-work/PreparedRetrievalPipelineService')
        await new PreparedRetrievalPipelineService(db).ensureCorrectedUnitRepresentation({
          tenantId: input.tenantId, unitId: result.details.replacementUnitId,
        })
      } catch (cause) {
        throw Object.assign(new AtomicUnitGovernedActionError('AU7_REPRESENTATION_ENQUEUE_RETRY_REQUIRED',
          'The correction is committed; search indexing is pending. Retry the same request.', 502), { cause })
      }
    }
    return result
  }
}

/** The 1.69 decision is one exact owner/user/fact cell. Resolve only server-created
 * correction ancestry, retaining every original run/source/privacy check under the same locks.
 * Copied lineage alone is never permission, and a client cannot nominate an ancestor.
 */
export async function assertOwnOwnerSourceFact(transaction: TransactionDb, input: AtomicUnitGovernedActionInput) {
  if (input.tenantId !== input.scope.tenantId) throw new AtomicUnitGovernedActionError(
    'AU7_OPERATION_DENIED', 'The source-fact policy must match the current workspace.', 403)
  const visited = new Set<string>()
  let targetId = input.targetId
  for (let depth = 0; depth < 32; depth += 1) {
    if (visited.has(targetId)) break
    visited.add(targetId)
    const target = await sql<{ creation_operation_id: string }>`
      SELECT unit.creation_operation_id ${readKnowledge('unit', 'local').from} unit
      JOIN object_ref subject ON subject.tenant_id=unit.tenant_id AND subject.id=unit.subject_object_ref_id
      WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${WORKSPACE_KEY}::uuid
        AND unit.id=${targetId}::uuid AND unit.label_key='chat.source_fact'
        AND subject.object_type='user' AND subject.object_id=${input.actorUserId}::uuid
        AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage
      FOR SHARE OF subject
    `.execute(transaction)
    if (target.rows.length !== 1) break
    try {
      await assertOwnChatOrRunFact(transaction, { ...input, targetId })
      return
    } catch (error) {
      if (!(error instanceof AtomicUnitGovernedActionError) || error.code !== 'AU7_OPERATION_DENIED') throw error
    }
    // A successful canonical owner correction is the only producer without a candidate row.
    // Its immutable operation ID binds this exact replacement and its retained original sources.
    const ancestry = await sql<{ target_id: string; operation_id: string }>`
      SELECT DISTINCT action.target_id, action.operation_id
      FROM atomic_unit_governed_action action
      JOIN atomic_unit_au7_governance_decision decision
        ON decision.tenant_id=action.tenant_id AND decision.id=action.governance_decision_id
      JOIN atomic_unit_governed_action_transition committed
        ON committed.tenant_id=action.tenant_id AND committed.action_id=action.id
      WHERE action.tenant_id=${input.tenantId}::uuid AND action.actor_user_id=${input.actorUserId}::uuid
        AND action.action='correct' AND action.target_kind='unit'
        AND decision.decision_revision=${OWN_SOURCE_FACT_CORRECTION_REVISION}
        AND decision.object_family='user' AND decision.label_key='chat.source_fact'
        AND committed.state='completed'
        AND committed.result_json->'semantic'->>'status'='unit_correct'
        AND committed.result_json->'semantic'->'details'->>'replacementUnitId'=${targetId}
    `.execute(transaction)
    if (ancestry.rows.length !== 1) break
    const prior = ancestry.rows[0]!
    if (stableOperationId('atomic-unit-governed-correction-unit-v1', prior.operation_id) !== targetId ||
        stableOperationId('atomic-unit-governed-correction-unit-operation-v1', prior.operation_id) !== target.rows[0]!.creation_operation_id) break
    targetId = prior.target_id
  }
  throw new AtomicUnitGovernedActionError('AU7_OPERATION_DENIED',
    'Only your own source facts and their verified owner corrections are permitted.', 403)
}

/** Additional own-statement decisions never authorize another user's source or assistant text.
 * Checked after the unit lock and again on restore. Native policy/hash/OCC checks still apply.
 */
async function assertOwnChatStatement(transaction: TransactionDb, input: Pick<AtomicUnitGovernedActionInput,'tenantId'|'actorUserId'|'targetId'>) {

  // Source authorship and message visibility must remain stable until the governed mutation commits.
  await sql`
    SELECT ref.id ${readKnowledge('source').from} source
    JOIN public.object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    JOIN public.chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
    JOIN public.chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid
    ORDER BY ref.id, message.id, thread.id FOR SHARE OF ref, message, thread
  `.execute(transaction)
  const result = await sql<{ allowed: boolean }>`
    SELECT EXISTS (SELECT 1 FROM public.user_roles membership
      WHERE membership.tenant_id=${input.tenantId}::uuid AND membership.user_id=${input.actorUserId}::uuid
        AND membership.role IN ('admin','user'))
      AND count(*) > 0
      AND bool_and(COALESCE(
        ref.object_type='chat_message' AND ref.creator_user_id=${input.actorUserId}::uuid
        AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
        AND source.source_version=ref.source_version::text
        AND encode(source.source_hash,'hex')=ref.source_hash
        AND message.role='user' AND message.deleted_at IS NULL AND message.ai_context_enabled
        AND thread.owner_user_id=${input.actorUserId}::uuid AND thread.visibility='private'
        AND EXISTS (SELECT 1 ${readKnowledge('evidence').from} evidence
          WHERE evidence.tenant_id=source.tenant_id AND evidence.workspace_key=source.workspace_key
            AND evidence.unit_id=source.unit_id AND evidence.evidence_object_ref_id=source.source_object_ref_id
            AND evidence.source_version=source.source_version AND evidence.source_hash=source.source_hash), false))
      AS allowed
    ${readKnowledge('source').from} source
    LEFT JOIN public.object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    LEFT JOIN public.chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
    LEFT JOIN public.chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid
  `.execute(transaction)
  if (result.rows[0]?.allowed !== true) throw new AtomicUnitGovernedActionError(
    'AU7_OPERATION_DENIED', 'The original evidence does not prove your own current chat statement.', 403)
}

async function assertOwnAgreementConfirmation(
  transaction: TransactionDb,
  input: Pick<AtomicUnitGovernedActionInput, 'tenantId' | 'actorUserId' | 'targetId'>,
) {
  await sql`
    SELECT ref.id ${readKnowledge('source').from} source
    JOIN public.object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid
    ORDER BY ref.id FOR SHARE OF ref
  `.execute(transaction)
  await sql`
    SELECT message.id ${readKnowledge('source').from} source
    JOIN public.object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    JOIN public.chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
    JOIN public.chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid
    ORDER BY ref.id, message.id, thread.id FOR SHARE OF message, thread
  `.execute(transaction)
  // The confirmation proves membership and ownership. Every source must resolve to that thread.
  const result = await sql<{ allowed: boolean }>`
    WITH agreement_sources AS (
      SELECT COALESCE(thread.id, turn.thread_id) AS thread_id,
        ref.deleted_at IS NULL AND NOT ref.no_ai_usage AS usable_ref,
        ref.creator_user_id=${input.actorUserId}::uuid
          AND source.source_version=ref.source_version::text
          AND encode(source.source_hash,'hex')=ref.source_hash
          AND message.role='user' AND message.deleted_at IS NULL AND message.ai_context_enabled
          AND thread.owner_user_id=${input.actorUserId}::uuid AND thread.visibility='private'
          AND EXISTS (SELECT 1 ${readKnowledge('evidence').from} evidence
            WHERE evidence.tenant_id=source.tenant_id AND evidence.workspace_key=source.workspace_key
              AND evidence.unit_id=source.unit_id AND evidence.evidence_object_ref_id=source.source_object_ref_id
              AND evidence.source_version=source.source_version AND evidence.source_hash=source.source_hash
              AND evidence.evidence_role='independent_confirmation') AS own_confirmation
      ${readKnowledge('source').from} source
      LEFT JOIN public.object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
      LEFT JOIN public.chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
      LEFT JOIN public.chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
      LEFT JOIN public.agent_session_run run
        ON ref.object_type='chat_run' AND run.tenant_id=source.tenant_id AND run.id=ref.object_id
      LEFT JOIN public.chat_turn turn ON turn.tenant_id=source.tenant_id
        AND turn.id=CASE WHEN ref.object_type='chat_turn' THEN ref.object_id ELSE run.chat_turn_id END
      WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
        AND source.unit_id=${input.targetId}::uuid
    )
    SELECT EXISTS (SELECT 1 FROM public.user_roles membership
      WHERE membership.tenant_id=${input.tenantId}::uuid AND membership.user_id=${input.actorUserId}::uuid
        AND membership.role IN ('admin','user'))
      AND bool_or(COALESCE(own_confirmation, false))
      AND bool_and(COALESCE(usable_ref, false) AND thread_id IS NOT NULL)
      AND count(DISTINCT thread_id)=1 AS allowed
    FROM agreement_sources
  `.execute(transaction)
  if (result.rows[0]?.allowed !== true) throw new AtomicUnitGovernedActionError(
    'AU7_OPERATION_DENIED', 'The original evidence does not prove your own current chat statement.', 403)
}

/** The new revision retains own-chat withdrawal and adds only the canonical run-fact producer.
 * Principal and source-step identity come from its immutable candidate, not task reassignment,
 * a current B binding, client fields, or a live lease. Finished runs remain withdrawable.
 * A run ref's bookkeeping hash may advance at completion; its exact evidence snapshot and
 * persisted successful tool step bind the artifact, while current ref privacy/noAI still apply.
 * System-created run refs may have no creator after completion; their owner and the captured
 * run principal prove ownership. User-message sources retain the original authorship check.
 */
export async function assertOwnChatOrRunFact(transaction: TransactionDb, input: AtomicUnitGovernedActionInput) {
  await sql`SELECT ref.id ${readKnowledge('source', 'local').from} source
    JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid ORDER BY ref.id FOR SHARE OF ref`.execute(transaction)
  await sql`SELECT message.id ${readKnowledge('source', 'local').from} source
    JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    JOIN chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
    JOIN chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid
    ORDER BY message.id,thread.id FOR SHARE OF message,thread`.execute(transaction)
  await sql`SELECT step.id ${readKnowledge('source', 'local').from} source
    JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id AND ref.object_type='chat_run'
    ${readKnowledge('evidence', 'local').join} evidence ON evidence.tenant_id=source.tenant_id AND evidence.workspace_key=source.workspace_key
      AND evidence.unit_id=source.unit_id AND evidence.evidence_object_ref_id=ref.id
    JOIN agent_session_step step ON step.tenant_id=source.tenant_id AND step.run_id=ref.object_id
      AND evidence.locator_json->'result_path'->>1='step-'||step.id::text
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid ORDER BY step.id FOR SHARE OF step`.execute(transaction)
  await sql`SELECT message.id ${readKnowledge('source', 'local').from} source
    JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id AND ref.object_type='chat_run'
    JOIN agent_session_run run ON run.tenant_id=source.tenant_id AND run.id=ref.object_id
    JOIN chat_turn turn ON turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id
    JOIN chat_messages message ON message.id=turn.user_message_id
    JOIN chat_threads thread ON thread.tenant_id=turn.tenant_id AND thread.id=turn.thread_id
    WHERE source.tenant_id=${input.tenantId}::uuid AND source.workspace_key=${WORKSPACE_KEY}::uuid
      AND source.unit_id=${input.targetId}::uuid
    ORDER BY message.id,thread.id FOR SHARE OF message,thread`.execute(transaction)
  // A memory-pass receipt is server output after durable commit, never model proposals.
  // This adds the exact post-commit producer to the existing own-fact authority boundary.
  const ownPass = await sql<{ allowed: boolean }>`SELECT EXISTS (
    SELECT 1 ${readKnowledge('unit', 'local').from} unit
    ${readKnowledge('operation', 'local').join} materialization ON materialization.tenant_id=unit.tenant_id
      AND materialization.workspace_key=unit.workspace_key AND materialization.unit_id=unit.id
    JOIN atomic_unit_candidate candidate ON candidate.tenant_id=materialization.tenant_id
      AND candidate.workspace_key=materialization.workspace_key AND candidate.id=materialization.candidate_id
      AND candidate.created_at=materialization.candidate_created_at
    JOIN agent_session_run run ON run.tenant_id=candidate.tenant_id AND run.id=candidate.origin_run_id
    JOIN chat_turn turn ON turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id AND turn.id=candidate.origin_turn_id
    JOIN chat_threads thread ON thread.tenant_id=turn.tenant_id AND thread.id=turn.thread_id
    JOIN agent_session_step receipt ON receipt.tenant_id=run.tenant_id AND receipt.run_id=run.id
      AND receipt.tool_key='memory_commit' AND receipt.result_status IN ('success','error')
    JOIN prepared_job job ON job.tenant_id=run.tenant_id AND job.id::text=run.tool_scope_snapshot_json->>'prepared_job_id'
      AND job.job_version='chat_memory_pass' AND job.source_job_id=turn.id::text
    WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${WORKSPACE_KEY}::uuid
      AND unit.id=${input.targetId}::uuid AND unit.label_key='chat.source_fact'
      AND unit.creation_operation_id=materialization.operation_id
      AND run.scope_kind='chat_memory_pass'
      AND run.session_id=turn.agent_session_id AND turn.status='completed' AND turn.final_message_id IS NOT NULL
      AND thread.owner_user_id=${input.actorUserId}::uuid AND turn.requested_by_user_id=${input.actorUserId}::uuid
      AND candidate.inherited_policy_json->>'source_actor_user_id'=${input.actorUserId}::text
      AND EXISTS (SELECT 1 FROM user_roles member WHERE member.tenant_id=unit.tenant_id
        AND member.user_id=${input.actorUserId}::uuid AND member.role IN ('admin','user'))
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(receipt.result_json->'tool_result'->'entries') entry
        WHERE entry->>'unit_id'=unit.id::text AND entry->>'action' IN ('stored','updated','unchanged')
          AND entry->>'outcome' IN ('executed','executed_no_effect'))
      AND NOT EXISTS (SELECT 1 ${readKnowledge('source', 'local').from} lineage JOIN object_ref source_ref
        ON source_ref.tenant_id=lineage.tenant_id AND source_ref.id=lineage.source_object_ref_id
        WHERE lineage.tenant_id=unit.tenant_id AND lineage.unit_id=unit.id
          AND (source_ref.no_ai_usage OR source_ref.deleted_at IS NOT NULL))
  ) AS allowed`.execute(transaction)
  if (ownPass.rows[0]?.allowed === true) return
  const result = await sql<{ allowed: boolean }>`
    SELECT EXISTS (SELECT 1 FROM user_roles membership WHERE membership.tenant_id=${input.tenantId}::uuid
      AND membership.user_id=${input.actorUserId}::uuid AND membership.role IN ('admin','user'))
      AND count(*)>0 AND bool_and(COALESCE(
        unit.label_key='chat.source_fact'
        AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
        AND (
          (ref.object_type='chat_message' AND ref.creator_user_id=${input.actorUserId}::uuid
            AND message.role='user' AND message.deleted_at IS NULL
            AND source.source_version=ref.source_version::text AND encode(source.source_hash,'hex')=ref.source_hash
            AND message.ai_context_enabled AND thread.owner_user_id=${input.actorUserId}::uuid AND thread.visibility='private'
            AND EXISTS (SELECT 1 ${readKnowledge('evidence', 'local').from} evidence WHERE evidence.tenant_id=source.tenant_id
              AND evidence.workspace_key=source.workspace_key AND evidence.unit_id=source.unit_id
              AND evidence.evidence_object_ref_id=ref.id AND evidence.source_version=source.source_version
              AND evidence.source_hash=source.source_hash))
          OR
          -- S6 stores the native mail as evidence. Its immutable observation operation proves
          -- the actor, including an appended confirmation, even if the tool receipt was unreadable.
          (ref.object_type='email_message' AND ref.source_kind='provider_synced' AND ref.visibility_scope IN ('scope','tenant')
            AND unit.label_schema_version=3
            AND source.source_version=ref.source_version::text AND encode(source.source_hash,'hex')=ref.source_hash
            AND EXISTS (
              SELECT 1 FROM email_message native_mail
              ${readKnowledge('operation', 'local').join} mail_materialization
                ON mail_materialization.tenant_id=source.tenant_id AND mail_materialization.workspace_key=source.workspace_key
                AND mail_materialization.unit_id=source.unit_id AND mail_materialization.operation_id=source.origin_operation_id
              JOIN atomic_unit_candidate mail_candidate ON mail_candidate.tenant_id=mail_materialization.tenant_id
                AND mail_candidate.workspace_key=mail_materialization.workspace_key AND mail_candidate.id=mail_materialization.candidate_id
                AND mail_candidate.created_at=mail_materialization.candidate_created_at
                AND mail_candidate.label_key=unit.label_key AND mail_candidate.label_schema_version=unit.label_schema_version
              JOIN atomic_unit_candidate_source mail_candidate_source ON mail_candidate_source.tenant_id=mail_candidate.tenant_id
                AND mail_candidate_source.workspace_key=mail_candidate.workspace_key AND mail_candidate_source.candidate_id=mail_candidate.id
                AND mail_candidate_source.candidate_created_at=mail_candidate.created_at
                AND mail_candidate_source.source_object_ref_id=ref.id
                AND mail_candidate_source.source_version=source.source_version AND mail_candidate_source.source_hash=source.source_hash
                AND mail_candidate_source.canonical_address_hash=source.canonical_address_hash
              JOIN agent_session_run mail_run ON mail_run.tenant_id=mail_candidate.tenant_id AND mail_run.id=mail_candidate.origin_run_id
              JOIN object_ref mail_terminal ON mail_terminal.tenant_id=mail_candidate.tenant_id
                AND mail_terminal.id=mail_candidate.terminal_artifact_object_ref_id AND mail_terminal.object_type='chat_run'
                AND mail_terminal.object_id=mail_run.id AND mail_terminal.source_kind='system_created'
                AND mail_terminal.owner_user_id=${input.actorUserId}::uuid
              JOIN agent_session mail_session ON mail_session.tenant_id=mail_run.tenant_id AND mail_session.id=mail_run.session_id
              JOIN chat_turn mail_turn ON mail_turn.tenant_id=mail_run.tenant_id AND mail_turn.id=mail_run.chat_turn_id
                AND mail_turn.id=mail_candidate.origin_turn_id AND mail_turn.agent_session_id=mail_session.id
              JOIN chat_threads mail_thread ON mail_thread.tenant_id=mail_turn.tenant_id AND mail_thread.id=mail_turn.thread_id
              JOIN chat_messages mail_origin ON mail_origin.id=mail_turn.user_message_id AND mail_origin.thread_id=mail_thread.id
              JOIN agent_session_step mail_writer_step ON mail_writer_step.tenant_id=mail_run.tenant_id
                AND mail_writer_step.run_id=mail_run.id AND mail_writer_step.session_id=mail_session.id
                AND mail_writer_step.id::text=mail_candidate.inherited_policy_json->>'writer_step_id'
              ${readKnowledge('evidence', 'local').join} mail_evidence ON mail_evidence.tenant_id=source.tenant_id
                AND mail_evidence.workspace_key=source.workspace_key AND mail_evidence.unit_id=source.unit_id
                AND mail_evidence.evidence_object_ref_id=ref.id AND mail_evidence.source_version=source.source_version
                AND mail_evidence.source_hash=source.source_hash
                AND mail_evidence.origin_operation_id=mail_materialization.operation_id
              JOIN atomic_unit_candidate_evidence mail_candidate_evidence
                ON mail_candidate_evidence.tenant_id=mail_candidate.tenant_id AND mail_candidate_evidence.workspace_key=mail_candidate.workspace_key
                AND mail_candidate_evidence.candidate_id=mail_candidate.id AND mail_candidate_evidence.candidate_created_at=mail_candidate.created_at
                AND mail_candidate_evidence.evidence_object_ref_id=ref.id
                AND mail_candidate_evidence.source_version=mail_evidence.source_version AND mail_candidate_evidence.source_hash=mail_evidence.source_hash
                AND mail_candidate_evidence.canonical_address_hash=mail_evidence.canonical_address_hash
                AND mail_candidate_evidence.quote_text=mail_evidence.quote_text
              WHERE native_mail.tenant_id=ref.tenant_id AND native_mail.id=ref.object_id
                AND native_mail.deleted_at IS NULL AND native_mail.sync_state<>'tombstoned'
                AND ${emailMessageCorrespondencePredicate('native_mail')}
                AND ${mailboxReadSourcePredicate({tenantId:'native_mail.tenant_id',ownerUserId:'native_mail.user_id',sourceAccountId:'native_mail.source_account_id'}, input.actorUserId)}
                AND mail_candidate.inherited_policy_json->>'source_actor_user_id'=${input.actorUserId}
                AND mail_candidate.inherited_policy_json->>'writer_run_id'=mail_run.id::text
                AND mail_candidate.inherited_policy_json->>'writer_turn_id'=mail_turn.id::text
                AND (
                  (mail_candidate.inherited_policy_json->>'schema'='sara.run.tool-statement.v1'
                    AND mail_candidate.inherited_policy_json->>'producer_key'='run-tool-remember-v1'
                    AND mail_writer_step.tool_key='knowledge_remember'
                    AND mail_candidate.inherited_policy_json->>'source_run_id'=mail_run.id::text
                    AND mail_candidate.inherited_policy_json->>'source_step_id'=mail_writer_step.id::text
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'tenantId'=${input.tenantId}
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'userId'=${input.actorUserId}
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'runId'=mail_run.id::text
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'sessionId'=mail_session.id::text
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'turnId'=mail_turn.id::text
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'threadId'=mail_thread.id::text
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'agentId'=mail_session.agent_id::text
                    AND mail_candidate.inherited_policy_json->'source_scope'->>'origin'='proactive_wake')
                  OR
                  (mail_candidate.inherited_policy_json->>'schema'='sara.conclusion.v1'
                    AND mail_candidate.inherited_policy_json->>'agent_id'=mail_session.agent_id::text
                    AND mail_candidate.inherited_policy_json->>'read_source_ref'='email_message:'||native_mail.id::text
                    AND mail_writer_step.tool_key='my_topics'
                    AND EXISTS (SELECT 1 FROM agent_session_step mail_read
                      WHERE mail_read.tenant_id=mail_run.tenant_id AND mail_read.run_id=mail_run.id
                        AND mail_read.session_id=mail_session.id AND mail_read.result_status='success'
                        AND mail_read.step_index<mail_writer_step.step_index
                        AND mail_read.id::text=mail_candidate.inherited_policy_json->>'source_step_id'))
                )
                AND mail_turn.requested_by_user_id=${input.actorUserId}::uuid AND mail_turn.agent_id=mail_session.agent_id
                AND mail_session.session_type='chat' AND mail_session.source_entity_type='chat_thread'
                AND mail_session.source_entity_id=mail_thread.id
                AND mail_thread.owner_user_id=${input.actorUserId}::uuid AND mail_thread.visibility='private' AND NOT mail_thread.is_archived
                AND mail_origin.role='system' AND mail_origin.deleted_at IS NULL AND mail_origin.ai_context_enabled
                AND mail_origin.superseded_by_message_id IS NULL
                AND mail_run.tool_scope_snapshot_json->'proactive'->>'schema'='sara.proactive.run.v1'
                AND mail_run.tool_scope_snapshot_json->'proactive'->>'user_id'=${input.actorUserId}
                AND mail_run.tool_scope_snapshot_json->'proactive'->>'source_turn_id'=mail_turn.id::text
                AND EXISTS (SELECT 1 FROM agent_session_pending_event mail_snapshot
                  WHERE mail_snapshot.tenant_id=mail_run.tenant_id AND mail_snapshot.session_id=mail_session.id
                    AND mail_snapshot.event_type='proactive.run.snapshot' AND mail_snapshot.dedupe_key='proactive:snapshot:'||mail_turn.id::text
                    AND mail_snapshot.event_payload=mail_run.tool_scope_snapshot_json->'proactive')
                AND EXISTS (SELECT 1 FROM agent_session_pending_event mail_wake
                  WHERE mail_wake.tenant_id=mail_run.tenant_id AND mail_wake.session_id=mail_session.id
                    AND mail_wake.event_type='proactive.wakeup' AND mail_wake.event_payload->>'chat_turn_id'=mail_turn.id::text
                    AND mail_wake.event_payload->>'message_id'=mail_origin.id::text
                    AND mail_wake.event_payload->>'execution_principal'=${input.actorUserId}
                    AND mail_wake.event_payload->'session_wake_cause'->>'schema'='sara.session-wake-cause.v1'
                    AND mail_wake.event_payload->'session_wake_cause'->>'cause_id'=mail_wake.id::text
                    AND mail_wake.event_payload->'session_wake_cause'->>'session_id'=mail_session.id::text)
                AND NOT EXISTS (SELECT 1 FROM object_ref mail_withheld WHERE mail_withheld.tenant_id=mail_run.tenant_id
                  AND ((mail_withheld.object_type='chat_run' AND mail_withheld.object_id=mail_run.id)
                    OR (mail_withheld.object_type='chat_turn' AND mail_withheld.object_id=mail_turn.id)
                    OR (mail_withheld.object_type='chat_thread' AND mail_withheld.object_id=mail_thread.id)
                    OR (mail_withheld.object_type='chat_message' AND mail_withheld.object_id=mail_origin.id))
                  AND (mail_withheld.no_ai_usage OR mail_withheld.deleted_at IS NOT NULL OR mail_withheld.visibility_scope IN ('restricted','audit_only')))
                AND mail_evidence.locator_type='text_span' AND mail_evidence.locator_json->>'type'='text_span'
                AND mail_evidence.locator_json->'segment_ref'->>'tenant_id'=${input.tenantId}
                AND mail_evidence.locator_json->'segment_ref'->>'object_type'='email_message'
                AND mail_evidence.locator_json->'segment_ref'->>'object_id'=native_mail.id::text
                AND length(mail_evidence.quote_text)>0
                AND mail_evidence.policy_snapshot_json->'provenance'->>'source'='mail'
                AND mail_evidence.policy_snapshot_json->'provenance'->>'origin'='proactive_wake'
                AND mail_evidence.policy_snapshot_json->'provenance'->>'form' IN ('literal','summarized')
            ))
          OR
          (ref.object_type='chat_run' AND ref.source_kind='system_created' AND ref.visibility_scope='scope'
            AND ref.owner_user_id=${input.actorUserId}::uuid
            AND EXISTS (
              SELECT 1 ${readKnowledge('operation', 'local').from} materialization
              JOIN atomic_unit_candidate candidate ON candidate.tenant_id=materialization.tenant_id
                AND candidate.workspace_key=materialization.workspace_key AND candidate.id=materialization.candidate_id
                AND candidate.created_at=materialization.candidate_created_at
              JOIN agent_session_run writer_run ON writer_run.tenant_id=candidate.tenant_id AND writer_run.id=candidate.origin_run_id
              JOIN agent_session_run run ON run.tenant_id=candidate.tenant_id
                AND run.id::text=COALESCE(candidate.inherited_policy_json->>'source_run_id',candidate.origin_run_id::text)
              JOIN agent_session session ON session.tenant_id=run.tenant_id AND session.id=run.session_id
              JOIN agent_session_step step ON step.tenant_id=run.tenant_id AND step.run_id=run.id
                AND step.session_id=session.id AND step.id::text=COALESCE(
                  candidate.inherited_policy_json->>'source_step_id',
                  CASE WHEN candidate.inherited_policy_json->>'schema'='sara.conclusion.v1'
                    THEN candidate.inherited_policy_json->>'writer_step_id' END)
              ${readKnowledge('evidence', 'local').join} evidence ON evidence.tenant_id=source.tenant_id AND evidence.workspace_key=source.workspace_key
                AND evidence.unit_id=source.unit_id AND evidence.evidence_object_ref_id=ref.id
                AND evidence.source_version=source.source_version AND evidence.source_hash=source.source_hash
              WHERE materialization.tenant_id=source.tenant_id AND materialization.workspace_key=source.workspace_key
                AND materialization.unit_id=source.unit_id AND run.id=ref.object_id
                AND candidate.inherited_policy_json->>'source_actor_user_id'=${input.actorUserId}
                AND (
                  (candidate.inherited_policy_json->>'schema'='sara.conclusion.v1'
                    AND candidate.label_key=unit.label_key AND candidate.label_schema_version=3
                    AND unit.label_schema_version=3
                    AND candidate.inherited_policy_json->>'writer_run_id'=run.id::text
                    AND candidate.inherited_policy_json->>'agent_id'=session.agent_id::text
                    AND candidate.inherited_policy_json->>'writer_turn_id' IS NOT DISTINCT FROM run.chat_turn_id::text
                    AND run.id=writer_run.id
                    AND evidence.policy_snapshot_json->'provenance'->>'source'='sara'
                    AND evidence.policy_snapshot_json->'provenance'->>'form'='inferred'
                    AND EXISTS (SELECT 1 FROM agent_session_step conclusion_writer
                      WHERE conclusion_writer.tenant_id=run.tenant_id AND conclusion_writer.run_id=run.id
                        AND conclusion_writer.session_id=session.id AND conclusion_writer.result_status='success'
                        AND conclusion_writer.id::text=candidate.inherited_policy_json->>'writer_step_id'
                        AND ((conclusion_writer.id=step.id AND conclusion_writer.tool_key IN ('knowledge_remember', 'knowledge_correct'))
                          OR (step.step_index<conclusion_writer.step_index AND conclusion_writer.tool_key='my_topics'))))
                  OR
                  (candidate.inherited_policy_json->>'schema'='sara.run.tool-statement.v1'
                    AND candidate.inherited_policy_json->>'producer_key'='run-tool-remember-v1'
                    -- A prior tool result must retain both principals and the exact same private thread.
                    AND (run.id=writer_run.id OR (
                      candidate.inherited_policy_json->>'writer_run_id'=writer_run.id::text
                      AND candidate.inherited_policy_json->>'writer_turn_id'=writer_run.chat_turn_id::text
                      AND run.finished_at IS NOT NULL AND run.finished_at<=writer_run.started_at
                      AND step.created_at<=writer_run.started_at
                      AND candidate.inherited_policy_json->'source_scope'->>'tenantId'=${input.tenantId}
                      AND candidate.inherited_policy_json->'source_scope'->>'userId'=${input.actorUserId}
                      AND candidate.inherited_policy_json->'source_scope'->>'runId'=run.id::text
                      AND candidate.inherited_policy_json->'source_scope'->>'sessionId'=session.id::text
                      AND candidate.inherited_policy_json->'source_scope'->>'turnId'=run.chat_turn_id::text
                      AND candidate.inherited_policy_json->'source_scope'->>'threadId'=session.source_entity_id::text
                      AND EXISTS (
                        SELECT 1 FROM chat_turn writer_turn
                        JOIN agent_session writer_session ON writer_session.tenant_id=writer_turn.tenant_id
                          AND writer_session.id=writer_run.session_id AND writer_session.id=writer_turn.agent_session_id
                        JOIN chat_messages writer_message ON writer_message.id=writer_turn.user_message_id
                          AND writer_message.thread_id=writer_turn.thread_id
                        JOIN chat_threads writer_thread ON writer_thread.tenant_id=writer_turn.tenant_id
                          AND writer_thread.id=writer_turn.thread_id
                        WHERE writer_turn.tenant_id=writer_run.tenant_id AND writer_turn.id=writer_run.chat_turn_id
                          AND writer_turn.id=candidate.origin_turn_id
                          AND writer_turn.requested_by_user_id=${input.actorUserId}::uuid
                          AND writer_turn.thread_id=session.source_entity_id
                          AND writer_session.session_type='chat' AND writer_session.agent_id=writer_turn.agent_id
                          AND writer_session.source_entity_type='chat_thread' AND writer_session.source_entity_id=writer_turn.thread_id
                          AND writer_thread.owner_user_id=${input.actorUserId}::uuid AND writer_thread.visibility='private'
                          AND writer_message.deleted_at IS NULL AND writer_message.ai_context_enabled
                          AND writer_message.superseded_by_message_id IS NULL
                          AND (writer_message.role='user' OR (writer_message.role='system'
                            AND writer_run.tool_scope_snapshot_json->'proactive'->>'user_id'=${input.actorUserId}))
                      )
                    )))
                )
                AND step.result_status='success'
                AND evidence.locator_type='tool_artifact' AND evidence.locator_json->>'type'='tool_artifact'
                AND evidence.locator_json->'artifact_ref'->>'tenant_id'=${input.tenantId}
                AND evidence.locator_json->'artifact_ref'->>'object_type'='chat_run'
                AND evidence.locator_json->'artifact_ref'->>'object_id'=run.id::text
                AND evidence.locator_json->'result_path'=jsonb_build_array('steps','step-'||step.id::text,'tool_result')
                AND ((run.chat_turn_id IS NULL AND session.session_type IN ('task','routine')
                    AND evidence.policy_snapshot_json->'provenance'->>'origin'='background_run')
                  OR EXISTS (SELECT 1 FROM chat_turn turn JOIN chat_messages origin_message ON origin_message.id=turn.user_message_id
                    JOIN chat_threads origin_thread ON origin_thread.tenant_id=turn.tenant_id AND origin_thread.id=turn.thread_id
                    WHERE turn.tenant_id=run.tenant_id AND turn.id=run.chat_turn_id AND turn.agent_session_id=session.id
                      AND turn.requested_by_user_id=${input.actorUserId}::uuid AND session.session_type='chat'
                      AND turn.agent_id=session.agent_id AND session.source_entity_type='chat_thread'
                      AND session.source_entity_id=turn.thread_id AND origin_message.thread_id=turn.thread_id
                      AND origin_thread.owner_user_id=${input.actorUserId}::uuid AND origin_thread.visibility='private'
                      AND ((origin_message.role='user' AND evidence.policy_snapshot_json->'provenance'->>'origin'='chat')
                        OR (origin_message.role='system' AND evidence.policy_snapshot_json->'provenance'->>'origin'='proactive_wake'
                          AND run.tool_scope_snapshot_json->'proactive'->>'user_id'=${input.actorUserId}))))
            ))
        ),false)) AS allowed
    ${readKnowledge('unit', 'local').from} unit
    ${readKnowledge('source', 'local').join} source ON source.tenant_id=unit.tenant_id
      AND source.workspace_key=unit.workspace_key AND source.unit_id=unit.id
    LEFT JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.source_object_ref_id
    LEFT JOIN chat_messages message ON ref.object_type='chat_message' AND message.id=ref.object_id
    LEFT JOIN chat_threads thread ON thread.tenant_id=source.tenant_id AND thread.id=message.thread_id
    WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${WORKSPACE_KEY}::uuid AND unit.id=${input.targetId}::uuid
  `.execute(transaction)
  if (result.rows[0]?.allowed !== true) throw new AtomicUnitGovernedActionError('AU7_OPERATION_DENIED',
    'Die Belege gehören nicht zu deiner eigenen Chat-Aussage oder einem belegten Werkzeugfakt deines eigenen Laufs.',403)
}

function isCompensationAction(
  action: string
): action is 'revert_confirm' | 'revert_correct' | 'reinstate' {
  return action === 'revert_confirm' || action === 'revert_correct' || action === 'reinstate'
}

/** The existing reinstate operation restores the deletion projection and its exact saved heads.
 * A historical/superseded assertion has no saved head: Undo must never promote it to current. */
/** Restore a previously headless contradiction side only onto the head settled by S5. */
async function restoreContradictionSide(transaction: TransactionDb, input: AtomicUnitGovernedActionInput, operationId: string): Promise<boolean> {
  const groups = await sql<{group_id: string}>`SELECT DISTINCT contradiction_group_id::text group_id
    ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
      AND unit_id=${input.targetId}::uuid AND contradiction_group_id IS NOT NULL`.execute(transaction)
  if (!groups.rows.length) return false
  for (const {group_id: groupId} of groups.rows) {
    const heads = await sql<{id:string; hash:string; version:string; exposure:string; unit_id:string|null; assessment_id:string|null; reason:string; transition_type:string}>`
      SELECT h.id::text, encode(h.head_key_hash,'hex') hash, h.head_version::text version,
        h.exposure_state exposure, h.current_unit_id::text unit_id, h.current_assessment_id::text assessment_id,
        t.reason_code reason, t.transition_type
      ${readKnowledge('head').from} h ${readKnowledge('transition').join} t
        ON t.tenant_id=h.tenant_id AND t.workspace_key=h.workspace_key
        AND t.affected_head_key=h.head_key_hash AND t.transition_operation_id=h.winning_operation_id
      WHERE h.tenant_id=${input.tenantId}::uuid AND h.workspace_key=${WORKSPACE_KEY}::uuid
        AND EXISTS (SELECT 1 ${readKnowledge('transition').from} settled
          WHERE settled.tenant_id=h.tenant_id AND settled.workspace_key=h.workspace_key
            AND settled.affected_head_key=h.head_key_hash AND settled.prior_head_contradiction_group_id=${groupId}::uuid
            AND settled.reason_code IN ('CONTRADICTION_SIDE_REMOVED','CONTRADICTION_SIDES_REMOVED')
            AND (settled.resulting_head_version=h.head_version OR
              (t.transition_type='user_reinstate' AND settled.resulting_head_version=h.head_version-1)))
      ORDER BY h.head_key_hash FOR UPDATE OF h`.execute(transaction)
    if (!heads.rows.length) throw stale()
    for (const head of heads.rows) {
      if (!['CONTRADICTION_SIDE_REMOVED','CONTRADICTION_SIDES_REMOVED'].includes(head.reason) && head.transition_type !== 'user_reinstate') throw stale()
      const toContested = head.exposure === 'active' && head.unit_id !== null && head.unit_id !== input.targetId
      if (head.exposure !== 'inactive' && !toContested) throw stale()
      if (toContested) {
        const member = await sql<{ok:boolean}>`SELECT EXISTS (SELECT 1 ${readKnowledge('transition').from}
          WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
            AND unit_id=${head.unit_id}::uuid AND contradiction_group_id=${groupId}::uuid) ok`.execute(transaction)
        if (!member.rows[0]?.ok) throw stale()
      }
      const assessment = await sql<{id:string}>`SELECT id::text ${readKnowledge('assessment').from}
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${input.targetId}::uuid
        ORDER BY created_at DESC,id DESC LIMIT 1`.execute(transaction)
      if (!assessment.rows[0]) throw stale()
      const op = stableOperationId('restore-contradiction-head-v1', {operationId, hash:head.hash})
      await sql`INSERT INTO public.atomic_unit_transition
        (id,tenant_id,workspace_key,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
         contradiction_group_id,affected_head_key,prior_head_unit_id,prior_head_assessment_id,new_head_unit_id,new_head_assessment_id,
         new_head_contradiction_group_id,prior_head_exposure_state,new_head_exposure_state,expected_head_version,resulting_head_version,transition_operation_id,effective_at)
        VALUES (${stableOperationId('restore-contradiction-row-v1',op)}::uuid,${input.tenantId}::uuid,${WORKSPACE_KEY}::uuid,${input.targetId}::uuid,
          (SELECT coalesce(max(unit_sequence),0)+1 ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${input.targetId}::uuid),
          'inactive',${toContested ? 'contradicted' : 'active'},'user_reinstate',${input.reasonCode},'human_user',
          ${toContested ? groupId : null}::uuid,decode(${head.hash},'hex'),${head.unit_id}::uuid,${head.assessment_id}::uuid,
          ${toContested ? null : input.targetId}::uuid,${toContested ? null : assessment.rows[0].id}::uuid,
          ${toContested ? groupId : null}::uuid,${head.exposure},${toContested ? 'contested' : 'active'},
          ${Number(head.version)},${Number(head.version)+1},${op}::uuid,NOW())`.execute(transaction)
      const updated = await sql<{id:string}>`UPDATE public.atomic_unit_head SET
        current_unit_id=${toContested ? null : input.targetId}::uuid,
        current_assessment_id=${toContested ? null : assessment.rows[0].id}::uuid,
        contradiction_group_id=${toContested ? groupId : null}::uuid,exposure_state=${toContested ? 'contested' : 'active'},
        head_version=head_version+1,winning_operation_id=${op}::uuid,updated_at=NOW()
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND id=${head.id}::uuid
          AND head_version=${Number(head.version)} AND exposure_state=${head.exposure}
          AND current_unit_id IS NOT DISTINCT FROM ${head.unit_id}::uuid
          AND current_assessment_id IS NOT DISTINCT FROM ${head.assessment_id}::uuid RETURNING id`.execute(transaction)
      if (updated.rows.length !== 1) throw stale()
    }
  }
  return true
}

async function restoreTrashedUnit(
  transaction: TransactionDb, input: AtomicUnitGovernedActionInput, operationId: string
): Promise<AtomicUnitGovernedSemanticResult | null> {
  const row = await sql<{ heads_json: unknown; lifecycle_changed: boolean; deleted_at: Date | null; restorable: boolean; operation_id: string }>`
    SELECT heads_json, lifecycle_changed, deleted_at, purge_at > NOW() AS restorable, operation_id::text
    ${readKnowledge('trash').from} WHERE tenant_id=${input.tenantId}::uuid
      AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${input.targetId}::uuid
  `.execute(transaction)
  const trash = row.rows[0]
  if (!trash) return null // Existing Wiki revision compensation remains the owner of legacy retracts.
  if (!trash.deleted_at && trash.operation_id === operationId) return {
    status:'unit_reinstate', staleReadsBlocked:true, details:{restored:true,exactRetry:true}}
  if (!trash.deleted_at || !trash.restorable) throw stale()
  await readUnit(transaction, input)
  const sources = await readSourceFences(transaction, input)
  assertPolicyRevision(input, sources)
  if (sources.some(source => source.deleted || source.no_ai_usage)) throw stale()
  const revision = await sql<{ revision: string }>`SELECT max(unit_sequence)::text AS revision
    ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid
      AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${input.targetId}::uuid`.execute(transaction)
  if (input.expectedRevision !== null && Number(revision.rows[0]?.revision) !== input.expectedRevision) throw stale()
  const saved = z.array(headSchema).parse(trash.heads_json)
  if (!saved.length && input.expectedRevision === null) throw stale()
  const expected = Object.fromEntries(saved.map(head => [head.head_key_hash, head.head_version + 1]))
  if (canonicalJson(expected) !== canonicalJson(input.expectedHeadVersions)) throw stale()
  if (!saved.length) await restoreContradictionSide(transaction, input, operationId)
  // All-or-nothing: a newly occupied head causes a conflict, never an overwrite.
  if (trash.lifecycle_changed) await appendCompensationLifecycle(transaction, input, operationId)
  for (const head of saved) {
    const headOperation = stableOperationId('atomic-unit-trash-restore-head-v1', {operationId, hash: head.head_key_hash})
    await sql`INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, affected_head_key, prior_head_unit_id,
      new_head_unit_id, prior_head_assessment_id, new_head_assessment_id, new_head_contradiction_group_id,
      prior_head_exposure_state, new_head_exposure_state, expected_head_version,
      resulting_head_version, transition_operation_id, effective_at
    ) VALUES (${stableOperationId('atomic-unit-trash-restore-row-v1', headOperation)}::uuid,
      ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.targetId}::uuid,
      (SELECT coalesce(max(unit_sequence),0)+1 ${readKnowledge('transition').from}
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${input.targetId}::uuid),
      'inactive', ${head.exposure_state === 'contested' ? 'contradicted' : 'active'}, 'user_reinstate', ${input.reasonCode}, 'human_user',
      decode(${head.head_key_hash},'hex'), NULL, ${input.targetId}::uuid, NULL,
      ${head.current_assessment_id}::uuid, ${head.contradiction_group_id ?? null}::uuid, 'inactive', ${head.exposure_state},
      ${head.head_version + 1}, ${head.head_version + 2}, ${headOperation}::uuid, NOW())`.execute(transaction)
    const updated = await sql<{id: string}>`UPDATE public.atomic_unit_head
      SET current_unit_id=${input.targetId}::uuid, current_assessment_id=${head.current_assessment_id}::uuid,
        exposure_state=${head.exposure_state}, contradiction_group_id=${head.contradiction_group_id ?? null}::uuid, head_version=head_version+1,
        winning_operation_id=${headOperation}::uuid, updated_at=NOW()
      WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
        AND head_key_hash=decode(${head.head_key_hash},'hex') AND head_version=${head.head_version + 1}
        AND current_unit_id IS NULL AND current_assessment_id IS NULL AND exposure_state='inactive'
      RETURNING id`.execute(transaction)
    if (updated.rows.length !== 1) throw stale()
  }
  if (canonicalJson(await readSourceFences(transaction, input)) !== canonicalJson(sources)) throw stale()
  await sql`UPDATE public.atomic_unit_trash SET deleted_at=NULL, deleted_by=NULL, purge_at=NULL, operation_id=${operationId}::uuid
    WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
      AND unit_id=${input.targetId}::uuid`.execute(transaction)
  return {status:'unit_reinstate', staleReadsBlocked:true,
    details:{restored:true, restoredHeadCount:saved.length, historicalOnly:saved.length === 0}}
}

/** The Wiki compensation branch owns one head at a time; every read and write shares this transaction. */
async function compensateUnitHead(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string
): Promise<AtomicUnitGovernedSemanticResult> {
  if (
    input.targetKind !== 'unit' ||
    !input.expectedPolicyRevision ||
    Object.keys(input.expectedHeadVersions).length !== 1 ||
    input.correctionText !== null ||
    input.proposedScope !== null ||
    input.canonicalUpdate !== null
  ) {
    throw invalidTarget(
      'Compensation requires exactly one fenced unit head and no canonical update.'
    )
  }
  const assessmentId = stableOperationId(
    'atomic-unit-governed-compensation-assessment-v1',
    operationId
  )
  const alreadyApplied = await sql<{ readonly id: string }>`
    SELECT id::text ${readKnowledge('assessment').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid AND id = ${assessmentId}::uuid
  `.execute(transaction)
  if (alreadyApplied.rows.length) {
    return compensationResult(input.action, assessmentId, true)
  }

  await readUnit(transaction, input)
  const sourcesBefore = await readSourceFences(transaction, input)
  assertPolicyRevision(input, sourcesBefore)
  const hashes = Object.keys(input.expectedHeadVersions)
  const rows = await sql<unknown>`
    SELECT encode(head_key_hash, 'hex') AS head_key_hash, head_version,
      current_unit_id::text, current_assessment_id::text,
      contradiction_group_id::text, exposure_state
    ${readKnowledge('head').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND encode(head_key_hash, 'hex') = ANY(${hashes}::text[])
    ORDER BY head_key_hash FOR UPDATE
  `.execute(transaction)
  const heads = z.array(compensationHeadSchema).parse(rows.rows)
  if (heads.length !== 1) throw stale()
  const head = heads[0]!
  if (head.head_version !== input.expectedHeadVersions[head.head_key_hash]) throw stale()
  const expectedExposure =
    input.action === 'revert_confirm'
      ? 'active'
      : input.action === 'revert_correct'
        ? 'contested'
        : 'inactive'
  if (head.exposure_state !== expectedExposure) throw stale()
  if (input.action === 'revert_confirm' && head.current_unit_id !== input.targetId) throw stale()
  if (input.action !== 'revert_confirm' && head.current_unit_id !== null) throw stale()

  const transitionType =
    input.action === 'revert_confirm'
      ? 'head_reaffirmed'
      : input.action === 'revert_correct'
        ? 'user_correct'
        : 'user_retract'
  const prior = await sql<unknown>`
    SELECT prior_head_assessment_id::text, transition_type
    ${readKnowledge('transition').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid
      AND affected_head_key = decode(${head.head_key_hash}, 'hex')
      AND resulting_head_version = ${head.head_version}
      AND transition_type = ${transitionType}
      AND prior_head_unit_id = ${input.targetId}::uuid
      AND new_head_exposure_state = ${expectedExposure}
      AND new_head_assessment_id IS NOT DISTINCT FROM ${head.current_assessment_id}::uuid
    ORDER BY unit_sequence DESC LIMIT 2
  `.execute(transaction)
  if (prior.rows.length !== 1) throw stale()
  const original = compensationSourceTransitionSchema.parse(prior.rows[0])

  if (input.action !== 'revert_confirm') {
    await assertLatestRetiredLifecycle(transaction, input)
    if (input.action === 'revert_correct') {
      await rejectPendingCorrection(transaction, input, head)
    }
    await appendCompensationLifecycle(transaction, input, operationId)
  }

  const copied = await sql<{ readonly id: string }>`
    INSERT INTO public.atomic_unit_assessment (
      id, tenant_id, workspace_key, unit_id, support_state, confirmation_state,
      resolved_authority_class, confidence_kind, calibrated_score, limitations_json,
      source_set_hash, evidence_set_hash, authority_policy_version, label_policy_version,
      assessor_kind, assessor_version, assessment_operation_id
    )
    SELECT ${assessmentId}::uuid, tenant_id, workspace_key, unit_id,
      support_state, confirmation_state, resolved_authority_class, confidence_kind,
      calibrated_score, limitations_json, source_set_hash, evidence_set_hash,
      authority_policy_version, label_policy_version,
      'au7_governed_compensation', '1',
      ${stableOperationId('atomic-unit-governed-compensation-assessment-operation-v1', operationId)}::uuid
    ${readKnowledge('assessment').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid
      AND id = ${original.prior_head_assessment_id}::uuid
    RETURNING id::text
  `.execute(transaction)
  if (copied.rows.length !== 1) throw stale()

  const headOperationId = stableOperationId('atomic-unit-governed-compensation-head-v1', {
    operationId,
    headKeyHash: head.head_key_hash,
  })
  await sql`
    INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, affected_head_key,
      prior_head_unit_id, new_head_unit_id, prior_head_assessment_id,
      new_head_assessment_id, prior_head_contradiction_group_id,
      new_head_contradiction_group_id, prior_head_exposure_state,
      new_head_exposure_state, expected_head_version, resulting_head_version,
      transition_operation_id, effective_at
    ) VALUES (
      ${stableOperationId('atomic-unit-governed-compensation-head-row-v1', headOperationId)}::uuid,
      ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.targetId}::uuid,
      (SELECT COALESCE(MAX(unit_sequence), 0) + 1 ${readKnowledge('transition').from}
       WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
         AND unit_id = ${input.targetId}::uuid),
      ${input.action === 'revert_confirm' ? 'active' : input.action === 'revert_correct' ? 'contradicted' : 'inactive'},
      'active',
      ${input.action === 'revert_confirm' ? 'reverted_confirmation' : `user_${input.action}`},
      ${input.reasonCode}, 'human_user', decode(${head.head_key_hash}, 'hex'),
      ${head.current_unit_id}::uuid, ${input.targetId}::uuid,
      ${head.current_assessment_id}::uuid, ${assessmentId}::uuid,
      ${head.contradiction_group_id}::uuid, NULL,
      ${head.exposure_state}, 'active', ${head.head_version}, ${head.head_version + 1},
      ${headOperationId}::uuid, NOW()
    )
  `.execute(transaction)
  const updated = await sql<{ readonly id: string }>`
    UPDATE public.atomic_unit_head SET current_unit_id = ${input.targetId}::uuid,
      current_assessment_id = ${assessmentId}::uuid, contradiction_group_id = NULL,
      exposure_state = 'active', head_version = head_version + 1,
      winning_operation_id = ${headOperationId}::uuid, updated_at = NOW()
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND head_key_hash = decode(${head.head_key_hash}, 'hex')
      AND head_version = ${head.head_version}
      AND current_unit_id IS NOT DISTINCT FROM ${head.current_unit_id}::uuid
      AND current_assessment_id IS NOT DISTINCT FROM ${head.current_assessment_id}::uuid
      AND contradiction_group_id IS NOT DISTINCT FROM ${head.contradiction_group_id}::uuid
      AND exposure_state = ${head.exposure_state}
    RETURNING id::text
  `.execute(transaction)
  if (updated.rows.length !== 1) throw stale()
  const sourcesAfter = await readSourceFences(transaction, input)
  if (canonicalJson(sourcesAfter) !== canonicalJson(sourcesBefore)) throw stale()
  return compensationResult(input.action, assessmentId, false)
}

async function assertLatestRetiredLifecycle(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput
): Promise<void> {
  const expectedType = input.action === 'revert_correct' ? 'user_correct' : 'user_retract'
  const expectedState = input.action === 'revert_correct' ? 'superseded' : 'invalidated'
  const result = await sql<{ readonly transition_type: string; readonly next_state: string }>`
    SELECT transition_type, next_state ${readKnowledge('transition').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid AND affected_head_key IS NULL
    ORDER BY unit_sequence DESC LIMIT 1
  `.execute(transaction)
  if (
    result.rows[0]?.transition_type !== expectedType ||
    result.rows[0].next_state !== expectedState
  ) {
    throw stale()
  }
}

async function appendCompensationLifecycle(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string
): Promise<void> {
  const previousState = input.action === 'revert_correct' ? 'superseded' : 'invalidated'
  await sql`
    INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, transition_operation_id, effective_at
    ) VALUES (
      ${stableOperationId('atomic-unit-governed-compensation-lifecycle-row-v1', operationId)}::uuid,
      ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.targetId}::uuid,
      (SELECT COALESCE(MAX(unit_sequence), 0) + 1 ${readKnowledge('transition').from}
       WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
         AND unit_id = ${input.targetId}::uuid),
      ${previousState}, 'active', ${`user_${input.action}`}, ${input.reasonCode},
      'human_user',
      ${stableOperationId('atomic-unit-governed-compensation-lifecycle-operation-v1', operationId)}::uuid,
      NOW()
    )
  `.execute(transaction)
}

async function rejectPendingCorrection(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  head: z.infer<typeof compensationHeadSchema>
): Promise<void> {
  const originalVersion = head.head_version - 1
  const operations = await sql<{ readonly operation_id: string }>`
    SELECT operation_id::text FROM public.atomic_unit_governed_action
    WHERE tenant_id = ${input.tenantId}::uuid AND target_kind = 'unit'
      AND target_id = ${input.targetId}::uuid AND action = 'correct'
      AND expected_head_versions ->> ${head.head_key_hash} = ${String(originalVersion)}
    ORDER BY created_at DESC, id DESC LIMIT 2
  `.execute(transaction)
  if (operations.rows.length !== 1) throw stale()
  const candidate = await readGovernedMemoryCandidate(
    transaction,
    input,
    operations.rows[0]!.operation_id,
    'correct'
  )
  if (!candidate || candidate.candidate_status !== 'pending') throw stale()
  try {
    const reviewed = await new MemoryFirewallService(transaction).reviewMemoryCandidate({
      tenantId: input.tenantId,
      candidateId: candidate.id,
      actorUserId: input.actorUserId,
      action: 'reject',
      reason: input.reasonCode,
      expectedRevision: 0,
      governedOperationId: stableOperationId('atomic-unit-governed-compensation-review-v1', {
        tenantId: input.tenantId,
        requestId: input.requestId,
      }),
    })
    if (!reviewed || reviewed.candidate.candidate_status !== 'rejected') throw stale()
  } catch (error) {
    throw boundedFirewallError(error)
  }
}

function compensationResult(
  action: string,
  assessmentId: string,
  exactRetry: boolean
): AtomicUnitGovernedSemanticResult {
  return {
    status: `unit_${action}`,
    staleReadsBlocked: false,
    details: {
      assessmentId,
      exposureState: 'active',
      canonicalBusinessWritePerformed: false,
      exactRetry,
    },
  }
}

async function decideCandidate(
  db: Kysely<Database>,
  input: AtomicUnitGovernedActionInput,
  operationId: string,
  canonical: CanonicalCandidate | null
): Promise<AtomicUnitGovernedSemanticResult> {
  if (input.targetKind !== 'candidate' || input.expectedRevision === null) {
    throw invalidTarget('Candidate decisions require a canonical candidate target and revision.')
  }
  if (!canonical) throw notFound()
  const action = input.action === 'confirm' ? 'accept' : 'reject'
  const firewall = new MemoryFirewallService(db)

  try {
    const reviewed =
      canonical.kind === 'relation'
        ? await firewall.reviewRelationCandidate({
            tenantId: input.tenantId,
            candidateId: canonical.candidate.id,
            actorUserId: input.actorUserId,
            action,
            reason: input.reasonCode,
            expectedRevision: input.expectedRevision,
            governedOperationId: operationId,
          })
        : await firewall.reviewMemoryCandidate({
            tenantId: input.tenantId,
            candidateId: canonical.candidate.id,
            actorUserId: input.actorUserId,
            action,
            reason: input.reasonCode,
            explicitSensitiveConfirmation: action === 'accept',
            expectedRevision: input.expectedRevision,
            governedOperationId: operationId,
          })
    if (!reviewed) throw notFound()
    assertReviewEvidence(reviewed, canonical.kind, input, operationId)

    const canonicalRelationshipCreated =
      canonical.kind === 'relation'
        ? Boolean(
            (reviewed.candidate as Database['prepared_object_relation_candidate'])
              .promoted_relationship_id
          )
        : false
    const promotionPending =
      action === 'accept' && reviewed.candidate.candidate_status !== 'promoted'
    return {
      status:
        action === 'reject'
          ? 'candidate_rejected'
          : reviewed.candidate.candidate_status === 'promoted'
            ? 'candidate_promoted'
            : 'candidate_accepted_pending_promotion',
      staleReadsBlocked: false,
      details: {
        canonicalCandidateId: reviewed.candidate.id,
        canonicalCandidateKind: canonical.kind,
        canonicalCandidateStatus: reviewed.candidate.candidate_status,
        candidateRevision: reviewed.candidateRevision,
        reviewEventId: reviewed.reviewEvent.id,
        promotionJobId: reviewed.job?.id ?? null,
        promotionPending,
        canonicalRelationshipCreated,
        canonicalTransitionCompleted: true,
        lifecyclePending: false,
        exactRetry: reviewed.exactRetry,
      },
    }
  } catch (error) {
    throw boundedFirewallError(error)
  }
}

async function proposeScopePromotion(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string,
  canonical: CanonicalCandidate | null
): Promise<AtomicUnitGovernedSemanticResult> {
  if (!input.proposedScope || input.targetKind === 'legacy_family') {
    throw invalidTarget('Scope promotion requires a canonical candidate or unit and a scope.')
  }
  const existing = await readGovernedMemoryCandidate(
    transaction,
    input,
    operationId,
    'promote_scope'
  )
  if (existing) {
    return pendingProposalResult(transaction, existing, 'scope_promotion', true)
  }

  let objectRefId: string
  let sourceObjectRefIds: string[]
  let evidenceRefs: string[]
  let targetProvenance: Readonly<Record<string, unknown>>

  if (input.targetKind === 'unit') {
    if (!input.expectedPolicyRevision || !Object.keys(input.expectedHeadVersions).length) {
      throw stale()
    }
    const unit = await readUnit(transaction, input)
    const sources = await readSourceFences(transaction, input)
    assertPolicyRevision(input, sources)
    assertHeadVersions(input, await readHeads(transaction, input))
    objectRefId = unit.primary_scope_object_ref_id
    sourceObjectRefIds = unique([
      unit.subject_object_ref_id,
      unit.primary_scope_object_ref_id,
      ...sources.map((source) => source.source_object_ref_id),
    ])
    evidenceRefs = sourceObjectRefIds.map((id) => `object_ref:${id}`)
    targetProvenance = {
      source_unit_id: unit.id,
      source_label_key: unit.label_key,
      source_label_schema_version: unit.label_schema_version,
      source_semantic_fingerprint: unit.semantic_fingerprint,
    }
  } else {
    if (input.expectedRevision === null) throw stale()
    if (!canonical) throw notFound()
    const revision = await readCanonicalCandidateRevision(
      transaction,
      input.tenantId,
      canonical.kind,
      canonical.candidate.id
    )
    if (revision !== input.expectedRevision || !candidateCanProposePromotion(canonical)) {
      throw stale()
    }
    if (canonical.kind === 'relation') {
      objectRefId = canonical.candidate.source_object_ref_id
      sourceObjectRefIds = unique([
        canonical.candidate.source_object_ref_id,
        canonical.candidate.target_object_ref_id ?? '',
        ...objectRefIds(canonical.candidate.evidence),
      ])
    } else {
      objectRefId = canonical.candidate.object_ref_id
      sourceObjectRefIds = unique([
        canonical.candidate.object_ref_id,
        ...objectRefIds(canonical.candidate.evidence),
      ])
    }
    evidenceRefs = sourceObjectRefIds.map((id) => `object_ref:${id}`)
    targetProvenance = {
      source_candidate_id: canonical.candidate.id,
      source_candidate_kind: canonical.kind,
      source_candidate_revision: revision,
      source_candidate_status: canonical.candidate.candidate_status,
    }
  }

  const proposed = await new MemoryFirewallService(transaction).proposeMemoryCandidateInTransaction(
    transaction,
    {
      tenantId: input.tenantId,
      objectRefId,
      memoryType: `atomic_unit_scope_promotion_${input.targetKind}_${input.targetId}_${operationId}`,
      memoryText: `Governed scope-promotion proposal for ${input.targetKind} ${input.targetId}.`,
      evidenceRefs,
      sourceObjectRefIds,
      confidenceScore: 1,
      candidateSource: 'user_explicit',
      evidenceMetadata: {
        governed_operation_id: operationId,
        governed_action: 'promote_scope',
        actor_user_id: input.actorUserId,
        reason_code: input.reasonCode,
        proposed_scope: input.proposedScope,
        canonical_candidate_authority: 'prepared_memory_candidate',
        scope_promotion_completed: false,
        canonical_business_write_performed: false,
        ...targetProvenance,
      },
    }
  )
  assertPendingProposal(proposed)
  return pendingProposalResult(transaction, proposed.candidate, 'scope_promotion', false)
}

/** Reconcile heads after a contradiction side is withdrawn. The caller owns the transaction. */
export async function settleContestedHeads(transaction: TransactionDb, input: {
  tenantId: string; unitId: string; operationId: string
  actor: 'human_user' | 'deterministic_runtime'; reasonCode: string
}): Promise<void> {
  const heads = await sql<{id: string; hash: string; head_version: string; contradiction_group_id: string}>`
    SELECT h.id::text, encode(h.head_key_hash,'hex') hash, h.head_version::text,
      h.contradiction_group_id::text
    ${readKnowledge('head').from} h
    WHERE h.tenant_id=${input.tenantId}::uuid AND h.workspace_key=${WORKSPACE_KEY}::uuid
      AND h.exposure_state='contested' AND h.contradiction_group_id IN (
        SELECT contradiction_group_id ${readKnowledge('transition').from}
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
          AND unit_id=${input.unitId}::uuid AND contradiction_group_id IS NOT NULL)
    ORDER BY h.head_key_hash FOR UPDATE`.execute(transaction)
  for (const head of heads.rows) {
    const sides = await sql<{unit_id: string; state: string | null; assessment_id: string | null}>`
      SELECT members.unit_id::text, lifecycle.next_state state, assessment.id::text assessment_id
      FROM (SELECT DISTINCT unit_id ${readKnowledge('transition').from}
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
          AND contradiction_group_id=${head.contradiction_group_id}::uuid) members
      LEFT JOIN LATERAL (SELECT next_state ${readKnowledge('transition').from} t
        WHERE t.tenant_id=${input.tenantId}::uuid AND t.workspace_key=${WORKSPACE_KEY}::uuid
          AND t.unit_id=members.unit_id AND t.affected_head_key IS NULL
        ORDER BY t.unit_sequence DESC LIMIT 1) lifecycle ON true
      LEFT JOIN LATERAL (SELECT id ${readKnowledge('assessment').from} a
        WHERE a.tenant_id=${input.tenantId}::uuid AND a.workspace_key=${WORKSPACE_KEY}::uuid
          AND a.unit_id=members.unit_id ORDER BY a.created_at DESC, a.id DESC LIMIT 1) assessment ON true
      WHERE NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} tr
        WHERE tr.tenant_id=${input.tenantId}::uuid AND tr.workspace_key=${WORKSPACE_KEY}::uuid
          AND tr.unit_id=members.unit_id AND tr.deleted_at IS NOT NULL)
        AND (lifecycle.next_state IS NULL OR lifecycle.next_state NOT IN ('superseded','invalidated','expired','archived'))
      ORDER BY members.unit_id`.execute(transaction)
    if (sides.rows.length >= 2) continue
    const side = sides.rows[0]
    if (side && !side.assessment_id) throw stale()
    const unitId = side?.unit_id ?? input.unitId
    const op = stableOperationId('settle-contested-head-v1', {operationId: input.operationId, head: head.hash})
    if (side?.state === 'contradicted') {
      const lifecycleOp = stableOperationId('settle-contested-lifecycle-v1', op)
      await sql`INSERT INTO public.atomic_unit_transition
        (id,tenant_id,workspace_key,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,effective_at)
        VALUES (${stableOperationId('settle-contested-lifecycle-row-v1', op)}::uuid,${input.tenantId}::uuid,${WORKSPACE_KEY}::uuid,${unitId}::uuid,
          (SELECT coalesce(max(unit_sequence),0)+1 ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${unitId}::uuid),
          'contradicted','active','activated','CONTRADICTION_SIDE_REMOVED',${input.actor},${lifecycleOp}::uuid,NOW())`.execute(transaction)
    }
    await sql`INSERT INTO public.atomic_unit_transition
      (id,tenant_id,workspace_key,unit_id,unit_sequence,previous_state,next_state,transition_type,reason_code,actor_type,
       affected_head_key,new_head_unit_id,new_head_assessment_id,prior_head_contradiction_group_id,
       prior_head_exposure_state,new_head_exposure_state,expected_head_version,resulting_head_version,transition_operation_id,effective_at)
      VALUES (${stableOperationId('settle-contested-head-row-v1', op)}::uuid,${input.tenantId}::uuid,${WORKSPACE_KEY}::uuid,${unitId}::uuid,
        (SELECT coalesce(max(unit_sequence),0)+1 ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${unitId}::uuid),
        ${side ? 'contradicted' : 'active'},${side ? 'active' : 'inactive'},${side ? 'activated' : 'user_retract'},
        ${side ? 'CONTRADICTION_SIDE_REMOVED' : 'CONTRADICTION_SIDES_REMOVED'},${input.actor},decode(${head.hash},'hex'),
        ${side?.unit_id ?? null}::uuid,${side?.assessment_id ?? null}::uuid,${head.contradiction_group_id}::uuid,
        'contested',${side ? 'active' : 'inactive'},${Number(head.head_version)},${Number(head.head_version)+1},${op}::uuid,NOW())`.execute(transaction)
    const updated = await sql<{id: string}>`UPDATE public.atomic_unit_head SET
      current_unit_id=${side?.unit_id ?? null}::uuid,current_assessment_id=${side?.assessment_id ?? null}::uuid,
      contradiction_group_id=NULL,exposure_state=${side ? 'active' : 'inactive'},head_version=head_version+1,
      winning_operation_id=${op}::uuid,updated_at=NOW()
      WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid AND id=${head.id}::uuid
        AND head_version=${Number(head.head_version)} AND exposure_state='contested'
        AND contradiction_group_id=${head.contradiction_group_id}::uuid RETURNING id`.execute(transaction)
    if (updated.rows.length !== 1) throw stale()
  }
}

async function blockUnitHeads(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string
): Promise<AtomicUnitGovernedSemanticResult> {
  if (input.targetKind !== 'unit' || !input.expectedPolicyRevision) {
    throw invalidTarget('Governed unit actions require a unit and policy revision.')
  }
  if (input.action === 'correct') {
    throw invalidTarget('Corrections materialize a replacement unit; they never only block heads.')
  }
  if (input.action === 'retract') {
    const replay = await sql<{unit_id: string}>`SELECT unit_id ${readKnowledge('trash').from}
      WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
        AND unit_id=${input.targetId}::uuid AND operation_id=${operationId}::uuid
        AND deleted_at IS NOT NULL`.execute(transaction)
    if (replay.rows.length) return {status:'unit_retract',staleReadsBlocked:true,
      details:{exposureState:'inactive',exactRetry:true,historyPreserved:true}}
  }
  const existing = await readAppliedUnitAction(transaction, input, operationId)
  if (existing) {
    const exposureState = input.action === 'forget' ? 'hidden' : 'inactive'
    return {
      status: `unit_${input.action}`,
      staleReadsBlocked: true,
      details: {
        blockedHeadCount: null,
        exposureState,
        nextState: existing.next_state,
        canonicalBusinessWritePerformed: false,
        exactRetry: true,
      },
    }
  }

  await readUnit(transaction, input)
  const sourcesBefore = await readSourceFences(transaction, input)
  assertPolicyRevision(input, sourcesBefore)
  const heads = await readHeads(transaction, input)
  assertHeadVersions(input, heads)

  if (input.action === 'retract' && !heads.length) {
    const revision = await sql<{revision: string}>`SELECT max(unit_sequence)::text AS revision
      ${readKnowledge('transition').from} WHERE tenant_id=${input.tenantId}::uuid
        AND workspace_key=${WORKSPACE_KEY}::uuid AND unit_id=${input.targetId}::uuid`.execute(transaction)
    if (!input.expectedRevision || Number(revision.rows[0]?.revision) !== input.expectedRevision) throw stale()
  }
  if (input.action === 'retract') {
    const stored = await sql<{unit_id: string}>`INSERT INTO public.atomic_unit_trash
      (tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed)
      VALUES (${input.tenantId}::uuid,${WORKSPACE_KEY}::uuid,${input.targetId}::uuid,
        NOW(),${input.actorUserId}::uuid,NOW()+interval '30 days',${operationId}::uuid,
        ${JSON.stringify(heads)}::jsonb,${heads.length > 0})
      ON CONFLICT (tenant_id,workspace_key,unit_id) DO UPDATE SET
        deleted_at=EXCLUDED.deleted_at,deleted_by=EXCLUDED.deleted_by,purge_at=EXCLUDED.purge_at,
        operation_id=EXCLUDED.operation_id,heads_json=EXCLUDED.heads_json,lifecycle_changed=EXCLUDED.lifecycle_changed
        WHERE atomic_unit_trash.deleted_at IS NULL
      RETURNING unit_id`.execute(transaction)
    if (stored.rows.length !== 1) throw stale()
  }
  const exposure: 'hidden' | 'inactive' = input.action === 'forget' ? 'hidden' : 'inactive'
  const nextState = 'invalidated'
  // Retiring history is a deletion projection, never a new semantic claim that superseded is active.
  if (input.action !== 'retract' || heads.length) await appendUnitTransition(transaction, input, operationId, nextState)
  for (const head of heads) {
    await appendHeadTransition(
      transaction,
      input,
      operationId,
      head,
      exposure === 'hidden' ? 'invalidated' : 'inactive',
      exposure
    )
    const updated = await sql<{ readonly id: string }>`
      UPDATE public.atomic_unit_head SET current_unit_id = NULL, current_assessment_id = NULL,
        contradiction_group_id = NULL,
        exposure_state = ${exposure},
        head_version = head_version + 1,
        winning_operation_id = ${stableOperationId('atomic-unit-governed-head-transition-v1', {
          operationId,
          headKeyHash: head.head_key_hash,
        })}::uuid,
        updated_at = NOW()
      WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
        AND head_key_hash = decode(${head.head_key_hash}, 'hex')
        AND current_unit_id = ${input.targetId}::uuid AND head_version = ${head.head_version}
      RETURNING id
    `.execute(transaction)
    if (updated.rows.length !== 1) throw stale()
  }
  if (input.action === 'retract' || input.action === 'forget') {
    await settleContestedHeads(transaction, {tenantId: input.tenantId, unitId: input.targetId, operationId, actor: 'human_user', reasonCode: input.reasonCode})
  }
  const sourcesAfter = await readSourceFences(transaction, input)
  if (canonicalJson(sourcesAfter) !== canonicalJson(sourcesBefore)) throw stale()

  return {
    status: `unit_${input.action}`,
    staleReadsBlocked: true,
    details: {
      blockedHeadCount: heads.length,
      exposureState: exposure,
      nextState: input.action === 'retract' && !heads.length ? null : nextState,
      historicalLifecycleUnchanged: input.action === 'retract' && !heads.length,
      canonicalBusinessWritePerformed: false,
    },
  }
}

/** The candidate proves the outer transaction; the activation and unit share its savepoint. */
export async function hasFreshAgreementReplacement(
  transaction: TransactionDb,
  { tenantId, actorUserId, reasonMessageId }: Pick<AtomicUnitGovernedActionInput, 'tenantId' | 'actorUserId' | 'reasonMessageId'>,
  replacementId: string,
): Promise<boolean> {
  const evidence = await sql<{ verified: boolean }>`
    SELECT EXISTS (
      SELECT 1 ${readKnowledge('unit').from} replacement
      ${readKnowledge('operation').join} operation
        ON operation.tenant_id=replacement.tenant_id AND operation.workspace_key=replacement.workspace_key
        AND operation.unit_id=replacement.id AND operation.operation_id=replacement.creation_operation_id
      JOIN public.atomic_unit_candidate candidate
        ON candidate.tenant_id=operation.tenant_id AND candidate.workspace_key=operation.workspace_key
        AND candidate.id=operation.candidate_id AND candidate.created_at=operation.candidate_created_at
      ${readKnowledge('evidence').join} evidence
        ON evidence.tenant_id=replacement.tenant_id AND evidence.workspace_key=replacement.workspace_key
        AND evidence.unit_id=replacement.id AND evidence.evidence_role='independent_confirmation'
      JOIN public.object_ref confirmation
        ON confirmation.tenant_id=evidence.tenant_id AND confirmation.id=evidence.evidence_object_ref_id
      WHERE replacement.tenant_id=${tenantId}::uuid AND replacement.workspace_key=${WORKSPACE_KEY}::uuid
        AND replacement.id=${replacementId}::uuid
        AND operation.outcome='activated' AND replacement.xmin=operation.xmin
        AND candidate.intake_transaction_id=txid_current_if_assigned()
        AND candidate.sealed_at=transaction_timestamp()
        AND candidate.inherited_policy_json->>'producer_key'=${CHAT_MEMORY_AGREEMENT_PRODUCER}
        AND candidate.inherited_policy_json->>'source_actor_user_id'=${actorUserId}
        AND candidate.inherited_policy_json->>'confirmation_message_id'=${reasonMessageId}
        AND confirmation.object_type='chat_message' AND confirmation.object_id=${reasonMessageId}::uuid
    ) AS verified
  `.execute(transaction)
  return evidence.rows[0]?.verified === true
}

/**
 * Correct on `target_kind 'unit'`: the owner's correction applies immediately (it replaces the
 * statement, the history stays).
 *
 * This is the reconciler's `supersede` head decision (AtomicUnitReconciler.applyHeadDecision) and
 * the 0.9 replacement (scripts/atomic-units-replace-email-credential-reference.ts), driven by a user
 * instead of a producer: a NEW immutable unit carries the corrected statement, the prior unit moves
 * `active -> superseded` with `superseding_unit_id`, and every head the prior unit held moves onto
 * the replacement in one fenced compare-and-set. Nothing is rewritten or deleted; the prior unit,
 * its assessments and its transitions stay as history, and the wiki page renders the head's new
 * current unit on its next regeneration.
 *
 * Lineage: the derivation sources are copied, so the replacement stays under the same source
 * policy fences (deletion, no-AI-usage) and can itself be corrected, confirmed or withdrawn later.
 * Evidence rows are NOT copied -- the source span supports the old text, not the owner's
 * correction; the replacement's authority is the owner's explicit statement (`user_explicit`,
 * `user_confirmed`).
 */
async function correctUnitHeads(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string
): Promise<AtomicUnitGovernedSemanticResult> {
  if (input.targetKind !== 'unit' || !input.expectedPolicyRevision) {
    throw invalidTarget('Governed unit corrections require a unit and a policy revision.')
  }
  const correctionText = input.existingReplacementUnitId ? input.correctionText ?? '' : input.correctionText?.trim() ?? ''
  if (!correctionText.trim() || correctionText.length > 8192) {
    throw invalidTarget('Correction requires bounded replacement content.')
  }
  const replacementId = input.existingReplacementUnitId ?? stableOperationId('atomic-unit-governed-correction-unit-v1', operationId)
  let assessmentId = stableOperationId(
    'atomic-unit-governed-correction-assessment-v1',
    operationId
  )
  const existing = await readAppliedUnitAction(transaction, input, operationId)
  if (existing) {
    if (existing.next_state !== 'superseded') throw reconciliationRequired('correction_lifecycle')
    const replacementHeads = await readHeads(transaction, { ...input, targetId: replacementId })
    if (input.existingReplacementUnitId) assessmentId = (replacementHeads[0]?.current_assessment_id
      ?? (await readLatestAssessment(transaction, { ...input, targetId: replacementId })).id)
    return correctionAppliedResult(input.targetId, replacementId, assessmentId, null, true,
      replacementHeads.some(head => head.exposure_state === 'active') ? 'active' : 'inactive')
  }

  const targetUnit = await readUnit(transaction, input)
  const sourcesBefore = await readSourceFences(transaction, input)
  assertPolicyRevision(input, sourcesBefore)
  const chatNote = input.scope.labelKey === 'sara.chat_note' && targetUnit.label_key === 'sara.chat_note'
  const agreement = input.reasonMessageId !== undefined &&
    input.scope.labelKey === 'chat.confirmed_decision' && targetUnit.label_key === 'chat.confirmed_decision'
  const decision = input.decisionCorrection
  const factDecision = Boolean(decision && input.scope.labelKey === 'chat.source_fact' && targetUnit.label_key === 'chat.source_fact')
  if ((chatNote || agreement || factDecision) && sourcesBefore.some(source => source.deleted || source.no_ai_usage
    || source.source_version !== String(source.current_source_version)
    || source.source_hash !== source.current_source_hash.toLowerCase())) throw stale()
  if (decision) await assertDecisionSourcePolicy(transaction, input, sourcesBefore)
  const heads = await readHeads(transaction, input)
  assertHeadVersions(input, heads)
  const historical = heads.length === 0
  let historicalNote: Awaited<ReturnType<typeof readChatNoteHistoricalCorrectionState>> = null
  if (historical) {
    if (chatNote) {
      historicalNote = input.expectedRevision === null ? null
        : await readChatNoteHistoricalCorrectionState(transaction, input, input.expectedRevision)
      if (!historicalNote) throw stale()
    } else {
      if (input.scope.labelKey !== 'chat.source_fact' || targetUnit.label_key !== 'chat.source_fact' ||
        input.expectedRevision === null) throw stale()
      const lifecycle = await readLatestLifecycle(transaction, input)
      if (lifecycle.next_state !== 'inactive' || lifecycle.unit_sequence !== input.expectedRevision) throw stale()
    }
  } else if (input.expectedRevision !== null || heads.some((head) => head.exposure_state !== 'active')) {
    throw stale()
  }
  const priorAssessment = historical
    ? await readLatestAssessment(transaction, input)
    : await readAssessment(transaction, input, heads[0]!.current_assessment_id)
  // A withdrawn note's old unit stays headless. Only its server-verified empty saved
  // head slot may move directly to the NEW corrected note; never restore the old value.
  const replacementHeads = historicalNote?.replacementHeads ?? heads
  const replacementActive = replacementHeads.length > 0

  const store = new KyselyAtomicUnitPersistenceAdapter(
    transaction as unknown as ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0],
    { readSourcePolicy: async () => undefined, readOriginFence: async () => undefined }
  )
  const fingerprints = createAtomicUnitFingerprintRuntime(transaction).fingerprints
  const now = new Date()
  const actorType = input.agentOrigin ? 'agent_on_behalf_of_user' : 'human_user'
  let existingSources: Awaited<ReturnType<typeof readSourceFences>> | undefined
  if (input.existingReplacementUnitId && (agreement || factDecision)) {
    const replacementInput = { ...input, targetId: replacementId }
    const replacementUnit = await readUnit(transaction, replacementInput)
    const currentHeads = await readHeads(transaction, replacementInput)
    const sameLabelFact = factDecision && replacementUnit.label_key === 'chat.source_fact'
    if (historical || replacementUnit.subject_object_ref_id !== targetUnit.subject_object_ref_id ||
      replacementUnit.primary_scope_object_ref_id !== targetUnit.primary_scope_object_ref_id ||
      (!sameLabelFact && replacementUnit.label_key !== 'chat.confirmed_decision') || !currentHeads.length ||
      currentHeads.some(head => head.exposure_state !== 'active')) throw stale()
    const currentAssessment = await readAssessment(transaction, replacementInput, currentHeads[0]!.current_assessment_id)
    existingSources = await readSourceFences(transaction, replacementInput)
    if (existingSources.some(source => source.deleted || source.no_ai_usage ||
      source.source_version !== String(source.current_source_version) ||
      source.source_hash !== source.current_source_hash.toLowerCase())) throw stale()
    if (decision) await assertDecisionSourcePolicy(transaction, input, existingSources)
    const verified = sameLabelFact ? (await sql<{ verified: boolean }>`
      SELECT EXISTS (
        SELECT 1 ${readKnowledge('evidence').from} evidence
        JOIN public.object_ref original ON original.tenant_id=evidence.tenant_id AND original.id=evidence.evidence_object_ref_id
        WHERE evidence.tenant_id=${input.tenantId}::uuid AND evidence.workspace_key=${WORKSPACE_KEY}::uuid
          AND evidence.unit_id=${replacementId}::uuid AND original.object_type='chat_message'
          AND original.object_id=${input.reasonMessageId}::uuid
          AND original.source_version::text=evidence.source_version AND original.source_hash=encode(evidence.source_hash,'hex')
      ) AS verified
    `.execute(transaction)).rows[0]?.verified === true
      : await hasFreshAgreementReplacement(transaction, input, replacementId)
    if (!verified) throw stale()
    await store.transaction(async unitTransaction => {
      const prior = await unitTransaction.getUnit(input.targetId)
      const replacement = await unitTransaction.getUnit(replacementId)
      const priorQualifier = agreementQualifierSchema.safeParse(prior?.qualifiers)
      const newQualifier = agreementQualifierSchema.safeParse(replacement?.qualifiers)
      const priorValue = DecisionStructuredValueSchema.safeParse(prior?.value)
      const newValue = DecisionStructuredValueSchema.safeParse(replacement?.value)
      if (!prior || !replacement || prior.tenantId !== input.tenantId || replacement.tenantId !== input.tenantId) throw stale()
      if (agreement) {
        if (prior.unitType !== 'decision' || prior.labelSchemaVersion !== 2 || !priorQualifier.success || !priorValue.success ||
            priorQualifier.data.fields.confirmation === 'unconfirmed' ||
            !['user_confirmed', 'user_attributed'].includes(priorAssessment.resolved_authority_class ?? '') ||
            (decision && decision.previousQuotes.some(quote => !quote.trim() || !priorValue.data.fields.summary.includes(quote)))) throw stale()
      } else if (priorAssessment.resolved_authority_class !== 'user_explicit' || decision?.retained.length) throw stale()
      if (sameLabelFact) {
        const literal = StringValueSchema.safeParse(replacement.value)
        const source = SourceLiteralStructuredValueSchema.safeParse(replacement.value)
        if ((literal.data?.value ?? source.data?.fields.quote) !== correctionText || correctionText !== decision?.reasonQuote ||
            currentAssessment.resolved_authority_class !== 'user_explicit') throw stale()
      } else if (replacement.unitType !== 'decision' || replacement.labelSchemaVersion !== 2 ||
          !newQualifier.success || newQualifier.data.fields.confirmation === 'unconfirmed' || !newValue.success ||
          newValue.data.fields.summary !== correctionText || currentAssessment.resolved_authority_class !==
            (newQualifier.data.fields.confirmed_by_class === 'owner' ? 'user_confirmed' : 'user_attributed') ||
          ((decision || priorAssessment.resolved_authority_class === 'user_confirmed') &&
            currentAssessment.resolved_authority_class === 'user_attributed')) throw stale()
    })
    assessmentId = currentAssessment.id
  } else if (input.existingReplacementUnitId) {
    if (!chatNote || historical || !await isOwnedChatNoteRetraction(transaction, input) ||
      !await isOwnedChatNoteRetraction(transaction, { ...input, targetId: replacementId })) throw stale()
    const replacementInput = { ...input, targetId: replacementId }
    const replacementUnit = await readUnit(transaction, replacementInput)
    const currentHeads = await readHeads(transaction, replacementInput)
    if (replacementUnit.subject_object_ref_id !== targetUnit.subject_object_ref_id ||
      replacementUnit.primary_scope_object_ref_id !== targetUnit.primary_scope_object_ref_id ||
      replacementUnit.label_key !== 'sara.chat_note' || !currentHeads.length ||
      currentHeads.some(head => head.exposure_state !== 'active')) throw stale()
    const currentAssessment = await readAssessment(transaction, replacementInput, currentHeads[0]!.current_assessment_id)
    if (currentAssessment.resolved_authority_class !== 'model_inferred') throw stale()
    existingSources = await readSourceFences(transaction, replacementInput)
    if (existingSources.some(source => source.deleted || source.no_ai_usage ||
      source.source_version !== String(source.current_source_version) ||
      source.source_hash !== source.current_source_hash.toLowerCase())) throw stale()
    // Run/turn sources are the immutable original provenance, not a caller-supplied identity.
    const provenance = await transaction.selectFrom('object_ref').select(['id', 'object_type'])
      .where('tenant_id', '=', input.tenantId).where('id', 'in', [...sourcesBefore, ...existingSources].map(source => source.source_object_ref_id))
      .where('object_type', 'in', ['chat_run', 'chat_turn']).execute()
    if (!provenance.some(ref => ref.object_type === 'chat_run') || !provenance.some(ref => ref.object_type === 'chat_turn') ||
      provenance.some(ref => !existingSources!.some(source => source.source_object_ref_id === ref.id) ||
        !sourcesBefore.some(source => source.source_object_ref_id === ref.id))) throw stale()
    await store.transaction(async unitTransaction => {
      const replacement = await unitTransaction.getUnit(replacementId)
      if (!replacement || replacement.tenantId !== input.tenantId || replacement.originKind !== 'model' ||
        replacement.unitType !== 'observation' || replacement.labelSchemaVersion !== 1 ||
        replacement.value.type !== 'string' || replacement.value.value !== correctionText) throw stale()
    })
    assessmentId = currentAssessment.id
  } else {
  await store.transaction(async (unitTransaction) => {
    const prior = await unitTransaction.getUnit(input.targetId)
    if (!prior || prior.tenantId !== input.tenantId) throw notFound()
    if (prior.labelKey === 'chat.confirmed_decision' && agreementQualifierSchema.safeParse(prior.qualifiers).success) {
      throw invalidTarget('A confirmed agreement can only be corrected by a newly confirmed proposal.')
    }
    const agreementNote = chatNote && prior.originKind === 'deterministic' &&
      agreementQualifierSchema.safeParse(prior.qualifiers).data?.fields.confirmation === 'unconfirmed'
    if (chatNote && (prior.unitType !== 'observation' || prior.labelSchemaVersion !== 1 || (prior.originKind !== 'model' && !agreementNote)
      || prior.subject.objectType !== 'chat_thread' || prior.primaryScope.objectType !== 'chat_thread'
      || prior.subject.objectId !== prior.primaryScope.objectId || !StringValueSchema.safeParse(prior.value).success
      || priorAssessment.resolved_authority_class !== 'model_inferred')) {
      throw invalidTarget('A corrected session note must remain a same-thread SARA observation.')
    }
    const isUserPreference = prior.subject.objectType === 'user' &&
      USER_PREFERENCE_LABELS.has(prior.labelKey)
    const isSaraWorkingNote = prior.subject.objectType === 'tenant' &&
      prior.labelKey === ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL
    const preference = isUserPreference
      ? PreferenceStructuredValueSchema.safeParse(prior.value)
      : null
    const workingNote = isSaraWorkingNote
      ? SaraWorkingNoteStructuredValueSchema.safeParse(prior.value)
      : null
    const sourceLiteral = prior.labelKey === 'chat.source_fact' && prior.labelSchemaVersion < 3
      ? SourceLiteralStructuredValueSchema.safeParse(prior.value)
      : null
    if (prior.labelKey === 'chat.source_fact' && prior.labelSchemaVersion === 3 &&
      !StringValueSchema.safeParse(prior.value).success) {
      throw invalidTarget('This source fact does not satisfy its registered value contract.')
    }
    if (preference && !preference.success) {
      throw invalidTarget('This user preference does not satisfy its registered value contract.')
    }
    if (workingNote && !workingNote.success) {
      throw invalidTarget('This SARA working note does not satisfy its registered value contract.')
    }
    if (sourceLiteral && !sourceLiteral.success) {
      throw invalidTarget('This source fact does not satisfy its registered value contract.')
    }
    const correctedPreference = preference?.success
      ? PreferenceStructuredValueSchema.safeParse({
          ...preference.data,
          fields: { ...preference.data.fields, preference: correctionText },
        })
      : null
    if (correctedPreference && !correctedPreference.success) {
      throw invalidTarget('The corrected preference is outside its registered value contract.')
    }
    const correctedWorkingNote = workingNote?.success
      ? SaraWorkingNoteStructuredValueSchema.safeParse({
          ...workingNote.data,
          fields: { ...workingNote.data.fields, note: correctionText },
        })
      : null
    if (correctedWorkingNote && !correctedWorkingNote.success) {
      throw invalidTarget('The corrected working note is outside its registered value contract.')
    }
    const correctedStructured = correctedPreference?.success
      ? correctedPreference.data
      : correctedWorkingNote?.success
        ? correctedWorkingNote.data
        : sourceLiteral?.success
          ? { ...sourceLiteral.data, fields: { ...sourceLiteral.data.fields, quote: correctionText } }
          : null
    const value = correctedStructured ?? { type: 'string' as const, value: correctionText }
    const preserveValidTime = Boolean(correctedStructured) ||
      (prior.labelKey === 'chat.source_fact' && prior.labelSchemaVersion === 3)
    const subject = {
      tenant_id: input.tenantId,
      object_type: prior.subject.objectType,
      object_id: prior.subject.objectId,
    }
    const primary = scopeRefFor(input.tenantId, prior.primaryScope)
    const meaning = {
      subject,
      label: { key: prior.labelKey, version: prior.labelSchemaVersion },
      unit_type: prior.unitType,
      value,
      qualifiers: prior.qualifiers,
      ...(prior.assertionGroupId ? { assertion_group_id: prior.assertionGroupId } : {}),
      observed_at: now.toISOString(),
      ...((preserveValidTime && (prior.validFrom || prior.validUntil)) ? { valid_time: {
        ...(prior.validFrom ? { from: prior.validFrom.toISOString() } : {}),
        ...(prior.validUntil ? { until: prior.validUntil.toISOString() } : {}),
      } } : {}),
    } as unknown as AssertionMeaning
    const [semantic, canonical] = await Promise.all([
      fingerprints.semanticFingerprint({
        tenantId: input.tenantId,
        workspaceKey: WORKSPACE_KEY,
        primaryScope: primary,
        meaning,
      }),
      fingerprints.canonicalMeaningHash({
        tenantId: input.tenantId,
        workspaceKey: WORKSPACE_KEY,
        meaning,
        scopes: { primary, additional: [] },
      }),
    ])
    const inserted = await unitTransaction.insertUnit({
      ...prior,
      id: replacementId,
      valueType: correctedStructured ? 'structured' : 'string',
      value,
      valueObjectRef: undefined,
      conditionGroupId: undefined,
      semanticFingerprint: semantic.value,
      canonicalMeaningHash: canonical.value,
      fingerprintContractVersion: semantic.contractVersion,
      originKind: chatNote ? prior.originKind : 'user',
      originRef: chatNote ? prior.originRef : input.actorUserId,
      creationOperationId: stableOperationId(
        'atomic-unit-governed-correction-unit-operation-v1',
        operationId
      ),
      observedAt: now,
      validFrom: preserveValidTime ? prior.validFrom : undefined,
      validUntil: preserveValidTime ? prior.validUntil : undefined,
      createdAt: now,
    })
    if (inserted !== 'inserted') throw reconciliationRequired('correction_replacement_unit')
  })

  const copiedSources = await sql<{
    readonly address_hash: string
    readonly role: string
    readonly source_version: string
    readonly source_hash: string
  }>`
    INSERT INTO public.atomic_unit_derivation_source (
      id, tenant_id, workspace_key, unit_id, source_object_ref_id, source_version, source_hash,
      canonical_address_hash, consumption_role, observed_at, policy_snapshot_json, sensitivity,
      schema_version, origin_operation_id, created_at
    )
    SELECT gen_random_uuid(), tenant_id, workspace_key, ${replacementId}::uuid,
      source_object_ref_id, source_version, source_hash, canonical_address_hash,
      consumption_role, observed_at, policy_snapshot_json, sensitivity, schema_version,
      ${stableOperationId('atomic-unit-governed-correction-lineage-v1', operationId)}::uuid,
      GREATEST(NOW(), observed_at)
    ${readKnowledge('source').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid
    RETURNING encode(canonical_address_hash, 'hex') AS address_hash,
      consumption_role AS role, source_version, encode(source_hash, 'hex') AS source_hash
  `.execute(transaction)
  if (!copiedSources.rows.length) throw stale()
  const [sourceSetHash, evidenceSetHash] = await Promise.all([
    fingerprints.lineageAddressSetHash(
      input.tenantId,
      'derivation',
      copiedSources.rows.map((row) => ({
        addressHash: row.address_hash,
        role: row.role,
        sourceVersion: row.source_version,
        sourceHash: row.source_hash,
      }))
    ),
    fingerprints.lineageAddressSetHash(input.tenantId, 'evidence', []),
  ])

  await sql`
    INSERT INTO public.atomic_unit_assessment (
      id, tenant_id, workspace_key, unit_id, support_state, confirmation_state,
      resolved_authority_class, confidence_kind, limitations_json, source_set_hash,
      evidence_set_hash, authority_policy_version, label_policy_version,
      assessor_kind, assessor_version, assessment_operation_id
    ) VALUES (
      ${assessmentId}::uuid, ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid,
      ${replacementId}::uuid, 'supported', ${chatNote ? priorAssessment.confirmation_state ?? 'unreviewed' : 'user_confirmed'},
      ${chatNote ? 'model_inferred' : 'user_explicit'}, 'deterministic',
      ${JSON.stringify(chatNote ? priorAssessment.limitations_json ?? { items: [] } : { items: [OWNER_CORRECTION_LIMITATION] })}::jsonb,
      decode(${sourceSetHash.value}, 'hex'), decode(${evidenceSetHash.value}, 'hex'),
      ${priorAssessment.authority_policy_version}, ${priorAssessment.label_policy_version},
      'au7_governed_correction', '1',
      ${stableOperationId('atomic-unit-governed-correction-assessment-operation-v1', operationId)}::uuid
    )
  `.execute(transaction)

  // Replacement lifecycle starts like every unit: NULL -> inactive ('created').
  await sql`
    INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, transition_operation_id, effective_at
    ) VALUES (
      ${stableOperationId('atomic-unit-governed-correction-created-row-v1', operationId)}::uuid,
      ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${replacementId}::uuid, 1,
      NULL, 'inactive', 'created', ${input.reasonCode}, ${actorType},
      ${stableOperationId('atomic-unit-governed-correction-created-operation-v1', operationId)}::uuid,
      NOW()
    )
  `.execute(transaction)

  }

  const retainedUnitIds = decision?.retained.length
    ? await retainAgreementParts(transaction, input, operationId, decision.retained, decision.previousQuotes) : []

  // Prior unit: active -> superseded, linked to its replacement. Keeps the lifecycle operation id
  // `readAppliedUnitAction` uses, so an exact retry is recognized before anything is re-read.
  await sql`
    INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, superseding_unit_id,
      transition_operation_id, effective_at
    ) VALUES (
      ${stableOperationId('atomic-unit-governed-lifecycle-transition-v1', operationId)}::uuid,
      ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.targetId}::uuid,
      (SELECT COALESCE(MAX(unit_sequence), 0) + 1 ${readKnowledge('transition').from}
       WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
         AND unit_id = ${input.targetId}::uuid),
      ${historical ? 'inactive' : 'active'}, 'superseded', 'user_correct', ${input.reasonCode}, ${actorType},
      ${replacementId}::uuid,
      ${stableOperationId('atomic-unit-governed-lifecycle-operation-v1', operationId)}::uuid,
      NOW()
    )
  `.execute(transaction)

  // A newly materialized replacement takes the old heads. An already committed split part
  // retains its own head and only retires the original head projections.
  for (const [index, head] of replacementHeads.entries()) {
    const headOperationId = stableOperationId('atomic-unit-governed-head-transition-v1', {
      operationId,
      headKeyHash: head.head_key_hash,
    })
    if (input.existingReplacementUnitId) {
      // The committed part already has its own head. Retire only the old head projection,
      // keeping the superseded lifecycle/link and avoiding a second visible copy of the part.
      await appendHeadTransition(transaction, { ...input, action: 'retract' }, operationId, head, 'inactive', 'inactive')
      const retired = await sql<{ id: string }>`
        UPDATE public.atomic_unit_head SET current_unit_id=NULL, current_assessment_id=NULL,
          contradiction_group_id=NULL, exposure_state='inactive', head_version=head_version+1,
          winning_operation_id=${headOperationId}::uuid, updated_at=NOW()
        WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${WORKSPACE_KEY}::uuid
          AND head_key_hash=decode(${head.head_key_hash},'hex') AND current_unit_id=${input.targetId}::uuid
          AND exposure_state='active' AND head_version=${head.head_version}
        RETURNING id
      `.execute(transaction)
      if (retired.rows.length !== 1) throw stale()
      continue
    }
    await sql`
      INSERT INTO public.atomic_unit_transition (
        id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
        transition_type, reason_code, actor_type, affected_head_key, prior_head_unit_id,
        new_head_unit_id, prior_head_assessment_id, new_head_assessment_id,
        prior_head_exposure_state, new_head_exposure_state, expected_head_version,
        resulting_head_version, transition_operation_id, effective_at
      ) VALUES (
        ${stableOperationId('atomic-unit-governed-correction-head-row-v1', headOperationId)}::uuid,
        ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${replacementId}::uuid, ${index + 2},
        ${index === 0 ? 'inactive' : 'active'}, 'active',
        ${index === 0 ? 'user_correct' : 'head_reaffirmed'}, ${input.reasonCode}, ${actorType},
        decode(${head.head_key_hash}, 'hex'), ${historicalNote ? null : input.targetId}::uuid, ${replacementId}::uuid,
        ${historicalNote ? null : head.current_assessment_id}::uuid, ${assessmentId}::uuid,
        ${head.exposure_state}, 'active', ${head.head_version}, ${head.head_version + 1},
        ${headOperationId}::uuid, NOW()
      )
    `.execute(transaction)
    const updated = await sql<{ readonly id: string }>`
      UPDATE public.atomic_unit_head SET current_unit_id = ${replacementId}::uuid,
        current_assessment_id = ${assessmentId}::uuid, contradiction_group_id = NULL,
        exposure_state = 'active', head_version = head_version + 1,
        winning_operation_id = ${headOperationId}::uuid, updated_at = NOW()
      WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
        AND head_key_hash = decode(${head.head_key_hash}, 'hex')
        AND ${historicalNote ? sql`current_unit_id IS NULL AND current_assessment_id IS NULL AND exposure_state = 'inactive'`
          : sql`current_unit_id = ${input.targetId}::uuid AND exposure_state = 'active'`}
        AND head_version = ${head.head_version}
      RETURNING id
    `.execute(transaction)
    if (updated.rows.length !== 1) throw stale()
  }
  const sourcesAfter = await readSourceFences(transaction, input)
  if (canonicalJson(sourcesAfter) !== canonicalJson(sourcesBefore)) throw stale()
  if (existingSources && canonicalJson(await readSourceFences(transaction, { ...input, targetId: replacementId })) !== canonicalJson(existingSources)) throw stale()
  const applied = correctionAppliedResult(input.targetId, replacementId, assessmentId, replacementHeads.length, false,
    replacementActive ? 'active' : 'inactive')
  return retainedUnitIds.length ? { ...applied, details: { ...applied.details, retainedUnitIds } } : applied
}

async function assertDecisionSourcePolicy(
  transaction: TransactionDb, input: AtomicUnitGovernedActionInput,
  sources: Awaited<ReturnType<typeof readSourceFences>>,
) {
  const refs = await transaction.selectFrom('object_ref').select(['object_type', 'object_id', 'visibility_scope', 'privacy_flags'])
    .where('tenant_id', '=', input.tenantId).where('id', 'in', [...new Set(sources.map(source => source.source_object_ref_id))])
    .forShare().execute()
  if (refs.some(ref => ['restricted', 'audit_only'].includes(ref.visibility_scope) ||
      ['sensitive', 'restricted'].includes(String(ref.privacy_flags?.sensitivity)))) throw stale()
  const messageIds = refs.filter(ref => ref.object_type === 'chat_message').map(ref => ref.object_id)
  if (!messageIds.length) throw stale()
  const reason = await transaction.selectFrom('chat_messages').select('thread_id').where('id', '=', input.reasonMessageId!).executeTakeFirst()
  if (!reason) throw stale()
  const messages = await transaction.selectFrom('chat_messages').select('id').where('id', 'in', messageIds)
    .where('thread_id', '=', reason.thread_id).where('semantic_type', '=', 'plain')
    .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null)
    .where('ai_context_enabled', 'is not', false).where(chatSourceAdmissionSql('chat_messages.message_params'))
    .orderBy('id').forShare().execute()
  if (messages.length !== messageIds.length) throw stale()
}

/** Preserve covered portions with the original assertion time, authority and full provenance. */
export async function retainAgreementParts(transaction: TransactionDb,
  input: Pick<AtomicUnitGovernedActionInput, 'tenantId' | 'targetId' | 'reasonCode'>,
  operationId: string, parts: readonly string[], previousQuotes: readonly string[],
  review?: { original: string; sourceText?: string },
) {
  const adapter = new KyselyAtomicUnitPersistenceAdapter(transaction as never, {
    readSourcePolicy: async () => undefined, readOriginFence: async () => undefined,
  })
  const fingerprints = createAtomicUnitFingerprintRuntime(transaction).fingerprints
  const { chatAtomicUnitCardinalityKey } = await import('../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
  return adapter.transaction(async store => {
    const prior = await store.getUnit(input.targetId)
    const heads = await store.listHeadsForUnit(input.targetId)
    const assessment = await store.getLatestAssessment(input.targetId)
    const previousValue = DecisionStructuredValueSchema.safeParse(prior?.value)
    if (!prior || prior.tenantId !== input.tenantId || !assessment || !heads.length ||
        heads.some(head => head.currentAssessmentId !== assessment.id || head.exposureState !== 'active')) throw stale()
    const dev = prior.labelKey === 'dev.rule' ? DevStatementQualifierSetSchema.parse(prior.qualifiers).fields : undefined
    const text = StringValueSchema.safeParse(prior.value)
    const preference = PreferenceStructuredValueSchema.safeParse(prior.value)
    const literal = SourceLiteralStructuredValueSchema.safeParse(prior.value)
    const commitment = CommitmentStructuredValueSchema.safeParse(prior.value)
    if (dev && (!dev.rule_key || !text.success || !review?.sourceText?.startsWith(text.data.value))) throw stale()
    const original = dev ? review?.sourceText : previousValue.success ? previousValue.data.fields.summary : review &&
      (text.success ? text.data.value : preference.success ? preference.data.fields.preference :
        literal.success ? literal.data.fields.quote : commitment.success ? commitment.data.fields.action : undefined)
    if (!original || (review && (!original.includes(review.original) || !previousQuotes.length || !parts.length))) throw stale()
    const spans = [...previousQuotes, ...parts].map(quote => {
      const start = original.indexOf(quote)
      if (start < 0 || !quote.trim() || original.indexOf(quote, start + 1) !== -1) throw stale()
      return { start, end: start + quote.length }
    }).sort((a, b) => a.start - b.start)
    if (spans.some((span, i) => i > 0 && spans[i - 1]!.end > span.start)) throw stale()
    if (review) {
      // No unaccounted source wording can disappear when the mixed head closes.
      const covered = spans.map(span => original.slice(span.start, span.end)).join(' ')
      if (covered.replace(/\s+/gu, ' ') !== review.original.trim().replace(/\s+/gu, ' ')) throw stale()
    }
    const now = new Date()
    const subject = { tenant_id: input.tenantId, object_type: prior.subject.objectType, object_id: prior.subject.objectId }
    const primary = scopeRefFor(input.tenantId, prior.primaryScope)
    const preserved: string[] = []
    for (const part of parts) {
      const value = previousValue.success ? { ...previousValue.data, fields: { ...previousValue.data.fields, summary: part } }
        : preference.success ? { ...preference.data, fields: { ...preference.data.fields, preference: part } }
        : literal.success ? { ...literal.data, fields: { ...literal.data.fields, quote: part } }
        : commitment.success ? { ...commitment.data, fields: { ...commitment.data.fields, action: part } }
        : StringValueSchema.parse({ type: 'string', value: part })
      const ruleKey = dev && dev.rule_key?.split('/')[0] + '/retained-' +
        stableOperationId('knowledge-retained-rule-v1', { target: prior.id, part })
      const fields = dev && { ...dev, rule_key: ruleKey }
      if (fields) {
        delete fields.part_number
        delete fields.part_count
        delete fields.supersedes_unit_ids
        delete fields.supersede_reason
      }
      const qualifiers = fields ? DevStatementQualifierSetSchema.parse({
        schema_id: 'dev_statement.v1', schema_version: 1, fields,
      }) : prior.qualifiers
      const meaning = { subject, label: { key: prior.labelKey, version: prior.labelSchemaVersion },
        unit_type: prior.unitType, value, qualifiers, observed_at: prior.observedAt.toISOString(),
        ...((prior.validFrom || prior.validUntil) ? { valid_time: { from: prior.validFrom?.toISOString(), until: prior.validUntil?.toISOString() } } : {}),
      } as AssertionMeaning
      const cardinalityKey = ruleKey ?? chatAtomicUnitCardinalityKey({ ...prior, value })
      if (!cardinalityKey) throw stale()
      const [semantic, canonical, headHash] = await Promise.all([
        fingerprints.semanticFingerprint({ tenantId: input.tenantId, workspaceKey: WORKSPACE_KEY, primaryScope: primary, meaning }),
        fingerprints.canonicalMeaningHash({ tenantId: input.tenantId, workspaceKey: WORKSPACE_KEY, meaning,
          scopes: { primary, additional: [] } }),
        fingerprints.headKey({ tenantId: input.tenantId, workspaceKey: WORKSPACE_KEY, subject, primaryScope: primary,
          labelKey: prior.labelKey, labelSemanticMajorVersion: prior.labelSchemaVersion, cardinalityKey }),
      ])
      const key = { ...heads[0]!.key, cardinalityKey, headKeyHash: headHash.value }
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key.headKeyHash},0))`.execute(transaction)
      const existing = await store.getHead(key)
      if (existing?.currentUnitId) {
        const active = await store.getUnit(existing.currentUnitId)
        const currentAssessment = await store.getLatestAssessment(existing.currentUnitId)
        if (existing.exposureState !== 'active' || active?.canonicalMeaningHash !== canonical.value ||
            !currentAssessment || currentAssessment.evidenceSetHash !== assessment.evidenceSetHash ||
            currentAssessment.sourceSetHash !== assessment.sourceSetHash || currentAssessment.authorityClass !== assessment.authorityClass ||
            currentAssessment.id !== existing.currentAssessmentId) throw stale()
        preserved.push(existing.currentUnitId)
        continue
      }
      // Respect any prior withdrawal in this value slot.
      if (existing) throw stale()
      const operation = stableOperationId('chat-decision-retained-part-v1', { operationId, head: headHash.value })
      const unitId = stableOperationId('chat-decision-retained-unit-v1', operation)
      const assessmentId = stableOperationId('chat-decision-retained-assessment-v1', operation)
      if (await store.insertUnit({ ...prior, id: unitId, value, qualifiers,
        ...(dev ? { originKind: 'retained_rule', originRef: prior.id } : {}), semanticFingerprint: semantic.value,
        canonicalMeaningHash: canonical.value, creationOperationId: operation, createdAt: now }) !== 'inserted') throw stale()
      await copyAtomicUnitLineage(transaction, { tenantId: input.tenantId, priorUnitId: prior.id, nextUnitId: unitId,
        operationId: operation, createdAt: now })
      if (review) {
        const { AtomicUnitObjectLinkStore } = await import('../../services/atomic-units/AtomicUnitObjectLinkStore')
        const links = new AtomicUnitObjectLinkStore(transaction)
        const scope = { tenantId: input.tenantId, workspaceKey: WORKSPACE_KEY }
        const originalLinks = await links.objectsForUnits({ ...scope, unitIds: [prior.id] })
        await links.link(originalLinks.map(link => ({ ...scope, unitId, role: link.role,
          objectRefId: link.object_ref_id, participantEmailNorm: link.participant_email_norm })),
          { origin: 'materialization', operationId: operation })
      }
      const lineage = await store.listUnitLineage(unitId)
      const [sourceSet, evidenceSet] = await Promise.all([
        fingerprints.lineageAddressSetHash(input.tenantId, 'derivation', lineage.filter(source => source.kind === 'derivation')),
        fingerprints.lineageAddressSetHash(input.tenantId, 'evidence', lineage.filter(source => source.kind === 'evidence')),
      ])
      if (sourceSet.value !== assessment.sourceSetHash || evidenceSet.value !== assessment.evidenceSetHash) throw stale()
      await store.appendAssessment({ ...assessment, id: assessmentId, unitId, operationId: operation, createdAt: now })
      const origin = await readKnowledge('transition').select(transaction).select(['origin_turn_id', 'origin_run_id'])
        .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', WORKSPACE_KEY)
        .where('unit_id', '=', prior.id).where('transition_type', '=', 'created').executeTakeFirst()
      const transition = { tenantId: input.tenantId, workspaceKey: WORKSPACE_KEY, unitId, reasonCode: input.reasonCode,
        actorType: review ? 'deterministic_runtime' as const : 'human_user' as const, createdAt: now,
        originTurnId: origin?.origin_turn_id ?? undefined, originRunId: origin?.origin_run_id ?? undefined }
      await store.appendTransition({ ...transition, id: stableOperationId('chat-decision-retained-created-row-v1', operation),
        operationId: stableOperationId('chat-decision-retained-created-v1', operation), sequence: 1,
        transitionType: 'created', nextState: 'inactive' })
      await store.appendTransition({ ...transition, id: stableOperationId('chat-decision-retained-active-row-v1', operation),
        operationId: operation, sequence: 2, previousState: 'inactive', nextState: 'active', transitionType: 'activated',
        headKey: key, nextHeadUnitId: unitId, nextAssessmentId: assessmentId, nextHeadExposureState: 'active',
        expectedHeadVersion: 0, resultingHeadVersion: 1 })
      if (!await store.compareAndSetHead({ key, expectedVersion: 0, next: { currentUnitId: unitId,
        currentAssessmentId: assessmentId, exposureState: 'active', winningOperationId: operation, updatedAt: now } })) throw stale()
      preserved.push(unitId)
    }
    return preserved
  })
}

function correctionAppliedResult(
  priorUnitId: string,
  replacementUnitId: string,
  assessmentId: string,
  replacedHeadCount: number | null,
  exactRetry: boolean,
  exposureState: 'active' | 'inactive' = 'active'
): AtomicUnitGovernedSemanticResult {
  return {
    status: 'unit_correct',
    staleReadsBlocked: false,
    details: {
      priorUnitId,
      supersedingUnitId: replacementUnitId,
      replacementUnitId,
      assessmentId,
      replacedHeadCount,
      exposureState,
      nextState: 'superseded',
      replacementMaterialized: true,
      lifecyclePending: false,
      canonicalBusinessWritePerformed: false,
      exactRetry,
    },
  }
}

/** The fingerprint contract scopes a unit by class; atomic_unit stores only the object reference. */
function scopeRefFor(tenantId: string, scope: AtomicObjectRef): ScopeRef {
  const ref = { tenant_id: tenantId, object_type: scope.objectType, object_id: scope.objectId }
  for (const scopeClass of ScopeClassSchema.options) {
    const parsed = ScopeRefSchema.safeParse({ class: scopeClass, ref })
    if (parsed.success) return parsed.data
  }
  throw invalidTarget('The unit scope has no fingerprint scope class.')
}

/**
 * Confirm on `target_kind 'unit'` (design section E).
 *
 * A user confirmation is not a lifecycle change: the unit stays active and keeps its meaning. What
 * changes is its assessment -- a new row with `confirmation_state 'user_confirmed'` and authority
 * class `user_confirmed`, carrying the current assessment's support state, lineage hashes and
 * policy versions forward unchanged, because a confirmation is evidence about review, not about
 * support. Each active head then points at the new assessment one version higher, which is what
 * makes the wiki page's fingerprint move and the next read regenerate.
 *
 * The transition is typed `head_reaffirmed`: `atomic_unit_transition_legal_state_check` admits an
 * active-to-active transition only under that vocabulary, and the head trigger requires a matching
 * transition row to exist before the UPDATE. The user's own gesture stays visible in `reason_code`
 * (`USER_CONFIRM`) and `actor_type 'human_user'`.
 */
async function confirmUnitHeads(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string
): Promise<AtomicUnitGovernedSemanticResult> {
  if (input.targetKind !== 'unit' || !input.expectedPolicyRevision) {
    throw invalidTarget('Governed unit confirmation requires a unit and a policy revision.')
  }
  const assessmentId = stableOperationId(
    'atomic-unit-governed-confirmation-assessment-v1',
    operationId
  )
  if (await confirmationAssessmentExists(transaction, input, assessmentId)) {
    return confirmationResult(assessmentId, null, true)
  }

  await readUnit(transaction, input)
  const sourcesBefore = await readSourceFences(transaction, input)
  assertPolicyRevision(input, sourcesBefore)
  const heads = await readHeads(transaction, input)
  assertHeadVersions(input, heads)
  if (!heads.length || heads.some((head) => head.exposure_state !== 'active')) throw stale()

  const current = await readAssessment(transaction, input, heads[0].current_assessment_id)
  await insertConfirmationAssessment(transaction, input, assessmentId, operationId, current)
  for (const head of heads) {
    const headOperationId = stableOperationId('atomic-unit-governed-head-transition-v1', {
      operationId,
      headKeyHash: head.head_key_hash,
    })
    await insertConfirmationTransition(transaction, input, headOperationId, head, assessmentId)
    const updated = await sql<{ readonly id: string }>`
      UPDATE public.atomic_unit_head SET current_assessment_id = ${assessmentId}::uuid,
        head_version = head_version + 1,
        winning_operation_id = ${headOperationId}::uuid,
        updated_at = NOW()
      WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
        AND head_key_hash = decode(${head.head_key_hash}, 'hex')
        AND current_unit_id = ${input.targetId}::uuid AND head_version = ${head.head_version}
        AND exposure_state = 'active'
      RETURNING id
    `.execute(transaction)
    if (updated.rows.length !== 1) throw stale()
  }
  const sourcesAfter = await readSourceFences(transaction, input)
  if (canonicalJson(sourcesAfter) !== canonicalJson(sourcesBefore)) throw stale()
  return confirmationResult(assessmentId, heads.length, false)
}

function confirmationResult(
  assessmentId: string,
  confirmedHeadCount: number | null,
  exactRetry: boolean
): AtomicUnitGovernedSemanticResult {
  return {
    status: 'unit_confirm',
    staleReadsBlocked: false,
    details: {
      assessmentId,
      confirmationState: 'user_confirmed',
      exposureState: 'active',
      confirmedHeadCount,
      blockedHeadCount: null,
      canonicalBusinessWritePerformed: false,
      exactRetry,
    },
  }
}

async function confirmationAssessmentExists(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  assessmentId: string
): Promise<boolean> {
  const result = await sql<{ readonly id: string }>`
    SELECT id::text AS id ${readKnowledge('assessment').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid AND id = ${assessmentId}::uuid
  `.execute(transaction)
  return result.rows.length === 1
}

async function readAssessment(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  assessmentId: string
): Promise<z.infer<typeof assessmentSchema>> {
  const result = await sql<unknown>`
    SELECT id::text, support_state, resolved_authority_class, confirmation_state, limitations_json, encode(source_set_hash, 'hex') AS source_set_hash,
      encode(evidence_set_hash, 'hex') AS evidence_set_hash,
      authority_policy_version, label_policy_version
    ${readKnowledge('assessment').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid AND id = ${assessmentId}::uuid
  `.execute(transaction)
  const parsed = assessmentSchema.safeParse(result.rows[0])
  if (!parsed.success) throw stale()
  return parsed.data
}

async function readLatestAssessment(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput
): Promise<z.infer<typeof assessmentSchema>> {
  const result = await sql<unknown>`
    SELECT id::text, support_state, resolved_authority_class, confirmation_state, limitations_json, encode(source_set_hash, 'hex') AS source_set_hash,
      encode(evidence_set_hash, 'hex') AS evidence_set_hash,
      authority_policy_version, label_policy_version
    ${readKnowledge('assessment').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid
    ORDER BY created_at DESC, id DESC LIMIT 1
  `.execute(transaction)
  const parsed = assessmentSchema.safeParse(result.rows[0])
  if (!parsed.success) throw stale()
  return parsed.data
}

async function insertConfirmationAssessment(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  assessmentId: string,
  operationId: string,
  current: z.infer<typeof assessmentSchema>
): Promise<void> {
  await sql`
    INSERT INTO public.atomic_unit_assessment (
      id, tenant_id, workspace_key, unit_id, support_state, confirmation_state,
      resolved_authority_class, confidence_kind, limitations_json, source_set_hash,
      evidence_set_hash, authority_policy_version, label_policy_version,
      assessor_kind, assessor_version, assessment_operation_id
    ) VALUES (
      ${assessmentId}::uuid, ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid,
      ${input.targetId}::uuid, ${current.support_state}, 'user_confirmed',
      'user_confirmed', 'deterministic', '{}'::jsonb,
      decode(${current.source_set_hash}, 'hex'), decode(${current.evidence_set_hash}, 'hex'),
      ${current.authority_policy_version}, ${current.label_policy_version},
      'au7_governed_confirmation', '1',
      ${stableOperationId('atomic-unit-governed-confirmation-operation-v1', operationId)}::uuid
    )
  `.execute(transaction)
}

async function insertConfirmationTransition(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  headOperationId: string,
  head: z.infer<typeof headSchema>,
  assessmentId: string
): Promise<void> {
  await sql`
    INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, affected_head_key, prior_head_unit_id,
      new_head_unit_id, prior_head_assessment_id, new_head_assessment_id,
      prior_head_exposure_state, new_head_exposure_state, expected_head_version,
      resulting_head_version, transition_operation_id, effective_at
    ) VALUES (
      ${stableOperationId('atomic-unit-governed-confirmation-transition-row-v1', headOperationId)}::uuid,
      ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.targetId}::uuid,
      (SELECT COALESCE(MAX(unit_sequence), 0) + 1 ${readKnowledge('transition').from}
       WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
         AND unit_id = ${input.targetId}::uuid),
      'active', 'active', 'head_reaffirmed', ${input.reasonCode}, 'human_user',
      decode(${head.head_key_hash}, 'hex'), ${input.targetId}::uuid, ${input.targetId}::uuid,
      ${head.current_assessment_id}::uuid, ${assessmentId}::uuid,
      ${head.exposure_state}, 'active', ${head.head_version}, ${head.head_version + 1},
      ${headOperationId}::uuid, NOW()
    )
  `.execute(transaction)
}

function assertReviewEvidence(
  reviewed: {
    readonly candidate: {
      readonly id: string
      readonly candidate_status: Database['prepared_memory_candidate']['candidate_status']
    }
    readonly job: Database['memory_firewall_job'] | null | undefined
    readonly reviewEvent: Database['prepared_candidate_review_event']
    readonly candidateRevision: number
    readonly exactRetry: boolean
  },
  kind: CanonicalCandidate['kind'],
  input: AtomicUnitGovernedActionInput,
  operationId: string
): void {
  const expectedAction = input.action === 'confirm' ? 'accepted' : 'rejected'
  const accepted = input.action === 'confirm'
  if (
    reviewed.candidate.id !== input.targetId ||
    reviewed.reviewEvent.tenant_id !== input.tenantId ||
    reviewed.reviewEvent.candidate_kind !== kind ||
    reviewed.reviewEvent.candidate_id !== input.targetId ||
    reviewed.reviewEvent.action !== expectedAction ||
    reviewed.reviewEvent.actor_user_id !== input.actorUserId ||
    reviewed.reviewEvent.decision_json?.governed_operation_id !== operationId ||
    reviewed.candidateRevision !== input.expectedRevision! + 1 ||
    (accepted && !['accepted', 'promoted'].includes(reviewed.candidate.candidate_status)) ||
    (!accepted && reviewed.candidate.candidate_status !== 'rejected') ||
    (accepted && !reviewed.job) ||
    (!accepted && reviewed.job)
  ) {
    throw reconciliationRequired('canonical_candidate_review_evidence')
  }
}

function assertPendingProposal(input: {
  readonly candidate: Database['prepared_memory_candidate']
  readonly decision: { readonly disposition: string }
}): void {
  if (
    input.decision.disposition !== 'review' ||
    input.candidate.candidate_status !== 'pending' ||
    input.candidate.policy_state !== 'review_required' ||
    !input.candidate.review_required
  ) {
    throw new AtomicUnitGovernedActionError(
      'AU7_POLICY_REJECTED',
      'The canonical policy did not create a reviewable proposal.',
      409
    )
  }
}

async function pendingProposalResult(
  db: QueryDb,
  candidate: Database['prepared_memory_candidate'],
  intent: 'correction' | 'scope_promotion',
  exactRetry: boolean
): Promise<AtomicUnitGovernedSemanticResult> {
  const evidence = await readProposedReviewEvidence(db, candidate)
  return {
    status:
      intent === 'correction'
        ? 'correction_candidate_pending_review'
        : 'scope_promotion_candidate_pending_review',
    staleReadsBlocked: intent === 'correction',
    details: {
      canonicalCandidateId: candidate.id,
      canonicalCandidateKind: 'memory',
      canonicalCandidateStatus: candidate.candidate_status,
      candidateRevision: 0,
      proposalReviewEventId: evidence.id,
      reviewRequired: true,
      lifecyclePending: true,
      scopePromotionCompleted: false,
      canonicalBusinessWritePerformed: false,
      exactRetry,
    },
  }
}

async function readProposedReviewEvidence(
  db: QueryDb,
  candidate: Database['prepared_memory_candidate']
): Promise<Database['prepared_candidate_review_event']> {
  const result = await sql<Database['prepared_candidate_review_event']>`
    SELECT ${sql.join(GOVERNANCE_PREPARED_CANDIDATE_REVIEW_EVENT_COLUMNS.map(column => sql.ref(column)))} FROM public.prepared_candidate_review_event
    WHERE tenant_id = ${candidate.tenant_id}::uuid AND candidate_kind = 'memory'
      AND candidate_id = ${candidate.id}::uuid AND action = 'proposed'
    ORDER BY created_at ASC, id ASC
    LIMIT 2
  `.execute(db)
  if (result.rows.length !== 1) {
    throw reconciliationRequired('canonical_candidate_proposal_evidence')
  }
  return result.rows[0]!
}

async function readGovernedMemoryCandidate(
  db: QueryDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string,
  action: 'correct' | 'promote_scope'
): Promise<Database['prepared_memory_candidate'] | null> {
  const result = await sql<{ id: string }>`
    SELECT id FROM public.prepared_memory_candidate
    WHERE tenant_id = ${input.tenantId}::uuid
      AND evidence ->> 'governed_operation_id' = ${operationId}
      AND evidence ->> 'governed_action' = ${action}
    ORDER BY created_at ASC, id ASC
    LIMIT 2
  `.execute(db)
  if (result.rows.length > 1) {
    throw reconciliationRequired('duplicate_governed_canonical_candidate')
  }
  if (!result.rows[0]) return null
  const retained = await resolveCanonicalCandidate(db, { ...input, targetKind: 'candidate', targetId: result.rows[0].id }, true)
  if (retained?.kind !== 'memory') throw notFound()
  return retained.candidate
}

async function resolveCanonicalCandidate(
  db: QueryDb,
  input: AtomicUnitGovernedActionInput,
  retainedProposal = false
): Promise<CanonicalCandidate | null> {
  const { tenantId, targetId: candidateId, actorUserId: userId } = input
  const access = await resolvePreparedObjectMailboxAccess(db, { tenantId, userId, use: 'reading' })
  const relation = await db
    .selectFrom('prepared_object_relation_candidate')
    .select(GOVERNANCE_PREPARED_OBJECT_RELATION_CANDIDATE_COLUMNS)
    .where('tenant_id', '=', tenantId)
    .where('id', '=', candidateId)
    .where(candidateSourcesReadable('relation', access))
    .forUpdate()
    .executeTakeFirst()
  const memory = await db
    .selectFrom('prepared_memory_candidate')
    .select(GOVERNANCE_PREPARED_MEMORY_CANDIDATE_COLUMNS)
    .where('tenant_id', '=', tenantId)
    .where('id', '=', candidateId)
    .where(candidateSourcesReadable('memory', access))
    .forUpdate()
    .executeTakeFirst()
  if (relation && memory) throw reconciliationRequired('ambiguous_canonical_candidate_identity')
  if (relation) {
    const refs = unique([relation.source_object_ref_id, ...(relation.target_object_ref_id ? [relation.target_object_ref_id] : []),
      ...objectRefIds(relation.evidence)])
    const subjects = await assertReadableRefs(db, { tenantId, userId }, refs.map(ref_id => ({ ref_id, policy: {} })))
    const issued = relation.evidence?.au7_rollout_scope
    const target = relation.target_object_ref_id ? subjects.get(relation.target_object_ref_id)?.ref.objectType : null
    if ((issued && canonicalJson(issued) !== canonicalJson(input.scope)) ||
        (target && target !== input.scope.objectFamily) ||
        (relation.target_object_type && relation.target_object_type !== input.scope.objectFamily)) throw stale()
    return { kind: 'relation', candidate: relation }
  }
  if (memory) {
    const refs = unique([memory.object_ref_id, ...objectRefIds(memory.evidence),
      ...objectRefIds({ evidence_refs: memory.source_refs }), ...objectRefIds({ evidence_refs: memory.contradiction_refs })])
    const subjects = await assertReadableRefs(db, { tenantId, userId }, refs.map(ref_id => ({ ref_id, policy: {} })))
    // A prior promotion proposal lives on the primary scope of the original target.
    // Its governing family belongs to that original target, checked above.
    if (!retainedProposal) {
      const label = memory.evidence?.atomic_unit_semantic_proposal?.meaning?.label?.key ?? memory.evidence?.source_label_key
      if ((label && label !== input.scope.labelKey) ||
          subjects.get(memory.object_ref_id)?.ref.objectType !== input.scope.objectFamily) throw stale()
    }
    return { kind: 'memory', candidate: memory }
  }
  return null
}

async function readCanonicalCandidateRevision(
  db: QueryDb,
  tenantId: string,
  kind: CanonicalCandidate['kind'],
  candidateId: string
): Promise<number> {
  const result = await sql<{ readonly revision: string }>`
    SELECT count(*)::text AS revision
    FROM public.prepared_candidate_review_event
    WHERE tenant_id = ${tenantId}::uuid AND candidate_kind = ${kind}
      AND candidate_id = ${candidateId}::uuid AND action IN ('accepted', 'rejected')
  `.execute(db)
  const revision = Number(result.rows[0]?.revision ?? -1)
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > 1) {
    throw reconciliationRequired('canonical_candidate_revision')
  }
  return revision
}

function candidateCanProposePromotion(candidate: CanonicalCandidate): boolean {
  return (
    !candidate.candidate.invalidated_at &&
    !['rejected', 'stale', 'superseded'].includes(candidate.candidate.candidate_status)
  )
}

function objectRefIds(evidence: Record<string, unknown> | null | undefined): string[] {
  const refs = evidence?.['evidence_refs']
  if (!Array.isArray(refs)) return []
  return unique(
    refs.map((ref) =>
      typeof ref === 'string' && ref.startsWith('object_ref:') ? ref.slice(11) : ''
    )
  ).filter((id) => z.string().uuid().safeParse(id).success)
}

async function readUnit(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput
): Promise<z.infer<typeof unitSchema>> {
  const result = await sql<unknown>`
    SELECT id, subject_object_ref_id, primary_scope_object_ref_id, label_key,
      label_schema_version, encode(semantic_fingerprint, 'hex') AS semantic_fingerprint
    ${readKnowledge('unit').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND id = ${input.targetId}::uuid
  `.execute(transaction)
  if (!result.rows[0]) throw notFound()
  return unitSchema.parse(result.rows[0])
}

async function readAppliedUnitAction(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string
): Promise<z.infer<typeof appliedTransitionSchema> | null> {
  const transitionOperationId = stableOperationId(
    'atomic-unit-governed-lifecycle-operation-v1',
    operationId
  )
  const result = await sql<unknown>`
    SELECT transition_type, next_state
    ${readKnowledge('transition').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid
      AND transition_operation_id = ${transitionOperationId}::uuid
    LIMIT 1
  `.execute(transaction)
  if (!result.rows[0]) return null
  const parsed = appliedTransitionSchema.parse(result.rows[0])
  if (parsed.transition_type !== `user_${input.action}`) {
    throw new AtomicUnitGovernedActionError(
      'AU7_IDEMPOTENCY_CONFLICT',
      'The semantic operation identity belongs to a different action.',
      409
    )
  }
  return parsed
}

async function readLatestLifecycle(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput
): Promise<z.infer<typeof lifecycleFenceSchema>> {
  const result = await sql<unknown>`
    SELECT unit_sequence, next_state ${readKnowledge('transition').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND unit_id = ${input.targetId}::uuid AND affected_head_key IS NULL
    ORDER BY unit_sequence DESC LIMIT 1
  `.execute(transaction)
  const parsed = lifecycleFenceSchema.safeParse(result.rows[0])
  if (!parsed.success) throw stale()
  return parsed.data
}

async function readHeads(transaction: TransactionDb, input: Pick<AtomicUnitGovernedActionInput,'tenantId'|'targetId'>) {
  const query = transaction.selectFrom(sql<z.infer<typeof headSchema>>`(
    SELECT encode(head_key_hash, 'hex') AS head_key_hash, head_version,
      current_assessment_id, exposure_state, contradiction_group_id
    ${readKnowledge('head').from} WHERE tenant_id = ${input.tenantId}::uuid
      AND workspace_key = ${WORKSPACE_KEY}::uuid AND current_unit_id = ${input.targetId}::uuid
    ORDER BY head_key_hash FOR UPDATE
  
)`.as('matched')).select(['head_key_hash', 'head_version', 'current_assessment_id', 'exposure_state', 'contradiction_group_id'])
  const rows: z.infer<typeof headSchema>[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: 'head_key_hash', after })
    rows.push(...z.array(headSchema).parse(page.rows))
    after = page.next
  } while (after !== null)
  return rows
}

async function readSourceFences(transaction: TransactionDb, input: AtomicUnitGovernedActionInput) {
  const parsed = await readSourceFenceRows(transaction, input.tenantId, input.targetId)
  if (!parsed.length) throw stale()
  return parsed
}

/**
 * The exact rows `assertPolicyRevision` hashes. Shared verbatim with the pre-flight fence read
 * below so a caller can compute the same `expectedPolicyRevision` the transaction will re-derive:
 * one narrow page traversal, bounded detail hydration, one parse/hash contract, and no second definition.
 */
async function readSourceFenceRows(db: QueryDb, tenantId: string, unitId: string) {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const query = readKnowledge('source').select(db)
    .where('tenant_id', '=', tenantId).where('workspace_key', '=', WORKSPACE_KEY).where('unit_id', '=', unitId)
    .select(['id', 'source_object_ref_id', 'source_version'])
  const rows: z.infer<typeof sourceFenceSchema>[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: ['source_object_ref_id', 'source_version', 'id'], after })
    if (page.rows.length) {
      // Snapshot JSON is loaded only for the exact IDs of this narrow page.
      // Keep the original object-ref locks and hash field/order contract.
      const detail = await sql<z.infer<typeof sourceFenceSchema>>`
    SELECT source.source_object_ref_id, source.source_version,
      encode(source.source_hash, 'hex') AS source_hash,
      object_ref.source_version AS current_source_version,
      object_ref.source_hash AS current_source_hash,
      (object_ref.deleted_at IS NOT NULL) AS deleted, object_ref.no_ai_usage,
      source.policy_snapshot_json
    ${readKnowledge('source').from} AS source
    JOIN public.object_ref AS object_ref ON object_ref.tenant_id = source.tenant_id
      AND object_ref.id = source.source_object_ref_id
    WHERE source.tenant_id = ${tenantId}::uuid
      AND source.workspace_key = ${WORKSPACE_KEY}::uuid AND source.unit_id = ${unitId}::uuid
      AND source.id = ANY(${page.rows.map(row => row.id)}::uuid[])
    ORDER BY source.source_object_ref_id, source.source_version, source.id FOR SHARE OF object_ref
  `.execute(db)
      rows.push(...z.array(sourceFenceSchema).parse(detail.rows))
    }
    after = page.next
  } while (after !== null)
  return rows
}

/**
 * The AU7 preconditions a caller cannot compute for itself: the unit's registry label (one AU7
 * scope dimension) and the policy-fence revision over its derivation sources. Read-only and
 * outside the governed transaction on purpose -- the transaction re-reads both under row locks and
 * fails closed if anything moved in between, so this narrows a race rather than replacing a fence.
 */
export async function readAtomicUnitGovernedFence(
  db: Kysely<Database>,
  tenantId: string,
  unitId: string
): Promise<{ readonly labelKey: string; readonly policyRevision: string } | null> {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const unit = await sql<{ label_key: string }>`
    SELECT label_key ${readKnowledge('unit').from}
    WHERE tenant_id = ${tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND id = ${unitId}::uuid
  `.execute(db)
  const labelKey = unit.rows[0]?.label_key
  if (!labelKey) return null
  const sources = await readSourceFenceRows(db, tenantId, unitId)
  if (!sources.length) return null
  return {
    labelKey,
    policyRevision: stableHash('atomic-unit-governed-policy-fence-v1', sources),
  }
}

function assertPolicyRevision(
  input: AtomicUnitGovernedActionInput,
  sources: readonly z.infer<typeof sourceFenceSchema>[]
): void {
  if (
    stableHash('atomic-unit-governed-policy-fence-v1', sources) !== input.expectedPolicyRevision
  ) {
    throw stale()
  }
}

function assertHeadVersions(
  input: AtomicUnitGovernedActionInput,
  heads: readonly z.infer<typeof headSchema>[]
): void {
  const actualVersions = Object.fromEntries(
    heads.map((head) => [head.head_key_hash, head.head_version])
  )
  if (
    heads.length > 32 ||
    canonicalJson(actualVersions) !== canonicalJson(input.expectedHeadVersions)
  ) {
    throw stale()
  }
}

async function appendUnitTransition(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string,
  nextState: 'superseded' | 'invalidated'
): Promise<void> {
  await insertTransition(transaction, input, {
    id: stableOperationId('atomic-unit-governed-lifecycle-transition-v1', operationId),
    operationId: stableOperationId('atomic-unit-governed-lifecycle-operation-v1', operationId),
    nextState,
    head: null,
    exposure: null,
    contradictionGroupId: null,
  })
}

async function appendHeadTransition(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  operationId: string,
  head: z.infer<typeof headSchema>,
  nextState: 'inactive' | 'contradicted' | 'invalidated',
  exposure: 'inactive' | 'contested' | 'hidden'
): Promise<void> {
  const headOperationId = stableOperationId('atomic-unit-governed-head-transition-v1', {
    operationId,
    headKeyHash: head.head_key_hash,
  })
  await insertTransition(transaction, input, {
    id: stableOperationId('atomic-unit-governed-head-transition-row-v1', headOperationId),
    operationId: headOperationId,
    nextState,
    head,
    exposure,
    contradictionGroupId:
      exposure === 'contested'
        ? stableOperationId('atomic-unit-governed-contradiction-group-v1', operationId)
        : null,
  })
}

async function insertTransition(
  transaction: TransactionDb,
  input: AtomicUnitGovernedActionInput,
  transition: {
    readonly id: string
    readonly operationId: string
    readonly nextState: 'inactive' | 'contradicted' | 'superseded' | 'invalidated'
    readonly head: z.infer<typeof headSchema> | null
    readonly exposure: 'inactive' | 'contested' | 'hidden' | null
    readonly contradictionGroupId: string | null
  }
): Promise<void> {
  await sql`
    INSERT INTO public.atomic_unit_transition (
      id, tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
      transition_type, reason_code, actor_type, affected_head_key, prior_head_unit_id,
      prior_head_assessment_id, prior_head_exposure_state, new_head_exposure_state,
      new_head_contradiction_group_id, expected_head_version, resulting_head_version,
      transition_operation_id, effective_at
    ) VALUES (
      ${transition.id}::uuid, ${input.tenantId}::uuid, ${WORKSPACE_KEY}::uuid,
      ${input.targetId}::uuid,
      (SELECT COALESCE(MAX(unit_sequence), 0) + 1 ${readKnowledge('transition').from}
       WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
         AND unit_id = ${input.targetId}::uuid),
      'active', ${transition.nextState}, ${`user_${input.action}`}, ${input.reasonCode},
      'human_user', ${transition.head ? sql`decode(${transition.head.head_key_hash}, 'hex')` : null},
      ${transition.head ? input.targetId : null}::uuid,
      ${transition.head?.current_assessment_id ?? null}::uuid,
      ${transition.head?.exposure_state ?? null}, ${transition.exposure},
      ${transition.contradictionGroupId}::uuid,
      ${transition.head?.head_version ?? null},
      ${transition.head ? transition.head.head_version + 1 : null},
      ${transition.operationId}::uuid, NOW()
    )
  `.execute(transaction)
}

function boundedFirewallError(error: unknown): Error {
  if (error instanceof AtomicUnitGovernedActionError) return error
  const message = error instanceof Error ? error.message : ''
  if (
    message.startsWith('STALE_REVISION:') ||
    message.startsWith('STALE_SOURCE:') ||
    message.startsWith('CONFLICT:') ||
    message.startsWith('POLICY_BLOCKED:')
  ) {
    return stale()
  }
  if (message.startsWith('CONFIRMATION_REQUIRED:')) {
    return invalidTarget('The canonical candidate needs additional review input.')
  }
  return new AtomicUnitGovernedActionError(
    'AU7_CANONICAL_REVIEW_FAILED',
    'The canonical candidate review did not produce durable evidence.',
    500
  )
}

function stale(): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError(
    'AU7_STALE_PRECONDITION',
    'The governed action used a stale or incomplete precondition.',
    409
  )
}

function notFound(): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError(
    'AU7_TARGET_NOT_FOUND',
    'The canonical target was not found.',
    404
  )
}

function invalidTarget(message: string): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError('AU7_INVALID_TARGET', message, 400)
}

function reconciliationRequired(phase: string): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError(
    'AU7_RECONCILIATION_REQUIRED',
    `The governed lifecycle lacks durable evidence after ${phase}.`,
    500
  )
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}
