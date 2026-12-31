import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_UNIT_STAGE_ADMIN_URL_ENV,
  buildCompatibilityProjectionRequest,
  mainStageTransition,
  readContextFromDatabase,
  runCompatibilityShadowWrite,
  type CompatibilityShadowWriteArgs,
} from '../../scripts/atomic-units-compatibility-shadow-write'
import type { Database } from '../../config/database'
import { KnowledgeRecordService } from '../KnowledgeRecordService'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { MemoryFirewallService } from '../memory/MemoryFirewallService'
import { AtomicUnitLifecycleEvaluator } from './AtomicUnitLifecycleEvaluator'
import { AtomicUnitLifecycleService } from './AtomicUnitLifecycleService'
import { createAtomicUnitProductionProjectionRuntime } from './AtomicUnitProductionProjectionRuntime'
import { createAtomicUnitFingerprintRuntime } from './AtomicUnitRuntimeFactory'
import type { AtomicUnitGovernedActionInput } from './AtomicUnitGovernedActionCoordinator'
import { KyselyAtomicUnitGovernedSemanticAdapter } from './AtomicUnitGovernedSemanticAdapter'
import { KyselyAtomicUnitProjectionWriterControlReader } from './AtomicUnitProjectionWriterControl'
import {
  createAtomicUnitRelationCandidateService,
  KyselyAtomicUnitRelationCandidateStore,
} from './AtomicUnitRelationCandidateService'
import { AtomicUnitToolBrokerDecisionStore } from './AtomicUnitRolloutDecisionStore'
import { AtomicUnitRolloutService } from './AtomicUnitRolloutService'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import { ObjectContextPackService } from '../prepared-metadata/ObjectIntelligenceServices'
import { AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter, stableHash } from './AtomicUnitStore'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
} from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import {
  WIKI_ITEM_ACTION_CONSUMER_ID,
  WIKI_ITEM_ACTION_PROFILE_ID,
  WIKI_ITEM_ACTION_SOURCE_CLASS,
} from '../semantic-memory/wiki/ObjectWikiItemActionContracts'
import { KyselyObjectWikiRevisionHistoryStore } from '../semantic-memory/wiki/KyselyObjectWikiRevisionHistoryStore'

const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const tenantId = randomUUID()
const sourceRefId = randomUUID()
const targetRefId = randomUUID()
const alternateRefId = randomUUID()
const sourceObjectId = randomUUID()
const targetObjectId = randomUUID()
const alternateObjectId = randomUUID()
const correctionUnitId = randomUUID()
const historicalCorrectionUnitId = randomUUID()
const statementV3UnitId = randomUUID()
const nonHistoricalHeadlessUnitId = randomUUID()
const promotionUnitId = randomUUID()
const relationshipUnitId = randomUUID()
const preferenceRefId = randomUUID()
const preferenceUnitId = randomUUID()
const foreignPreferenceRefId = randomUUID()
const foreignPreferenceUnitId = randomUUID()
const workingNoteRefId = randomUUID()
const workingNoteUnitId = randomUUID()
const foreignUserId = randomUUID()
const correctionAssessmentId = randomUUID()
const historicalCorrectionAssessmentId = randomUUID()
const nonHistoricalHeadlessAssessmentId = randomUUID()
const promotionAssessmentId = randomUUID()
const relationshipAssessmentId = randomUUID()
const preferenceAssessmentId = randomUUID()
const foreignPreferenceAssessmentId = randomUUID()
const workingNoteAssessmentId = randomUUID()
const correctionHeadHash = '7'.repeat(64)
const promotionHeadHash = '8'.repeat(64)
const relationshipHeadHash = '9'.repeat(64)
const preferenceHeadHash = '6'.repeat(64)
const foreignPreferenceHeadHash = '4'.repeat(64)
const workingNoteHeadHash = '3'.repeat(64)
const relationType = `au7_h6_${tenantId.replaceAll('-', '').slice(0, 12)}`
const sourceHash = 'a'.repeat(64)
const targetHash = 'b'.repeat(64)
const alternateHash = 'c'.repeat(64)
const preferenceSourceHash = '5'.repeat(64)
const foreignPreferenceSourceHash = '4'.repeat(64)
const workingNoteSourceHash = '3'.repeat(64)
const preferenceValidFrom = new Date('2026-10-01T00:00:00.000Z')
const preferenceValidUntil = new Date('2026-12-31T23:59:59.000Z')
const db = createTestDb()
const firewall = new MemoryFirewallService(db)
const adapter = new KyselyAtomicUnitGovernedSemanticAdapter(db)
const toolBrokerRollout = new ToolBrokerRolloutService(db)
const memoryFirewallRollout = new AtomicUnitRolloutService(
  new AtomicUnitToolBrokerDecisionStore(toolBrokerRollout)
)
let actorUserId: string
let memoryFirewallShadowDecisionId: string

function scope(): AtomicUnitGovernedActionInput['scope'] {
  return {
    tenantId,
    consumerId: 'au7-h6-production-test',
    objectFamily: 'contact',
    profileId: 'governed-lifecycle-v1',
    labelKey: 'contact.role',
    sourceClass: 'user',
    capabilityId: 'atomic-unit-governed-actions',
    capabilityVersion: '1',
  }
}

function candidateAction(
  action: 'confirm' | 'reject',
  targetId: string,
  expectedRevision = 0
): AtomicUnitGovernedActionInput {
  return {
    action,
    scope: scope(),
    tenantId,
    actorUserId,
    targetKind: 'candidate',
    targetId,
    requestId: `${action}-${randomUUID()}`,
    reasonCode: action === 'confirm' ? 'USER_CONFIRMED' : 'USER_REJECTED',
    expectedRevision,
    expectedPolicyRevision: null,
    expectedHeadVersions: {},
    correctionText: null,
    proposedScope: null,
    canonicalUpdate: null,
  }
}

function unitAction(input: {
  readonly action: 'correct' | 'promote_scope'
  readonly unitId: string
  readonly headHash: string
  readonly sourceRefId: string
  readonly sourceHash: string
}): AtomicUnitGovernedActionInput {
  return {
    action: input.action,
    scope: scope(),
    tenantId,
    actorUserId,
    targetKind: 'unit',
    targetId: input.unitId,
    requestId: `${input.action}-${randomUUID()}`,
    reasonCode: input.action === 'correct' ? 'USER_CORRECTION' : 'USER_SCOPE_PROMOTION',
    expectedRevision: null,
    expectedPolicyRevision: policyRevision(input.sourceRefId, input.sourceHash),
    expectedHeadVersions: { [input.headHash]: 1 },
    correctionText: input.action === 'correct' ? 'The corrected role is executive sponsor.' : null,
    proposedScope:
      input.action === 'promote_scope' ? { scope_class: 'tenant', object_family: 'contact' } : null,
    canonicalUpdate: null,
  }
}

