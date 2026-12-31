import { readKnowledge } from '../db/repositories/knowledgeRead'
import { sql, type Kysely } from 'kysely'

import { closeDatabase, getDatabase, suppressDatabaseQueryLog, type Database } from '../config/database'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { mailboxReadSourcePredicate } from '../services/MailboxReadAccess'
import { createSemanticSourceAdmissionService } from '../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { createAtomicUnitFingerprintRuntime } from '../services/atomic-units/AtomicUnitRuntimeFactory'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  TENANT_WORKSPACE_KEY,
  canonicalJson,
  stableOperationId,
  type AtomicUnitEvidenceAddress,
  type AtomicUnitRecord,
  type AtomicUnitSourceAddress,
  type SourcePolicySnapshot,
} from '../services/atomic-units/AtomicUnitStore'
import { EvidenceLocatorSchema, type AssertionMeaning } from '../services/atomic-units/AtomicUnitTypes'

// Owner E10 B, package 2 item 0.9. One immutable assertion, not a migration or a bulk repair.
const TENANT = '00000000-0000-4000-8000-000000000001'
const PRIOR = '6a8b876a-3700-5522-abee-42ff87a22e64'
const SOURCE_REF = 'ea7382fc-9728-48fa-82e9-7ccefae4180d'
const MESSAGE = '3ad3e322-689b-4982-90c4-0b4687db4e0f'
const EXPECTED_SOURCE_VERSION = '2'
const OPERATION = stableOperationId('email-credential-source-reference-e10-b-v1', { tenant: TENANT, unit: PRIOR })
const REPLACEMENT = stableOperationId('atomic-unit-row-v1', OPERATION)
const REASON = 'OWNER_E10_B_SOURCE_MAIL_REFERENCE'
const QUALIFIERS = { schema_id: 'empty.v1' as const, schema_version: 1 as const, fields: {} }

function requireCondition(condition: unknown): asserts condition {
  if (!condition) throw new Error('CREDENTIAL_REFERENCE_PRECONDITION_FAILED')
}

function hex(value: Buffer | string): string {
  const result = Buffer.isBuffer(value) ? value.toString('hex') : value
  requireCondition(/^[a-f0-9]{64}$/.test(result))
  return result
}

function makeAdapter(db: Kysely<Database>) {
  const admission = createSemanticSourceAdmissionService(db)
  return new KyselyAtomicUnitPersistenceAdapter(
    db as unknown as ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0],
    {
      async readSourcePolicy({ tenantId, source }): Promise<SourcePolicySnapshot | undefined> {
        const result = await admission.read({ tenantId, objectRefId: source.object.objectRefId })
        return result ? {
          exists: true, visible: result.admitted, deleted: result.object.deleted,
          noAiUsage: result.object.noAiUsage, sourceVersion: result.object.sourceVersion,
          sourceHash: result.object.sourceHash, policyVersion: source.policyVersion,
        } : undefined
      },
      readOriginFence: async () => undefined,
    }
  )
}