beforeAll(async () => {
  vi.stubEnv('ATOMIC_UNIT_FINGERPRINT_KEK_V1', 'ab'.repeat(32))
  const actor = await sql<{ readonly id: string }>`
    SELECT id FROM auth.users ORDER BY created_at ASC LIMIT 1
  `.execute(db)
  if (!actor.rows[0]) throw new Error('AU7 H6 integration fixture requires an auth user.')
  actorUserId = actor.rows[0].id

  await db
    .insertInto('tenant')
    .values({ id: tenantId, name: `au7-h6-${tenantId}` } as any)
    .execute()
  await db.transaction().execute(async (transaction) => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(transaction)
    await createAtomicUnitFingerprintRuntime(transaction).ensureTenantKey(tenantId)
  })
  await db
    .insertInto('user_roles')
    .values({ tenant_id: tenantId, user_id: actorUserId, role: 'user' } as any)
    .execute()
  await db.insertInto('contact').values({
    id: sourceObjectId,
    tenant_id: tenantId,
    first_name: 'Historical',
    last_name: 'Correction Fixture',
    formality: 'unknown',
    preferred_language: 'unknown',
    gender: 'unknown',
    contacts: {},
    tags: {},
    notes: null,
    metadata: {},
    created_at: new Date(),
    updated_at: new Date(),
  } as any).execute()
  await db
    .insertInto('object_ref')
    .values([
      objectRef(sourceRefId, sourceObjectId, sourceHash),
      objectRef(targetRefId, targetObjectId, targetHash),
      objectRef(alternateRefId, alternateObjectId, alternateHash),
      {
        ...objectRef(preferenceRefId, actorUserId, preferenceSourceHash),
        object_type: 'user',
        owner_user_id: actorUserId,
      },
      {
        ...objectRef(foreignPreferenceRefId, foreignUserId, foreignPreferenceSourceHash),
        object_type: 'user',
      },
      {
        ...objectRef(workingNoteRefId, tenantId, workingNoteSourceHash),
        object_type: 'tenant',
      },
    ] as any)
    .execute()
  await db
    .insertInto('relationship_type_definition')
    .values({
      relationship_type: relationType,
      label: 'AU7 H6 governed relation fixture',
      inverse_relationship_type: null,
      allowed_source_types: ['contact'],
      allowed_target_types: ['contact'],
      description: 'Temporary canonical candidate lifecycle fixture.',
      auto_confirm_policy: 'deterministic_only',
      is_active: true,
    } as any)
    .execute()
  await db
    .insertInto('relationship_type_definition')
    .values({
      relationship_type: 'responsible_for',
      label: 'Responsible for',
      inverse_relationship_type: null,
      allowed_source_types: ['contact'],
      allowed_target_types: ['contact'],
      description: 'AU7 relationship Unit candidate fixture.',
      auto_confirm_policy: 'deterministic_only',
      is_active: true,
    } as any)
    .onConflict((oc) => oc.column('relationship_type').doNothing())
    .execute()
  const memoryFirewallShadow = await toolBrokerRollout.requestDecision({
    tenantId,
    capabilityId: 'atomic-units.memory-firewall-shadow',
    capabilityVersion: '1.0.0',
    idempotencyKey: `au7-relation-shadow-${tenantId}`,
    toStage: 'shadow',
    reason: 'Enable the exact capability in the isolated AU7 relation integration fixture.',
  })
  if (
    memoryFirewallShadow.decision.decision !== 'applied' ||
    memoryFirewallShadow.decision.to_stage !== 'shadow' ||
    !(await memoryFirewallRollout.isExecutionAllowed(
      {
        tenant_id: tenantId,
        capability_id: 'atomic-units.memory-firewall-shadow',
        capability_version: '1.0.0',
      },
      'shadow'
    ))
  ) {
    throw new Error('AU7 relation integration fixture could not enable memory firewall shadow.')
  }
  memoryFirewallShadowDecisionId = memoryFirewallShadow.decision.id
  await seedUnit({
    unitId: correctionUnitId,
    assessmentId: correctionAssessmentId,
    objectRefId: sourceRefId,
    sourceHash,
    headHash: correctionHeadHash,
    hashSeed: 'd',
  })
  await seedUnit({
    unitId: statementV3UnitId, assessmentId: randomUUID(), objectRefId: sourceRefId,
    sourceHash, headHash: 'f'.repeat(64), hashSeed: '0',
    labelKey: 'chat.source_fact', unitType: 'observation', statementV3: 'ZQ has UID ATU' + '12345678 and a team of 15.',
  })
  await seedUnit({
    unitId: nonHistoricalHeadlessUnitId,
    assessmentId: nonHistoricalHeadlessAssessmentId,
    objectRefId: sourceRefId,
    sourceHash,
    headHash: '1'.repeat(64),
    hashSeed: '1',
    labelKey: 'contact.role',
    unitType: 'observation',
    headlessSourceQuote: 'A non-historical label in an inactive fixture.',
  })
  await seedUnit({
    unitId: historicalCorrectionUnitId,
    assessmentId: historicalCorrectionAssessmentId,
    objectRefId: sourceRefId,
    sourceHash,
    headHash: '2'.repeat(64),
    hashSeed: '2',
    labelKey: 'chat.source_fact',
    unitType: 'observation',
    headlessSourceQuote: 'Lea Probst uses Moco.',
  })
  await seedUnit({
    unitId: promotionUnitId,
    assessmentId: promotionAssessmentId,
    objectRefId: alternateRefId,
    sourceHash: alternateHash,
    headHash: promotionHeadHash,
    hashSeed: 'e',
  })
  await seedUnit({
    unitId: relationshipUnitId,
    assessmentId: relationshipAssessmentId,
    objectRefId: sourceRefId,
    sourceHash,
    headHash: relationshipHeadHash,
    hashSeed: 'f',
    relationship: true,
  })
  await seedUnit({
    unitId: preferenceUnitId,
    assessmentId: preferenceAssessmentId,
    objectRefId: preferenceRefId,
    sourceHash: preferenceSourceHash,
    headHash: preferenceHeadHash,
    hashSeed: '5',
    labelKey: 'user.communication_preference',
    unitType: 'preference',
    preference: {
      dimension: 'communication',
      text: 'Prefer concise written updates.',
      validFrom: preferenceValidFrom,
      validUntil: preferenceValidUntil,
    },
  })
  await seedUnit({
    unitId: workingNoteUnitId,
    assessmentId: workingNoteAssessmentId,
    objectRefId: workingNoteRefId,
    sourceHash: workingNoteSourceHash,
    headHash: workingNoteHeadHash,
    hashSeed: '3',
    labelKey: 'sara.working_note',
    unitType: 'observation',
    workingNote: {
      note: 'Read the exact brief first.',
      reason: 'It prevents scope drift.',
    },
  })
  await seedUnit({
    unitId: foreignPreferenceUnitId,
    assessmentId: foreignPreferenceAssessmentId,
    objectRefId: foreignPreferenceRefId,
    sourceHash: foreignPreferenceSourceHash,
    headHash: foreignPreferenceHeadHash,
    hashSeed: '4',
    labelKey: 'user.communication_preference',
    unitType: 'preference',
    preference: {
      dimension: 'communication',
      text: 'Foreign preference fixture.',
      validFrom: preferenceValidFrom,
      validUntil: preferenceValidUntil,
    },
  })
  const wikiEdit = await toolBrokerRollout.requestDecision({
    tenantId,
    capabilityId: OBJECT_WIKI_EDIT_CAPABILITY_ID,
    capabilityVersion: OBJECT_WIKI_EDIT_CAPABILITY_VERSION,
    idempotencyKey: `au7-wiki-edit-${tenantId}`,
    toStage: 'default',
    operatorActivationOptIn: true,
    reason: 'Enable the exact unit-addressed wiki action in this isolated AU7 fixture.',
  })
  if (wikiEdit.decision.decision !== 'applied' || !wikiEdit.effective.execution_allowed) {
    throw new Error('AU7 unit-addressed action fixture could not enable wiki edit.')
  }
  await sql`
    INSERT INTO public.atomic_unit_au7_governance_decision (
      tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
      capability_id, capability_version, stage, enabled, decision_revision,
      evidence_hash, allowed_operations, decided_by
    ) VALUES (
      ${tenantId}::uuid, 'atomic-unit-relation-candidate', 'contact',
      'contact-to-contact-relation-v1', 'contact.responsible_for', 'system_created',
      'atomic-units.relation-candidate', '1.0.0', 'shadow', true,
      'au7-relationship-unit-integration-v1', ${'d'.repeat(64)},
      ARRAY['relation_candidate']::text[], 'operator'
    ), (
      ${tenantId}::uuid, ${WIKI_ITEM_ACTION_CONSUMER_ID}, 'user',
      ${WIKI_ITEM_ACTION_PROFILE_ID}, 'user.communication_preference',
      ${WIKI_ITEM_ACTION_SOURCE_CLASS}, ${OBJECT_WIKI_EDIT_CAPABILITY_ID},
      ${OBJECT_WIKI_EDIT_CAPABILITY_VERSION}, 'canary', true,
      'au7-user-preference-correction-v1', ${'6'.repeat(64)},
      ARRAY['governed_update']::text[], 'operator'
    ), (
      ${tenantId}::uuid, ${WIKI_ITEM_ACTION_CONSUMER_ID}, 'tenant',
      ${WIKI_ITEM_ACTION_PROFILE_ID}, 'sara.working_note',
      ${WIKI_ITEM_ACTION_SOURCE_CLASS}, ${OBJECT_WIKI_EDIT_CAPABILITY_ID},
      ${OBJECT_WIKI_EDIT_CAPABILITY_VERSION}, 'canary', true,
      'au7-sara-working-note-actions-v1', ${'3'.repeat(64)},
      ARRAY['governed_update']::text[], 'operator'
    ), (
      ${tenantId}::uuid, ${WIKI_ITEM_ACTION_CONSUMER_ID}, 'contact',
      ${WIKI_ITEM_ACTION_PROFILE_ID}, 'chat.source_fact',
      ${WIKI_ITEM_ACTION_SOURCE_CLASS}, ${OBJECT_WIKI_EDIT_CAPABILITY_ID},
      ${OBJECT_WIKI_EDIT_CAPABILITY_VERSION}, 'canary', true,
      'au7-headless-source-fact-correction-v1', ${'2'.repeat(64)},
      ARRAY['governed_update']::text[], 'operator'
    )
  `.execute(db)
}, 30_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  // The guarded integration runner owns this isolated database and drops it after the run.
  // Preserve the correction/retraction history, including trash references, until that teardown;
  // deleting its tenant here would violate the append-only unit/trash foreign-key contract.
  await db.destroy()
}, 30_000)

describe('AU7 H6 canonical governed lifecycle integration', () => {
  it('rolls writer_freeze back through the real CAS and preserves the legacy payload and unit history', async () => {
    const rollbackTenantId = randomUUID()
    const rollbackObjectRefId = randomUUID()
    const rollbackContactId = randomUUID()
    const rollbackSourceHash = 'a'.repeat(64)
    const rollbackUnitId = randomUUID()
    const rollbackAssessmentId = randomUUID()
    const rollbackHeadHash = '1'.repeat(64)
    const siblingDecisionId = randomUUID()
    const contactDecisionId = randomUUID()

    await db.connection().execute(async (connection) => {
      await sql`SELECT set_config('app.tenant_id', ${rollbackTenantId}, false)`.execute(connection)
      try {
        await connection
          .insertInto('tenant')
          .values({ id: rollbackTenantId, name: `au6-rollback-${rollbackTenantId}` } as any)
          .execute()
        await connection
          .insertInto('object_ref')
          .values(
            objectRef(
              rollbackObjectRefId,
              rollbackContactId,
              rollbackSourceHash,
              rollbackTenantId
            ) as any
          )
          .execute()
        await seedUnit({
          unitId: rollbackUnitId,
          assessmentId: rollbackAssessmentId,
          objectRefId: rollbackObjectRefId,
          tenantId: rollbackTenantId,
          db: connection,
          sourceHash: rollbackSourceHash,
          headHash: rollbackHeadHash,
          hashSeed: '1',
        })
        await sql`
          INSERT INTO public.atomic_unit_projection_writer_control (
            tenant_id, object_family, capability_id, capability_version, stage,
            decision_id, decision_revision, reason
          ) VALUES
            (${rollbackTenantId}::uuid, 'contact', 'atomic-units.compatibility.contact', '1.0.0',
             'legacy_primary', ${contactDecisionId}::uuid, 'au6-rollback-v1', 'AU6_TEST_FIXTURE'),
            (${rollbackTenantId}::uuid, 'initiative', 'atomic-units.compatibility.initiative', '1.0.0',
             'legacy_primary', ${siblingDecisionId}::uuid, 'au6-sibling-v1', 'AU6_TEST_FIXTURE')
        `.execute(connection)
        const fixedClockAt = new Date(Date.now() + 1_000)

        const fixedPayload = {
          record: {
            tenantId: rollbackTenantId,
            recordType: 'contact_rollup',
            generationMode: 'auto' as const,
            primaryEntityType: 'contact',
            primaryEntityId: rollbackContactId,
            title: 'Rollback proof contact',
            summaryShort: 'Stable legacy summary.',
            summaryLong: 'Stable legacy summary, with its complete fixed payload.',
            statusText: 'Current by legacy generation.',
            facts: [{ label: 'role', value: 'fixture contributor' }],
            decisions: [{ label: 'decision', value: 'preserve legacy fields' }],
            actionItems: [{ label: 'action', value: 'refresh legacy record' }],
            risks: [{ label: 'risk', value: 'none in synthetic fixture' }],
            opportunities: [{ label: 'opportunity', value: 'not applicable' }],
            metadata: { fixture: 'au6-rollback', generation_strategy: 'deterministic_only' },
            language: 'en',
            confidenceScore: 0.8,
            freshnessScore: 0.75,
            importanceScore: 0.5,
            sourceCount: 1,
            generationModelProvider: 'test-stub',
            generationModelName: 'fixed-model',
            generationModelVersion: '1',
            generationPromptVersion: 'fixed-prompt-v1',
          },
          links: [
            {
              entityType: 'contact',
              entityId: rollbackContactId,
              relationType: 'primary_scope' as const,
              isPrimary: true,
            },
          ],
          evidence: [
            {
              sourceEntityType: 'contact',
              sourceEntityId: rollbackContactId,
              evidenceRole: 'primary' as const,
              snippetPreview: 'Fixed synthetic evidence.',
              sourceHash: rollbackSourceHash,
            },
          ],
          sourceHash: 'fixed-legacy-source-v1',
        }

        const recordService = new KnowledgeRecordService(connection)
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(fixedClockAt)
        try {
          const preFreezeLegacyRecord = await recordService.createOrReplaceCurrent(fixedPayload)

          const testAdminDatabaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
          if (!testAdminDatabaseUrl) {
            throw new Error('Managed Schema V1 runner did not supply the isolated admin URL.')
          }
          const applyStage = async (targetStage: string) => {
            const previousAdminUrl = process.env[ATOMIC_UNIT_STAGE_ADMIN_URL_ENV]
            process.env[ATOMIC_UNIT_STAGE_ADMIN_URL_ENV] = testAdminDatabaseUrl
            try {
              return await mainStageTransition([
                '--promote-to',
                targetStage,
                '--tenant',
                rollbackTenantId,
                '--object-family',
                'contact',
                '--reason',
                'AU6 isolated rollback regression',
                '--apply',
              ])
            } finally {
              if (previousAdminUrl === undefined) {
                delete process.env[ATOMIC_UNIT_STAGE_ADMIN_URL_ENV]
              } else {
                process.env[ATOMIC_UNIT_STAGE_ADMIN_URL_ENV] = previousAdminUrl
              }
            }
          }

          expect(await applyStage('shadow')).toBe(0)
          expect(await applyStage('compatibility_primary')).toBe(0)
          const control = await new KyselyAtomicUnitProjectionWriterControlReader(
            connection as never
          ).getControl(rollbackTenantId, 'contact')
          expect(control).toMatchObject({
            stage: 'compatibility_primary',
            capabilityId: 'atomic-units.compatibility.contact',
            decisionId: contactDecisionId,
            decisionRevision: 'au6-rollback-v1',
          })
          if (!control) throw new Error('Synthetic contact writer control disappeared.')

          const compatibilityArgs: CompatibilityShadowWriteArgs = {
            tenantId: rollbackTenantId,
            contactId: rollbackContactId,
            userId: actorUserId,
            apply: true,
            language: 'en',
            recordType: 'contact_rollup',
            objectFamily: 'contact',
            title: null,
            projectionContractVersion: '1.0.0',
            rendererVersion: '1.0.0',
          }
          const request = buildCompatibilityProjectionRequest(
            compatibilityArgs,
            {
              objectRefId: rollbackObjectRefId,
              control,
              visibleUnitHeads: 1,
              lockedUnitHeads: { measured: true, count: 1 },
              wikiHead: null,
            },
            randomUUID()
          )
          const projectionRuntime = createAtomicUnitProductionProjectionRuntime(connection, {
            projectionHashKey: 'au6-isolated-rollback-test-hash-key-v1',
          })
          const materialized = await projectionRuntime.projection.materialize(request)
          expect(materialized.projection.lineage.included_unit_ids).toContain(rollbackUnitId)
          const unitWrite = await projectionRuntime.compatibilityWriter.write({
            tenantId: rollbackTenantId,
            objectFamily: 'contact',
            recordType: 'contact_rollup',
            primaryEntityId: rollbackContactId,
            capabilityId: control.capabilityId,
            capabilityVersion: control.capabilityVersion,
            expectedDecisionId: control.decisionId,
            expectedDecisionRevision: control.decisionRevision,
          })
          const unitGeneratedRecordId = unitWrite.record.id
          expect(unitGeneratedRecordId).not.toBe(preFreezeLegacyRecord.id)

          const freezeControl = await controlRow(connection, rollbackTenantId, 'contact')
          const siblingBeforeRollback = await controlRow(connection, rollbackTenantId, 'initiative')
          expect(freezeControl).toMatchObject({
            stage: 'compatibility_primary',
            control_version_number: 3,
          })
          expect(await applyStage('writer_freeze')).toBe(0)
          const unitCurrentBeforeRollback = await recordRows(
            connection,
            rollbackTenantId,
            rollbackContactId
          )
          expect(
            unitCurrentBeforeRollback.filter((row) => row.is_current).map((row) => row.id)
          ).toEqual([unitGeneratedRecordId])

          const versionBeforeRollback = await controlRow(connection, rollbackTenantId, 'contact')
          expect(versionBeforeRollback).toMatchObject({
            stage: 'writer_freeze',
            control_version_number: 4,
          })
          expect(await applyStage('legacy_primary')).toBe(0)
          const restoredControl = await controlRow(connection, rollbackTenantId, 'contact')
          const siblingAfterRollback = await controlRow(connection, rollbackTenantId, 'initiative')
          expect(restoredControl).toMatchObject({
            stage: 'legacy_primary',
            control_version_number: 5,
          })
          expect(
            Number(restoredControl!.control_version_number) -
              Number(versionBeforeRollback!.control_version_number)
          ).toBe(1)
          expect(siblingAfterRollback).toEqual(siblingBeforeRollback)
          const unitCurrentAfterRollback = await recordRows(
            connection,
            rollbackTenantId,
            rollbackContactId
          )
          expect(
            unitCurrentAfterRollback.filter((row) => row.is_current).map((row) => row.id)
          ).toEqual([unitGeneratedRecordId])

          const unitRecordBeforeLegacyRefresh = unitCurrentAfterRollback.find(
            (row) => row.id === unitGeneratedRecordId
          )!
          expect(unitRecordBeforeLegacyRefresh.supersedes_record_id).toBe(preFreezeLegacyRecord.id)
          const postRollbackLegacyRecord = await recordService.createOrReplaceCurrent(fixedPayload)
          const unitRecordAfterLegacyRefresh = await recordById(
            connection,
            rollbackTenantId,
            unitGeneratedRecordId
          )
          expect(unitRecordAfterLegacyRefresh).toMatchObject({
            is_current: false,
            supersedes_record_id: unitRecordBeforeLegacyRefresh.supersedes_record_id,
          })
          expect(consumerPayload(postRollbackLegacyRecord)).toEqual(
            consumerPayload(preFreezeLegacyRecord)
          )
          expect(postRollbackLegacyRecord.supersedes_record_id).toBe(unitGeneratedRecordId)
          const finalRecords = await recordRows(connection, rollbackTenantId, rollbackContactId)
          expect(finalRecords.filter((row) => row.is_current).map((row) => row.id)).toEqual([
            postRollbackLegacyRecord.id,
          ])
        } finally {
          vi.useRealTimers()
        }
      } finally {
        await sql`SELECT set_config('app.tenant_id', '', false)`.execute(connection)
        await connection.deleteFrom('tenant').where('id', '=', rollbackTenantId).execute()
      }
    })
  })

  it('requires memory firewall shadow, retains candidate history when disabled, and never creates an edge', async () => {
    const producer = createAtomicUnitRelationCandidateService(db, memoryFirewallRollout)
    const producerScope = {
      tenantId,
      consumerId: 'atomic-unit-relation-candidate',
      objectFamily: 'contact',
      profileId: 'contact-to-contact-relation-v1',
      labelKey: 'contact.responsible_for',
      sourceClass: 'system_created',
      capabilityId: 'atomic-units.relation-candidate',
      capabilityVersion: '1.0.0',
    }
    const counts = async () => {
      const [candidate, audit, edge, units] = await Promise.all([
        db
          .selectFrom('prepared_object_relation_candidate')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
        sql<{ readonly count: string }>`
          SELECT count(*)::text AS count FROM public.atomic_unit_relation_candidate
          WHERE tenant_id = ${tenantId}::uuid
        `
          .execute(db)
          .then((result) => result.rows[0]!),
        db
          .selectFrom('object_relationship')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('atomic_unit')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
      ])
      return [Number(candidate.count), Number(audit.count), Number(edge.count), Number(units.count)]
    }
    const before = await counts()
    const auditFailure = vi
      .spyOn(KyselyAtomicUnitRelationCandidateStore.prototype, 'recordIdentityCandidate')
      .mockRejectedValueOnce(new Error('Injected audit failure'))
    try {
      await expect(
        producer.proposeFromRelationshipUnits({ tenantId, scope: producerScope, pageSize: 100 })
      ).rejects.toThrow('Injected audit failure')
      expect(await counts()).toEqual(before)
    } finally {
      auditFailure.mockRestore()
    }
    const first = await producer.proposeFromRelationshipUnits({
      tenantId,
      scope: producerScope,
      pageSize: 100,
    })
    expect(first).toMatchObject({ proposed: 1, complete: true, coverage: 'complete' })
    const after = await counts()
    expect(after).toEqual([before[0] + 1, before[1] + 1, before[2], before[3]])
    const retry = await producer.proposeFromRelationshipUnits({
      tenantId,
      scope: producerScope,
      pageSize: 100,
    })
    expect(retry.proposed).toBe(1)
    expect(await counts()).toEqual(after)

    const retainedBeforeDisable = await db
      .selectFrom('prepared_object_relation_candidate')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(retainedBeforeDisable).toHaveLength(1)
    const retainedCandidateId = retainedBeforeDisable[0]!.id
    const disabled = await toolBrokerRollout.requestDecision({
      tenantId,
      capabilityId: 'atomic-units.memory-firewall-shadow',
      capabilityVersion: '1.0.0',
      idempotencyKey: `au7-relation-shadow-disable-${tenantId}`,
      expectedDecisionId: memoryFirewallShadowDecisionId,
      toStage: 'disabled',
      emergencyDisabled: true,
      reason: 'Disable the exact capability for the AU7 relation rollback regression.',
    })
    expect(disabled.decision).toMatchObject({ decision: 'applied', to_stage: 'disabled' })
    expect(disabled.effective).toMatchObject({
      stage: 'disabled',
      execution_allowed: false,
      emergency_disabled: true,
    })

    const stopped = await producer.proposeFromRelationshipUnits({
      tenantId,
      scope: producerScope,
      pageSize: 100,
    })
    expect(stopped).toMatchObject({
      proposed: 0,
      abstainedByReason: { memory_firewall_shadow_disabled: 1 },
      complete: true,
      coverage: 'complete',
    })
    expect(await counts()).toEqual(after)
    await expect(
      db
        .selectFrom('prepared_object_relation_candidate')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .execute()
    ).resolves.toEqual(retainedBeforeDisable)
    expect(retainedBeforeDisable[0]!.id).toBe(retainedCandidateId)

    const graphAfterDisable = await new ObjectContextPackService(db).getRelationshipGraph(
      tenantId,
      { objectRefId: sourceRefId }
    )
    expect(graphAfterDisable?.candidates).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: retainedCandidateId })])
    )
  })
  it('confirms and rejects real canonical candidates with CAS, durable evidence, and exact retries', async () => {
    const relation = await firewall.proposeIdentityCandidate({
      tenantId,
      sourceObjectRefId: sourceRefId,
      targetObjectRefId: targetRefId,
      relationType,
      relationLabel: 'Governed fixture relation',
      resolutionTier: 'contextual_link',
      evidenceRefs: [`object_ref:${sourceRefId}`, `object_ref:${targetRefId}`],
      confidenceScore: 0.8,
      conflictFlags: ['au7_candidate_only'],
    })
    expect(relation.candidate).toMatchObject({
      candidate_status: 'candidate',
      policy_state: 'review_required',
    })
    const relationCandidateId = relation.candidate!.id
    const relationAuditId = await proposedReviewEventId('relation', relationCandidateId)
    await expect(
      adapter.apply(candidateAction('confirm', relationAuditId), randomUUID())
    ).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
    const confirmOperationId = randomUUID()
    const confirmInput = candidateAction('confirm', relationCandidateId)

    const confirmed = await adapter.apply(confirmInput, confirmOperationId)
    const confirmRetry = await adapter.apply(confirmInput, confirmOperationId)

    expect(confirmed).toMatchObject({
      status: 'candidate_accepted_pending_promotion',
      details: {
        canonicalCandidateId: relationCandidateId,
        canonicalCandidateKind: 'relation',
        canonicalCandidateStatus: 'accepted',
        candidateRevision: 1,
        canonicalRelationshipCreated: false,
        canonicalTransitionCompleted: true,
        lifecyclePending: false,
      },
    })
    expect(confirmRetry.details).toMatchObject({ exactRetry: true, candidateRevision: 1 })
    expect(await canonicalReviewCount('relation', relationCandidateId, 'accepted')).toBe(1)
    expect(await promotionJobCount('relation', relationCandidateId)).toBe(1)
    expect(await relationshipCount()).toBe(0)

    await expect(
      adapter.apply(candidateAction('confirm', relationCandidateId), randomUUID())
    ).rejects.toMatchObject({ code: 'AU7_STALE_PRECONDITION' })
    await expect(
      adapter.apply(candidateAction('confirm', randomUUID()), randomUUID())
    ).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })

    const memory = await firewall.proposeMemoryCandidate({
      tenantId,
      objectRefId: alternateRefId,
      memoryType: `au7_h6_rejection_${randomUUID()}`,
      memoryText: 'Candidate content that the user rejects.',
      evidenceRefs: [`object_ref:${alternateRefId}`],
      sourceObjectRefIds: [alternateRefId],
      candidateSource: 'user_explicit',
    })
    const rejectOperationId = randomUUID()
    const rejectInput = candidateAction('reject', memory.candidate.id)
    const rejected = await adapter.apply(rejectInput, rejectOperationId)
    const rejectRetry = await adapter.apply(rejectInput, rejectOperationId)

    expect(rejected).toMatchObject({
      status: 'candidate_rejected',
      details: {
        canonicalCandidateId: memory.candidate.id,
        canonicalCandidateKind: 'memory',
        canonicalCandidateStatus: 'rejected',
        candidateRevision: 1,
        promotionJobId: null,
        canonicalTransitionCompleted: true,
      },
    })
    expect(rejectRetry.details).toMatchObject({ exactRetry: true, candidateRevision: 1 })
    expect(await canonicalReviewCount('memory', memory.candidate.id, 'rejected')).toBe(1)
    expect(await promotionJobCount('memory', memory.candidate.id)).toBe(0)
    expect(await relationshipCount()).toBe(0)
  })

  it('atomically blocks the stale head and creates one correction candidate with lineage', async () => {
    const operationId = randomUUID()
    const input = unitAction({
      action: 'correct',
      unitId: correctionUnitId,
      headHash: correctionHeadHash,
      sourceRefId,
      sourceHash,
    })

    const corrected = await adapter.apply(input, operationId)
    const retry = await adapter.apply(input, operationId)

    expect(corrected).toMatchObject({
      status: 'correction_candidate_pending_review',
      staleReadsBlocked: true,
      details: {
        lifecyclePending: true,
        staleHeadBlocked: true,
        priorUnitId: correctionUnitId,
        blockedHeadCount: 1,
        replacementMaterialized: false,
        canonicalBusinessWritePerformed: false,
      },
    })
    expect(retry).toMatchObject({
      status: 'correction_candidate_pending_review',
      details: { exactRetry: true, priorUnitId: correctionUnitId },
    })
    const candidates = await governedCandidates(operationId, 'correct')
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      candidate_status: 'pending',
      policy_state: 'review_required',
      review_required: true,
    })
    expect(candidates[0]!.evidence).toMatchObject({
      governed_operation_id: operationId,
      governed_action: 'correct',
      prior_unit_id: correctionUnitId,
      actor_user_id: actorUserId,
      stale_head_blocked: true,
      canonical_business_write_performed: false,
    })
    expect(await proposedReviewCount(candidates[0]!.id)).toBe(1)
    expect(await unitTransitionCount(correctionUnitId, 'user_correct')).toBe(2)
    await expect(head(correctionHeadHash)).resolves.toMatchObject({
      current_unit_id: null,
      current_assessment_id: null,
      contradiction_group_id: expect.any(String),
      exposure_state: 'contested',
      head_version: '2',
    })
  })

  it('corrects and retracts a v3 string statement while preserving its history', async () => {
    await db.connection().execute(async connection => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, false)`.execute(connection)
      const scopedAdapter = new KyselyAtomicUnitGovernedSemanticAdapter(connection)
      try {
        // Exercise the actual semantic adapter and persistence. Service authorization/receipts have
        // their own tests; unrelated workflow dependencies are loaded only by the service cases.
        const correction = { ...unitAction({ action: 'correct', unitId: statementV3UnitId,
          headHash: 'f'.repeat(64), sourceRefId, sourceHash }),
          scope: { ...scope(), labelKey: 'chat.source_fact' },
          correctionText: 'ZQ has UID ATU' + '12345678 and a team of 16.' }
        const corrected = await scopedAdapter.apply(correction, randomUUID())
        expect(corrected.status).toBe('unit_correct')
        const replacementId = String(corrected.details['replacementUnitId'])
        const replacement = await db.selectFrom('atomic_unit').select(['label_schema_version', 'value_type', 'value_json'])
          .where('tenant_id', '=', tenantId).where('id', '=', replacementId).executeTakeFirstOrThrow()
        expect(replacement).toMatchObject({ label_schema_version: 3, value_type: 'string',
          value_json: { type: 'string', value: 'ZQ has UID ATU' + '12345678 and a team of 16.' } })
        await expect(latestLifecycle(statementV3UnitId)).resolves.toMatchObject({
          next_state: 'superseded', superseding_unit_id: replacementId })
        const heads = await sql<{ key: string; version: string }>`
          SELECT encode(head_key_hash,'hex') AS key, head_version::text AS version FROM atomic_unit_head
          WHERE tenant_id=${tenantId}::uuid AND current_unit_id=${replacementId}::uuid`.execute(db)
        expect(heads.rows).toHaveLength(1)
        const retracted = await scopedAdapter.apply({ ...correction, action: 'retract', targetId: replacementId,
          requestId: `statement-v3-retract-${randomUUID()}`, reasonCode: 'USER_WITHDREW', correctionText: null,
          expectedHeadVersions: Object.fromEntries(heads.rows.map(row => [row.key, Number(row.version)])),
        }, randomUUID())
        expect(retracted.status).toBe('unit_retract')
        expect(await db.selectFrom('atomic_unit_head').select('current_unit_id')
          .where('tenant_id', '=', tenantId).where('current_unit_id', '=', replacementId).execute()).toEqual([])
        expect(await db.selectFrom('atomic_unit').select('id').where('tenant_id', '=', tenantId)
          .where('id', 'in', [statementV3UnitId, replacementId]).execute()).toHaveLength(2)
      } finally {
        await sql`SELECT set_config('app.tenant_id', '', false)`.execute(connection)
      }
    })
  })

  it('supersedes a lifecycle-fenced historical source fact without inventing a head', async () => {
    await db.connection().execute(async (connection) => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, false)`.execute(connection)
      try {
        const service = new (await import('./KnowledgeRetractionService')).KnowledgeRetractionService(connection)
        const prepared = await service.prepareCorrection({ tenantId,
          userId: actorUserId, unitId: historicalCorrectionUnitId })
        expect(prepared).toMatchObject({ expected_revision: 1 })
        expect('expected_head_versions' in prepared).toBe(false)
        if (!('expected_revision' in prepared)) throw new Error('Expected historical lifecycle fence.')
        const correction = { tenantId, userId: actorUserId, unitId: historicalCorrectionUnitId,
          requestId: `historical-correct-${randomUUID()}`, expectedRevision: prepared.expected_revision,
          expectedHeadVersions: {}, correctionText: 'Lea Probst uses sevDesk.' }
        const governed = await service.correct(correction)
        const corrected = governed.semantic
        expect(corrected).toMatchObject({ status: 'unit_correct', details: {
          priorUnitId: historicalCorrectionUnitId, replacedHeadCount: 0,
          exposureState: 'inactive', nextState: 'superseded', replacementMaterialized: true,
        } })
        const replacementId = corrected.details.replacementUnitId as string
        const replacement = await db.selectFrom('atomic_unit').select(['value_json'])
          .where('tenant_id', '=', tenantId).where('id', '=', replacementId).executeTakeFirstOrThrow()
        expect(replacement.value_json).toEqual({ type: 'structured', schema_id: 'source_literal.v1',
          fields: { quote: 'Lea Probst uses sevDesk.' } })
        await expect(headCountForUnit(replacementId)).resolves.toBe(0)
        await expect(latestLifecycle(historicalCorrectionUnitId)).resolves.toMatchObject({
          next_state: 'superseded', superseding_unit_id: replacementId,
        })
        await db.transaction().execute(async (transaction) => {
          await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(transaction)
          const revisions = await new KyselyObjectWikiRevisionHistoryStore(transaction).listRevisions({
            tenantId,
            objectRefId: sourceRefId,
            itemKey: null,
            limit: 10,
          })
          expect(revisions).toContainEqual(expect.objectContaining({
            unit_id: historicalCorrectionUnitId,
            statement_change: {
              before: 'Lea Probst uses Moco.',
              after: 'Lea Probst uses sevDesk.',
              replacement_unit_id: replacementId,
            },
          }))
        })
        await expect(service.correct(correction)).resolves.toMatchObject({ exactRetry: true, semantic: {
          details: { replacementUnitId: replacementId, exposureState: 'inactive' },
        } })
      } finally {
        await sql`SELECT set_config('app.tenant_id', '', false)`.execute(connection)
      }
    })
  })

  it('rejects a lifecycle-fenced inactive unit whose actual label is not a historical source fact', async () => {
    const input: AtomicUnitGovernedActionInput = {
      ...unitAction({ action: 'correct', unitId: nonHistoricalHeadlessUnitId,
        headHash: '1'.repeat(64), sourceRefId, sourceHash }),
      scope: { ...scope(), labelKey: 'chat.source_fact' },
      expectedRevision: 1,
      expectedHeadVersions: {},
      correctionText: 'A spoofed replacement.',
    }
    await expect(adapter.apply(input, randomUUID())).rejects.toMatchObject({
      code: 'AU7_STALE_PRECONDITION', statusCode: 409,
    })
  })

  it('corrects only the actor own user preference under fresh membership and exact head fences', async () => {
    const service = new (await import('./KnowledgeRetractionService')).KnowledgeRetractionService(db)
    const target = {
      tenantId,
      userId: actorUserId,
      unitId: preferenceUnitId,
      objectType: 'user',
      objectId: actorUserId,
    }
    const prepared = await service.prepareCorrection(target)
    expect(prepared).toMatchObject({
      unit_id: preferenceUnitId,
      subject: { object_type: 'user', object_id: actorUserId },
      expected_head_versions: { [preferenceHeadHash]: 1 },
      history_preserved: true,
    })

    await expect(
      service.prepareCorrection({
        ...target,
        unitId: foreignPreferenceUnitId,
        objectId: foreignUserId,
      })
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', statusCode: 404 })

    await db
      .deleteFrom('user_roles')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', actorUserId)
      .execute()
    try {
      await expect(service.prepareCorrection(target)).rejects.toMatchObject({
        code: 'WIKI_ACTIONS_DISABLED',
        statusCode: 403,
      })
    } finally {
      await db
        .insertInto('user_roles')
        .values({ tenant_id: tenantId, user_id: actorUserId, role: 'user' } as any)
        .execute()
    }

    await expect(
      service.correct({
        ...target,
        requestId: `stale-${randomUUID()}`,
        expectedHeadVersions: { [preferenceHeadHash]: 2 },
        correctionText: 'Send concise written updates before meetings.',
      })
    ).rejects.toMatchObject({ code: 'AU7_STALE_PRECONDITION', statusCode: 409 })

    const corrected = await service.correct({
      ...target,
      requestId: `correct-${randomUUID()}`,
      expectedHeadVersions: prepared.expected_head_versions,
      correctionText: 'Send concise written updates before meetings.',
    })
    expect(corrected).toMatchObject({
      action: 'correct',
      state: 'completed',
      semantic: {
        status: 'unit_correct',
        details: {
          priorUnitId: preferenceUnitId,
          replacementMaterialized: true,
          lifecyclePending: false,
        },
      },
    })
    const replacementUnitId = corrected.semantic.details['replacementUnitId']
    expect(replacementUnitId).toEqual(expect.any(String))
    const replacement = await sql<{
      readonly value_type: string
      readonly value_json: unknown
      readonly qualifiers_json: unknown
      readonly valid_from: Date | string | null
      readonly valid_until: Date | string | null
    }>`
      SELECT value_type, value_json, qualifiers_json, valid_from, valid_until
      FROM public.atomic_unit
      WHERE tenant_id=${tenantId}::uuid AND id=${String(replacementUnitId)}::uuid
    `.execute(db)
    expect(replacement.rows[0]).toMatchObject({
      value_type: 'structured',
      value_json: {
        type: 'structured',
        schema_id: 'preference.v1',
        fields: {
          dimension: 'communication',
          preference: 'Send concise written updates before meetings.',
        },
      },
      qualifiers_json: {
        schema_id: 'preference.v1',
        schema_version: 1,
        fields: { dimension: 'communication' },
      },
    })
    expect(new Date(String(replacement.rows[0]!.valid_from)).toISOString()).toBe(
      preferenceValidFrom.toISOString()
    )
    expect(new Date(String(replacement.rows[0]!.valid_until)).toISOString()).toBe(
      preferenceValidUntil.toISOString()
    )
    await expect(head(preferenceHeadHash)).resolves.toMatchObject({
      current_unit_id: replacementUnitId,
      exposure_state: 'active',
      head_version: '2',
    })
    await expect(
      db
        .selectFrom('atomic_unit')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', preferenceUnitId)
        .executeTakeFirst()
    ).resolves.toMatchObject({ id: preferenceUnitId })
  })

  it('corrects and retracts a tenant working note under fresh membership and exact fences', async () => {
    const service = new (await import('./KnowledgeRetractionService')).KnowledgeRetractionService(db)
    const target = {
      tenantId,
      userId: actorUserId,
      unitId: workingNoteUnitId,
      objectType: 'tenant',
      objectId: tenantId,
    }
    const prepared = await service.prepareCorrection(target)
    expect(prepared).toMatchObject({
      subject: { object_type: 'tenant', object_id: tenantId },
      expected_head_versions: { [workingNoteHeadHash]: 1 },
    })

    await db.deleteFrom('user_roles').where('tenant_id', '=', tenantId)
      .where('user_id', '=', actorUserId).execute()
    try {
      await expect(service.prepare(target)).rejects.toMatchObject({
        code: 'WIKI_ACTIONS_DISABLED',
        statusCode: 403,
      })
    } finally {
      await db.insertInto('user_roles')
        .values({ tenant_id: tenantId, user_id: actorUserId, role: 'user' } as any).execute()
    }

    await expect(service.correct({
      ...target,
      requestId: `working-note-stale-${randomUUID()}`,
      expectedHeadVersions: { [workingNoteHeadHash]: 2 },
      correctionText: 'Read the binding brief before editing.',
    })).rejects.toMatchObject({ code: 'AU7_STALE_PRECONDITION', statusCode: 409 })

    const corrected = await service.correct({
      ...target,
      requestId: `working-note-correct-${randomUUID()}`,
      expectedHeadVersions: prepared.expected_head_versions,
      correctionText: 'Read the binding brief before editing.',
    })
    const replacementUnitId = String(corrected.semantic.details['replacementUnitId'])
    const replacement = await db.selectFrom('atomic_unit').select(['value_type', 'value_json'])
      .where('tenant_id', '=', tenantId).where('id', '=', replacementUnitId).executeTakeFirstOrThrow()
    expect(replacement).toMatchObject({
      value_type: 'structured',
      value_json: {
        type: 'structured',
        schema_id: 'working_note.v1',
        fields: {
          note: 'Read the binding brief before editing.',
          reason: 'It prevents scope drift.',
          judgment: 'working_method_only',
        },
      },
    })

    const replacementTarget = { ...target, unitId: replacementUnitId }
    const retractable = await service.prepare(replacementTarget)
    const retracted = await service.retract({
      ...replacementTarget,
      requestId: `working-note-retract-${randomUUID()}`,
      expectedHeadVersions: retractable.expected_head_versions,
    })
    expect(retracted).toMatchObject({ action: 'retract', state: 'completed' })
  })

  it('creates a pending scope-promotion proposal without mutating the head or overclaiming promotion', async () => {
    const operationId = randomUUID()
    const input = unitAction({
      action: 'promote_scope',
      unitId: promotionUnitId,
      headHash: promotionHeadHash,
      sourceRefId: alternateRefId,
      sourceHash: alternateHash,
    })

    const proposed = await adapter.apply(input, operationId)
    const retry = await adapter.apply(input, operationId)

    expect(proposed).toMatchObject({
      status: 'scope_promotion_candidate_pending_review',
      staleReadsBlocked: false,
      details: {
        lifecyclePending: true,
        reviewRequired: true,
        scopePromotionCompleted: false,
        canonicalBusinessWritePerformed: false,
      },
    })
    expect(retry.details).toMatchObject({ exactRetry: true, scopePromotionCompleted: false })
    const candidates = await governedCandidates(operationId, 'promote_scope')
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      candidate_status: 'pending',
      policy_state: 'review_required',
    })
    expect(candidates[0]!.evidence).toMatchObject({
      governed_operation_id: operationId,
      governed_action: 'promote_scope',
      proposed_scope: input.proposedScope,
      scope_promotion_completed: false,
    })
    expect(await proposedReviewCount(candidates[0]!.id)).toBe(1)
    expect(await unitTransitionCount(promotionUnitId, 'user_promote_scope')).toBe(0)
    await expect(head(promotionHeadHash)).resolves.toMatchObject({
      current_unit_id: promotionUnitId,
      current_assessment_id: promotionAssessmentId,
      exposure_state: 'active',
      head_version: '1',
    })
  })

  it('replays unchanged source selection and replaces the frozen compatibility record after source invalidation', async () => {
    const sourceA = randomUUID()
    const sourceB = randomUUID()
    const sourceObjectA = randomUUID()
    const sourceObjectB = randomUUID()
    const sourceHashA = 'd'.repeat(64)
    const sourceHashB = 'e'.repeat(64)
    const unitA = randomUUID()
    const unitB = randomUUID()
    const assessmentA = randomUUID()
    const assessmentB = randomUUID()
    const headHashA = randomUUID().replaceAll('-', '').repeat(2)
    const headHashB = randomUUID().replaceAll('-', '').repeat(2)
    const decisionId = randomUUID()
    await db
      .insertInto('object_ref')
      .values([
        objectRef(sourceA, sourceObjectA, sourceHashA),
        objectRef(sourceB, sourceObjectB, sourceHashB),
      ] as any)
      .execute()
    await sql`
      INSERT INTO public.atomic_unit_projection_writer_control (
        tenant_id, object_family, capability_id, capability_version, stage,
        decision_id, decision_revision, reason
      ) VALUES (
        ${tenantId}::uuid, 'contact', 'atomic-units.compatibility.contact', '1.0.0',
        'legacy_primary', ${decisionId}::uuid, 'au6-source-replay-test-v1',
        'Isolated source replay integration fixture'
      )
    `.execute(db)
    for (const stage of ['shadow', 'compatibility_primary', 'writer_freeze'] as const) {
      await sql`
        UPDATE public.atomic_unit_projection_writer_control
        SET stage = ${stage}, control_version = control_version + 1,
          decision_id = ${randomUUID()}::uuid,
          decision_revision = ${`au6-source-replay-${stage}`}, reason = ${`Isolated ${stage} fixture`}
        WHERE tenant_id = ${tenantId}::uuid AND object_family = 'contact'
      `.execute(db)
    }
    await seedUnit({
      unitId: unitA,
      assessmentId: assessmentA,
      objectRefId: sourceA,
      subjectRefId: targetRefId,
      primaryScopeRefId: targetRefId,
      sourceHash: sourceHashA,
      headHash: headHashA,
      hashSeed: '1',
      labelKey: 'person.attribute',
    })
    await seedUnit({
      unitId: unitB,
      assessmentId: assessmentB,
      objectRefId: sourceB,
      subjectRefId: targetRefId,
      primaryScopeRefId: targetRefId,
      sourceHash: sourceHashB,
      headHash: headHashB,
      hashSeed: '2',
      labelKey: 'person.biography_event',
      unitType: 'observation',
    })

    const args: CompatibilityShadowWriteArgs = {
      tenantId,
      contactId: targetObjectId,
      userId: actorUserId,
      apply: true,
      language: 'en',
      recordType: 'contact_rollup',
      objectFamily: 'contact',
      title: 'Source replay fixture',
      projectionContractVersion: '1.0.0',
      rendererVersion: '1.0.0',
    }
    const requests: unknown[] = []
    const run = async (connection: typeof db) => {
      const runtime = createAtomicUnitProductionProjectionRuntime(connection, {
        projectionHashKey: 'au6-source-replay-test-projection-key',
      })
      return runCompatibilityShadowWrite(
        {
          readContext: (input) => readContextFromDatabase(connection, input),
          runtime: () => ({
            ...runtime,
            projection: {
              materialize: (request) => {
                requests.push(request)
                return runtime.projection.materialize(request)
              },
            },
          }),
          write: () => undefined,
        },
        args
      )
    }
    const currentRecord = async (connection: typeof db) => {
      const row = await connection
        .selectFrom('ai_knowledge_record')
        .select(['id', 'metadata_json', 'supersedes_record_id', 'is_current'])
        .where('tenant_id', '=', tenantId)
        .where('record_type', '=', args.recordType)
        .where('primary_entity_type', '=', 'contact')
        .where('primary_entity_id', '=', targetObjectId)
        .where('is_current', '=', true)
        .where('invalidated_at', 'is', null)
        .executeTakeFirstOrThrow()
      return {
        ...row,
        metadata:
          typeof row.metadata_json === 'string'
            ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
            : (row.metadata_json as Record<string, unknown>),
      }
    }

    await db.connection().execute(async (connection) => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, false)`.execute(connection)
      try {
        const firstResult = await run(connection)
        expect(firstResult).toBe(0)
        const first = await currentRecord(connection)
        expect(new Set(first.metadata.included_unit_ids as string[])).toEqual(
          new Set([unitA, unitB])
        )

        const replayResult = await run(connection)
        expect(replayResult).toBe(0)
        const replay = await currentRecord(connection)
        expect(new Set(replay.metadata.included_unit_ids as string[])).toEqual(
          new Set(first.metadata.included_unit_ids as string[])
        )
        expect(replay.metadata.unit_set_hash).toBe(first.metadata.unit_set_hash)
        expect(requests).toHaveLength(2)
        expect(
          requests.every((request) => !(JSON.stringify(request) ?? '').includes('summary_long'))
        ).toBe(true)

        const store = new AtomicUnitStore(
          new KyselyAtomicUnitPersistenceAdapter(connection as never, {
            readSourcePolicy: async ({ db: handle, tenantId: tenant, source }) => {
              const result = await sql<{
                source_version: number
                source_hash: string
                deleted_at: Date | null
                no_ai_usage: boolean
              }>`
              SELECT source_version, source_hash, deleted_at, no_ai_usage FROM public.object_ref
              WHERE tenant_id = ${tenant}::uuid AND id = ${source.object.objectRefId}::uuid
            `.execute(handle as never)
              const row = result.rows[0]
              return row
                ? {
                    exists: true,
                    visible: row.deleted_at === null && !row.no_ai_usage,
                    noAiUsage: row.no_ai_usage,
                    deleted: row.deleted_at !== null,
                    sourceVersion: String(row.source_version),
                    sourceHash: row.source_hash.toLowerCase(),
                    policyVersion: 1,
                  }
                : undefined
            },
            readOriginFence: async () => undefined,
          })
        )
        const lifecycle = new AtomicUnitLifecycleService(
          store,
          new AtomicUnitLifecycleEvaluator({
            lineageAddressSetHash: async (_tenant, kind, entries) => ({
              value: stableHash(`source-replay-${kind}`, entries),
            }),
          })
        )
        await sql`UPDATE public.object_ref SET deleted_at = NOW()
        WHERE tenant_id = ${tenantId}::uuid AND id = ${sourceA}::uuid`.execute(connection)
        const invalidated = await lifecycle.invalidateSource({
          operationId: randomUUID(),
          tenantId,
          workspaceKey: WORKSPACE_KEY,
          source: { objectRefId: sourceA, objectType: 'contact', objectId: sourceObjectA },
          sourceVersion: '1',
          sourceHash: sourceHashA,
          policyVersion: 1,
          type: 'source_deleted',
          occurredAt: new Date(),
        })
        expect(invalidated).toMatchObject({ processed: 1, changed: 1, hasMore: false })

        const changedResult = await run(connection)
        expect(changedResult).toBe(0)
        const changed = await currentRecord(connection)
        expect(new Set(changed.metadata.included_unit_ids as string[])).toEqual(new Set([unitB]))
        expect(changed.metadata.unit_set_hash).not.toBe(replay.metadata.unit_set_hash)
        expect(changed.supersedes_record_id).toBe(replay.id)
        expect(changed.is_current).toBe(true)
        expect(requests).toHaveLength(3)
        expect(
          requests.every((request) => !(JSON.stringify(request) ?? '').includes('summary_long'))
        ).toBe(true)
        const superseded = await connection
          .selectFrom('ai_knowledge_record')
          .select(['supersedes_record_id', 'is_current'])
          .where('id', '=', replay.id)
          .executeTakeFirstOrThrow()
        expect(superseded).toEqual({
          supersedes_record_id: replay.supersedes_record_id,
          is_current: false,
        })
        const currentCount = await connection
          .selectFrom('ai_knowledge_record')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('tenant_id', '=', tenantId)
          .where('record_type', '=', args.recordType)
          .where('primary_entity_type', '=', 'contact')
          .where('primary_entity_id', '=', targetObjectId)
          .where('is_current', '=', true)
          .where('invalidated_at', 'is', null)
          .executeTakeFirstOrThrow()
        expect(Number(currentCount.count)).toBe(1)
      } finally {
        await sql`SELECT set_config('app.tenant_id', '', false)`.execute(connection)
      }
    })
  })
})

function objectRef(id: string, objectId: string, hash: string, scopedTenantId = tenantId) {
  return {
    id,
    tenant_id: scopedTenantId,
    workspace_id: null,
    object_type: 'contact',
    object_id: objectId,
    source_kind: 'system_created' as const,
    source_provider: null,
    source_external_id: null,
    source_account_id: null,
    owner_user_id: null,
    creator_user_id: null,
    active_hat_id: null,
    source_hash: hash,
    source_version: 1,
    visibility_scope: 'tenant',
    privacy_flags: {},
    no_ai_usage: false,
    ai_enrichment_state: 'completed' as const,
    deleted_at: null,
  }
}

async function seedUnit(input: {
  readonly unitId: string
  readonly assessmentId: string
  readonly objectRefId: string
  readonly subjectRefId?: string
  readonly primaryScopeRefId?: string
  readonly tenantId?: string
  readonly db?: Kysely<Database>
  readonly sourceHash: string
  readonly headHash: string
  readonly hashSeed: string
  readonly relationship?: boolean
  readonly labelKey?: string
  readonly unitType?: 'fact' | 'observation' | 'preference'
  readonly preference?: {
    readonly dimension: 'communication'
    readonly text: string
    readonly validFrom: Date
    readonly validUntil: Date
  }
  readonly workingNote?: {
    readonly note: string
    readonly reason: string
  }
  readonly headlessSourceQuote?: string
  readonly statementV3?: string
}) {
  const unitTenantId = input.tenantId ?? tenantId
  const seedDb = input.db ?? db
  const activationOperationId = randomUUID()
  const labelKey = input.relationship
    ? 'contact.responsible_for'
    : (input.labelKey ?? 'contact.role')
  const subjectRefId = input.subjectRefId ?? input.objectRefId
  const primaryScopeRefId = input.primaryScopeRefId ?? input.objectRefId
  const valueType = input.relationship || input.preference || input.workingNote || input.headlessSourceQuote ? 'structured' : 'string'
  const value = input.relationship
    ? {
        type: 'structured',
        schema_id: 'relationship.v1',
        fields: {
          target: {
            tenant_id: unitTenantId,
            object_type: 'contact',
            object_id: targetObjectId,
          },
          relation_type: 'responsible_for',
        },
      }
    : input.preference
      ? {
          type: 'structured',
          schema_id: 'preference.v1',
          fields: {
            dimension: input.preference.dimension,
            preference: input.preference.text,
          },
        }
    : input.workingNote
      ? {
          type: 'structured',
          schema_id: 'working_note.v1',
          fields: { ...input.workingNote, judgment: 'working_method_only' },
        }
      : input.headlessSourceQuote
        ? { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: input.headlessSourceQuote } }
        : { type: 'string', value: input.statementV3 ?? 'Original role' }
  const qualifiers = input.relationship
    ? {
        schema_id: 'relationship.v1',
        schema_version: 1,
        fields: { role: 'responsible_party', direction: 'directed' },
      }
    : input.preference
      ? {
          schema_id: 'preference.v1',
          schema_version: 1,
          fields: { dimension: input.preference.dimension },
        }
    : { schema_id: input.statementV3 ? 'statement.v1' : 'empty.v1', schema_version: 1, fields: {} }
  const policySnapshot = input.relationship ? { policy_version: 1, no_ai_usage: false } : {}
  await seedDb.transaction().execute(async (transaction) => {
    await sql`
      INSERT INTO public.atomic_unit (
        id, tenant_id, workspace_key, subject_object_ref_id, primary_scope_object_ref_id,
        unit_type, label_key, label_schema_version, value_type, value_json,
        qualifier_schema_version, qualifiers_json, observed_at, valid_from, valid_until,
        semantic_fingerprint,
        canonical_meaning_hash, fingerprint_contract_version, creation_origin_kind,
        creation_origin_ref, creation_operation_id, sensitivity, retention_class
      ) VALUES (
        ${input.unitId}::uuid, ${unitTenantId}::uuid, ${WORKSPACE_KEY}::uuid,
        ${subjectRefId}::uuid, ${primaryScopeRefId}::uuid,
        ${input.relationship ? 'relationship' : (input.unitType ?? 'fact')}, ${labelKey}, ${input.statementV3 ? 3 : 1},
        ${valueType}, ${JSON.stringify(value)}::jsonb,
        1, ${JSON.stringify(qualifiers)}::jsonb,
        NOW() - INTERVAL '1 second', ${input.preference?.validFrom ?? null},
        ${input.preference?.validUntil ?? null}, decode(${input.hashSeed.repeat(64)}, 'hex'),
        decode(${nextHex(input.hashSeed).repeat(64)}, 'hex'), 1, 'canonical_source',
        ${randomUUID()}::uuid, ${randomUUID()}::uuid, 'internal', 'object_project'
      )
    `.execute(transaction)
    await sql`
      INSERT INTO public.atomic_unit_derivation_source (
        tenant_id, workspace_key, unit_id, source_object_ref_id, source_version,
        source_hash, canonical_address_hash, consumption_role, observed_at,
        policy_snapshot_json, sensitivity, origin_operation_id
      ) VALUES (
        ${unitTenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.unitId}::uuid,
        ${input.objectRefId}::uuid, '1', decode(${input.sourceHash}, 'hex'),
        decode(${nextHex(nextHex(input.hashSeed)).repeat(64)}, 'hex'), 'canonical_snapshot',
        NOW() - INTERVAL '1 second', ${JSON.stringify(policySnapshot)}::jsonb,
        'internal', ${randomUUID()}::uuid
      )
    `.execute(transaction)
    await sql`
      INSERT INTO public.atomic_unit_assessment (
        id, tenant_id, workspace_key, unit_id, support_state, confirmation_state,
        resolved_authority_class, confidence_kind, limitations_json, source_set_hash,
        evidence_set_hash, authority_policy_version, label_policy_version,
        assessor_kind, assessor_version, assessment_operation_id
      ) VALUES (
        ${input.assessmentId}::uuid, ${unitTenantId}::uuid, ${WORKSPACE_KEY}::uuid,
        ${input.unitId}::uuid, 'supported', 'system_confirmed', 'canonical_source',
        'deterministic', '{}'::jsonb, decode(${'1'.repeat(64)}, 'hex'),
        decode(${'2'.repeat(64)}, 'hex'), 'authority-v1', 'label-v1',
        'au7_h6_fixture', '1', ${randomUUID()}::uuid
      )
    `.execute(transaction)
    await sql`
      INSERT INTO public.atomic_unit_transition (
        tenant_id, workspace_key, unit_id, unit_sequence, previous_state, next_state,
        transition_type, reason_code, actor_type, affected_head_key, prior_head_unit_id,
        new_head_unit_id, prior_head_assessment_id, new_head_assessment_id,
        prior_head_exposure_state, new_head_exposure_state, expected_head_version,
        resulting_head_version, transition_operation_id, effective_at
      ) VALUES (
        ${unitTenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${input.unitId}::uuid, 1,
        ${input.headlessSourceQuote ? null : 'inactive'}, ${input.headlessSourceQuote ? 'inactive' : 'active'},
        ${input.headlessSourceQuote ? 'created' : 'activated'}, 'AU7_H6_FIXTURE', 'deterministic_materializer',
        ${input.headlessSourceQuote ? null : sql`decode(${input.headHash}, 'hex')`}, NULL,
        ${input.headlessSourceQuote ? null : input.unitId}::uuid, NULL,
        ${input.headlessSourceQuote ? null : input.assessmentId}::uuid, NULL,
        ${input.headlessSourceQuote ? null : 'active'},
        ${input.headlessSourceQuote ? null : 0}, ${input.headlessSourceQuote ? null : 1},
        ${activationOperationId}::uuid, NOW()
      )
    `.execute(transaction)
    if (input.headlessSourceQuote) return
    await sql`
      INSERT INTO public.atomic_unit_head (
        tenant_id, workspace_key, subject_object_ref_id, primary_scope_object_ref_id,
        label_key, label_semantic_major_version, cardinality_key, head_key_hash,
        current_unit_id, current_assessment_id, exposure_state, head_version,
        winning_operation_id
      ) VALUES (
        ${unitTenantId}::uuid, ${WORKSPACE_KEY}::uuid, ${subjectRefId}::uuid,
        ${primaryScopeRefId}::uuid, ${labelKey}, ${input.statementV3 ? 3 : 1}, 'singleton',
        decode(${input.headHash}, 'hex'), ${input.unitId}::uuid,
        ${input.assessmentId}::uuid, 'active', 1, ${activationOperationId}::uuid
      )
    `.execute(transaction)
  })
}

function policyRevision(objectRefId: string, hash: string): string {
  return stableHash('atomic-unit-governed-policy-fence-v1', [
    {
      source_object_ref_id: objectRefId,
      source_version: '1',
      source_hash: hash,
      current_source_version: 1,
      current_source_hash: hash,
      deleted: false,
      no_ai_usage: false,
      policy_snapshot_json: {},
    },
  ])
}

function nextHex(value: string): string {
  return ((Number.parseInt(value, 16) + 1) % 16).toString(16)
}

async function canonicalReviewCount(
  kind: 'relation' | 'memory',
  candidateId: string,
  action: 'accepted' | 'rejected'
): Promise<number> {
  const result = await db
    .selectFrom('prepared_candidate_review_event')
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('candidate_kind', '=', kind)
    .where('candidate_id', '=', candidateId)
    .where('action', '=', action)
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

async function proposedReviewCount(candidateId: string): Promise<number> {
  const result = await db
    .selectFrom('prepared_candidate_review_event')
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('candidate_kind', '=', 'memory')
    .where('candidate_id', '=', candidateId)
    .where('action', '=', 'proposed')
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

async function proposedReviewEventId(
  kind: 'relation' | 'memory',
  candidateId: string
): Promise<string> {
  const event = await db
    .selectFrom('prepared_candidate_review_event')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('candidate_kind', '=', kind)
    .where('candidate_id', '=', candidateId)
    .where('action', '=', 'proposed')
    .executeTakeFirstOrThrow()
  return event.id
}

async function promotionJobCount(kind: 'relation' | 'memory', candidateId: string) {
  const result = await db
    .selectFrom('memory_firewall_job')
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('candidate_kind', '=', kind)
    .where('candidate_id', '=', candidateId)
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

async function relationshipCount() {
  const result = await db
    .selectFrom('object_relationship')
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

function governedCandidates(operationId: string, action: 'correct' | 'promote_scope') {
  return sql<Database['prepared_memory_candidate']>`
    SELECT * FROM public.prepared_memory_candidate
    WHERE tenant_id = ${tenantId}::uuid
      AND evidence ->> 'governed_operation_id' = ${operationId}
      AND evidence ->> 'governed_action' = ${action}
    ORDER BY created_at ASC, id ASC
  `
    .execute(db)
    .then((result) => result.rows)
}

async function unitTransitionCount(unitId: string, transitionType: string) {
  const result = await db
    .selectFrom('atomic_unit_transition')
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('tenant_id', '=', tenantId)
    .where('workspace_key', '=', WORKSPACE_KEY)
    .where('unit_id', '=', unitId)
    .where('transition_type', '=', transitionType)
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

async function headCountForUnit(unitId: string) {
  const result = await db.selectFrom('atomic_unit_head')
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('tenant_id', '=', tenantId).where('workspace_key', '=', WORKSPACE_KEY)
    .where('current_unit_id', '=', unitId).executeTakeFirstOrThrow()
  return Number(result.count)
}

function latestLifecycle(unitId: string) {
  return db.selectFrom('atomic_unit_transition')
    .select(['next_state', 'superseding_unit_id'])
    .where('tenant_id', '=', tenantId).where('workspace_key', '=', WORKSPACE_KEY)
    .where('unit_id', '=', unitId).where('affected_head_key', 'is', null)
    .orderBy('unit_sequence', 'desc').executeTakeFirstOrThrow()
}

function head(headHash: string) {
  return sql<{
    readonly current_unit_id: string | null
    readonly current_assessment_id: string | null
    readonly contradiction_group_id: string | null
    readonly exposure_state: string
    readonly head_version: string
  }>`
    SELECT current_unit_id, current_assessment_id, contradiction_group_id, exposure_state,
      head_version::text AS head_version
    FROM public.atomic_unit_head
    WHERE tenant_id = ${tenantId}::uuid AND workspace_key = ${WORKSPACE_KEY}::uuid
      AND head_key_hash = decode(${headHash}, 'hex')
  `
    .execute(db)
    .then((result) => result.rows[0])
}

async function controlRow(db: Kysely<Database>, scopedTenantId: string, objectFamily: string) {
  const result = await sql<Record<string, unknown>>`
    SELECT *, control_version::int AS control_version_number
    FROM public.atomic_unit_projection_writer_control
    WHERE tenant_id = ${scopedTenantId}::uuid AND object_family = ${objectFamily}
  `.execute(db)
  return result.rows[0] ?? null
}

function recordRows(db: Kysely<Database>, scopedTenantId: string, primaryEntityId: string) {
  return db
    .selectFrom('ai_knowledge_record')
    .selectAll()
    .where('tenant_id', '=', scopedTenantId)
    .where('record_type', '=', 'contact_rollup')
    .where('primary_entity_type', '=', 'contact')
    .where('primary_entity_id', '=', primaryEntityId)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute()
}

function recordById(db: Kysely<Database>, scopedTenantId: string, id: string) {
  return db
    .selectFrom('ai_knowledge_record')
    .selectAll()
    .where('tenant_id', '=', scopedTenantId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
}

function consumerPayload<T extends Database['ai_knowledge_record']>(row: T) {
  return {
    record_type: row.record_type,
    generation_mode: row.generation_mode,
    primary_entity_type: row.primary_entity_type,
    primary_entity_id: row.primary_entity_id,
    title: row.title,
    summary_short: row.summary_short,
    summary_long: row.summary_long,
    status_text: row.status_text,
    facts_json: row.facts_json,
    decisions_json: row.decisions_json,
    action_items_json: row.action_items_json,
    risks_json: row.risks_json,
    opportunities_json: row.opportunities_json,
    entity_refs_json: row.entity_refs_json,
    metadata_json: row.metadata_json,
    time_range_start: row.time_range_start,
    time_range_end: row.time_range_end,
    language: row.language,
    signal_strength: row.signal_strength,
    confidence_score: row.confidence_score,
    freshness_score: row.freshness_score,
    importance_score: row.importance_score,
    source_count: row.source_count,
    generation_model_provider: row.generation_model_provider,
    generation_model_name: row.generation_model_name,
    generation_model_version: row.generation_model_version,
    generation_prompt_version: row.generation_prompt_version,
    refresh_after: row.refresh_after,
    stale_after: row.stale_after,
  }
}