async function replace(db: Kysely<Database>, actor: string, apply: boolean) {
  return db.transaction().setIsolationLevel('serializable').execute(async (dbTransaction) => {
    // Dry-run is a PostgreSQL read-only transaction, including every adapter/fingerprint read.
    if (!apply) await sql`SET TRANSACTION READ ONLY`.execute(dbTransaction)
    if (apply) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${OPERATION}, 0))`.execute(dbTransaction)
      // Same target lock as AU7. Immutable unit rows intentionally grant no UPDATE,
      // so SELECT FOR UPDATE is not permitted; SERIALIZABLE plus sequence fences close races.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${TENANT}:unit:${PRIOR}`}, 0))`.execute(dbTransaction)
    }
    const adapter = makeAdapter(dbTransaction)
    const store = new AtomicUnitStore(adapter)
    return store.transaction(async (transaction) => {
      const old = await transaction.getUnit(PRIOR)
      requireCondition(old && old.tenantId === TENANT && old.workspaceKey === TENANT_WORKSPACE_KEY &&
        old.labelKey === 'email.confirmed_decision' && old.unitType === 'decision' &&
        old.valueType === 'structured' && !old.valueObjectRef && old.qualifierSchemaVersion === 1 &&
        old.primaryScope.objectType === 'email_message' && old.primaryScope.objectRefId === SOURCE_REF && old.primaryScope.objectId === MESSAGE)
      let messageQuery = dbTransaction.selectFrom('email_message as em')
        .innerJoin('object_ref as ref', (join) => join.onRef('ref.tenant_id', '=', 'em.tenant_id')
          .onRef('ref.object_id', '=', 'em.id').on('ref.object_type', '=', 'email_message'))
        .innerJoin('integration_account as account', (join) => join.onRef('account.tenant_id', '=', 'em.tenant_id')
          .onRef('account.user_id', '=', 'em.user_id').onRef('account.id', '=', 'em.source_account_id'))
        .select(['em.id', 'em.user_id', 'em.received_at', 'em.sent_at', 'em.ingested_at',
          'ref.id as ref_id', 'ref.source_version', 'ref.source_hash', 'ref.visibility_scope'])
        .where('em.tenant_id', '=', TENANT).where('em.id', '=', MESSAGE).where('em.user_id', '=', actor)
        .where('em.deleted_at', 'is', null).where('ref.id', '=', SOURCE_REF)
        .whereRef('ref.owner_user_id', '=', 'em.user_id').whereRef('ref.source_account_id', '=', 'em.source_account_id')
        .where('ref.deleted_at', 'is', null).where('ref.no_ai_usage', '=', false)
        .where(mailboxReadSourcePredicate({ tenantId: 'em.tenant_id', ownerUserId: 'em.user_id', sourceAccountId: 'em.source_account_id' }, actor, false))
      if (apply) messageQuery = messageQuery.forShare(['em', 'ref', 'account'])
      const message = await messageQuery.executeTakeFirst()
      requireCondition(message && String(message.source_version) === EXPECTED_SOURCE_VERSION)
      const admission = await createSemanticSourceAdmissionService(dbTransaction).read({ tenantId: TENANT, objectRefId: SOURCE_REF })
      requireCondition(admission?.admitted && !admission.object.deleted && !admission.object.noAiUsage &&
        admission.object.sourceVersion === EXPECTED_SOURCE_VERSION && admission.object.sourceHash === message.source_hash)
      const sourceDate = message.sent_at || message.received_at || message.ingested_at
      requireCondition(sourceDate)
      // No old summary, subject, credential value, qualifier or arbitrary metadata is copied.
      const value = { type: 'structured' as const, schema_id: 'decision.v1' as const, fields: {
        summary: `Zugangsdaten für Brevo stehen in der Quell-Mail vom ${new Date(sourceDate).toISOString().slice(0, 10)}. Bei Bedarf die Original-Mail lesen.`,
        target: { tenant_id: TENANT, object_type: 'email_message' as const, object_id: MESSAGE },
      } }
      const current = await transaction.getLatestTransition(PRIOR)
      const existing = await transaction.getUnit(REPLACEMENT)
      if (existing) {
        const replacementLineage = await transaction.listUnitLineage(REPLACEMENT)
        const replacementState = await transaction.getLatestTransition(REPLACEMENT)
        const link = await readKnowledge('transition').select(dbTransaction).select('id')
          .where('tenant_id', '=', TENANT).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
          .where('unit_id', '=', PRIOR).where('superseding_unit_id', '=', REPLACEMENT)
          .where('next_state', '=', 'invalidated').where('reason_code', '=', REASON).executeTakeFirst()
        requireCondition(link && current?.nextState === 'invalidated' && current.sequence === 2 &&
          existing.tenantId === TENANT && existing.workspaceKey === old.workspaceKey &&
          existing.creationOperationId === OPERATION && existing.primaryScope.objectRefId === SOURCE_REF &&
          canonicalJson(existing.value) === canonicalJson(value) &&
          canonicalJson(existing.qualifiers) === canonicalJson(QUALIFIERS) &&
          replacementState?.sequence === 1 && replacementState.nextState === 'inactive' &&
          replacementLineage.length === 2 && replacementLineage.some((entry) => entry.kind === 'derivation') &&
          replacementLineage.some((entry) => entry.kind === 'evidence') &&
          replacementLineage.every((entry) => entry.objectRefId === SOURCE_REF && entry.sourceVersion === EXPECTED_SOURCE_VERSION && entry.sourceHash === message.source_hash) &&
          await transaction.getLatestAssessment(REPLACEMENT))
        return report(apply ? 'already_applied' : 'dry_run_already_applied')
      }
      requireCondition(current?.nextState === 'inactive' && current.sequence === 1 &&
        (await transaction.listHeadsForUnit(PRIOR)).length === 0)
      const assessment = await transaction.getLatestAssessment(PRIOR)
      requireCondition(assessment && assessment.supportState === 'supported')
      const sources = await readKnowledge('source').select(dbTransaction).selectAll()
        .where('tenant_id', '=', TENANT).where('workspace_key', '=', old.workspaceKey).where('unit_id', '=', PRIOR).execute()
      const evidence = await readKnowledge('evidence').select(dbTransaction).selectAll()
        .where('tenant_id', '=', TENANT).where('workspace_key', '=', old.workspaceKey).where('unit_id', '=', PRIOR).execute()
      requireCondition(sources.length === 1 && evidence.length === 1)
      const source = sources[0]!
      const proof = evidence[0]!
      requireCondition(source.source_object_ref_id === SOURCE_REF && proof.evidence_object_ref_id === SOURCE_REF &&
        source.source_version === EXPECTED_SOURCE_VERSION && proof.source_version === EXPECTED_SOURCE_VERSION &&
        hex(source.source_hash) === message.source_hash && hex(proof.source_hash) === message.source_hash &&
        !proof.locator_ciphertext && old.sensitivity === 'internal')
      const locator = EvidenceLocatorSchema.safeParse(proof.locator_json)
      requireCondition(locator.success && locator.data.type === 'text_span')
      const policySnapshot = { policy_version: Number(source.policy_snapshot_json.policy_version || 0), no_ai_usage: false }
      const sourceAddress: AtomicUnitSourceAddress = {
        object: old.primaryScope, sourceVersion: EXPECTED_SOURCE_VERSION, sourceHash: hex(source.source_hash),
        addressHash: hex(source.canonical_address_hash), role: source.consumption_role,
        policyVersion: policySnapshot.policy_version, policySnapshot, noAiUsage: false,
        sensitivity: source.sensitivity, observedAt: source.observed_at,
      }
      const evidenceAddress: AtomicUnitEvidenceAddress = {
        ...sourceAddress, sourceHash: hex(proof.source_hash), addressHash: hex(proof.canonical_address_hash),
        role: proof.evidence_role, sensitivity: proof.sensitivity, observedAt: proof.observed_at,
        locatorType: proof.locator_type, locator: locator.data, visibilityScope: proof.visibility_scope, trustTier: proof.trust_tier,
      }
      const fingerprints = createAtomicUnitFingerprintRuntime(dbTransaction).fingerprints
      const meaning: AssertionMeaning = {
        subject: { tenant_id: TENANT, object_type: old.subject.objectType, object_id: old.subject.objectId },
        label: { key: old.labelKey, version: old.labelSchemaVersion }, unit_type: 'decision',
        value, qualifiers: QUALIFIERS, observed_at: old.observedAt.toISOString(),
      }
      const primary = { class: 'message' as const, ref: value.fields.target }
      const [semantic, canonical] = await Promise.all([
        fingerprints.semanticFingerprint({ tenantId: TENANT, workspaceKey: old.workspaceKey, primaryScope: primary, meaning }),
        fingerprints.canonicalMeaningHash({ tenantId: TENANT, workspaceKey: old.workspaceKey, meaning, scopes: { primary, additional: [] } }),
      ])
      const now = new Date()
      const replacement: AtomicUnitRecord = {
        ...old, id: REPLACEMENT, value, qualifiers: QUALIFIERS,
        semanticFingerprint: semantic.value, canonicalMeaningHash: canonical.value,
        originKind: 'user', originRef: actor, creationOperationId: OPERATION, createdAt: now,
      }
      if (!apply) return report('dry_run_ready')
      requireCondition(await transaction.insertUnit(replacement) === 'inserted')
      await transaction.appendDerivation({ tenantId: TENANT, workspaceKey: old.workspaceKey, unitId: REPLACEMENT, source: sourceAddress, operationId: OPERATION, createdAt: now })
      await transaction.appendEvidence({ tenantId: TENANT, workspaceKey: old.workspaceKey, unitId: REPLACEMENT, evidence: evidenceAddress, operationId: OPERATION, createdAt: now })
      await transaction.appendAssessment({
        ...assessment, id: stableOperationId('credential-reference-assessment-v1', OPERATION), unitId: REPLACEMENT,
        limitations: ['CREDENTIAL_VALUES_REMAIN_IN_SOURCE_MAIL'], confirmationState: 'user_confirmed',
        assessorKind: 'owner_authorized_source_reference', assessorVersion: '1',
        operationId: stableOperationId('credential-reference-assessment-operation-v1', OPERATION), createdAt: now,
      })
      await transaction.appendTransition({
        id: stableOperationId('credential-reference-created-v1', OPERATION), tenantId: TENANT,
        workspaceKey: old.workspaceKey, unitId: REPLACEMENT, sequence: 1, nextState: 'inactive',
        transitionType: 'created', reasonCode: REASON, actorType: 'human_user',
        operationId: stableOperationId('credential-reference-created-operation-v1', OPERATION), createdAt: now,
      })
      // Historical-event units intentionally have no head. Retire the copied assertion via
      // the legal inactive -> invalidated transition; supersedingUnitId preserves replacement lineage.
      await transaction.appendTransition({
        id: stableOperationId('credential-reference-retired-v1', OPERATION), tenantId: TENANT,
        workspaceKey: old.workspaceKey, unitId: PRIOR, sequence: 2, previousState: 'inactive', nextState: 'invalidated',
        supersedingUnitId: REPLACEMENT, transitionType: 'user_correct', reasonCode: REASON, actorType: 'human_user',
        operationId: stableOperationId('credential-reference-retired-operation-v1', OPERATION), createdAt: now,
      })
      const finalAdmission = await createSemanticSourceAdmissionService(dbTransaction).read({ tenantId: TENANT, objectRefId: SOURCE_REF })
      requireCondition(finalAdmission?.admitted && !finalAdmission.object.deleted && !finalAdmission.object.noAiUsage &&
        finalAdmission.object.sourceVersion === admission.object.sourceVersion &&
        finalAdmission.object.sourceHash === admission.object.sourceHash &&
        finalAdmission.policyRevision === admission.policyRevision && finalAdmission.policyHash === admission.policyHash)
      return report('applied')
    })
  })
}

function report(status: string) {
  return { schema: 'sara.email-credential-reference-replacement.v1', status, tenant_id: TENANT,
    prior_unit_id: PRIOR, replacement_unit_id: REPLACEMENT, operation_id: OPERATION,
    source_message_id: MESSAGE, source_object_ref_id: SOURCE_REF, source_version: EXPECTED_SOURCE_VERSION,
    old_value_rewritten: false, history_preserved: true, credential_values_in_report: false }
}

async function main() {
  const args = process.argv.slice(2)
  const actorIndex = args.indexOf('--actor')
  const actor = actorIndex >= 0 ? args[actorIndex + 1] : undefined
  requireCondition(actor && /^[a-f0-9-]{36}$/i.test(actor) &&
    args.filter((arg) => arg === '--actor').length === 1 &&
    args.every((arg, index) => arg === '--apply' || arg === '--actor' || index === actorIndex + 1))
  requireCondition(getCapturedRuntimeEnvironment() === 'demo')
  suppressDatabaseQueryLog()
  // This fixture is the local isolated Demo DB, never App/Dev. Verify target without logging its URL.
  const { loadEnv } = await import('../config/env-loader')
  const target = new URL(loadEnv().DATABASE_URL)
  requireCondition(['127.0.0.1', 'localhost'].includes(target.hostname) && target.port === '55322' && target.pathname === '/postgres')
  const db = getDatabase()
  try {
    const result = await runWithDatabaseTenantContext({ tenantId: TENANT, userId: actor, isPlatformAdmin: false },
      () => replace(db, actor, args.includes('--apply')))
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } finally {
    await closeDatabase()
  }
}

main().catch(() => {
  // PostgreSQL/codec errors can carry row payloads. Never print the error, stack or parameters.
  process.stderr.write('CREDENTIAL_REFERENCE_REPLACEMENT_FAILED (details suppressed)\n')
  process.exitCode = 1
})
