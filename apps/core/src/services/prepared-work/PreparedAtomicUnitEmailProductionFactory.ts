import { AtomicUnitObjectLinkStore } from '../atomic-units/AtomicUnitObjectLinkStore'
import { KyselyEmailAtomicUnitLinkPlanLoader } from './KyselyEmailAtomicUnitLinkPlanLoader'
import { EmailAssessmentInfoBridge } from './EmailAssessmentInfoBridge'
import { semanticSourceInfrastructureCode } from '../semantic-memory/admission/SemanticSourceFailure'
import { createProductionEmailSemanticSourceAdmissionTrigger } from '../atomic-units/EmailSemanticSourceProductionFactory'
import { protectEmailExtractionLimitations } from './EmailExtractionLimitations'
import { ContactMailEnrichmentService, refreshEnrichedContacts, type ContactMailCanonicalFillPort } from '../atomic-units/ContactMailEnrichmentService'
import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { contactService } from '../ContactService'
import { ObjectIdentityResolverService } from '../memory/ObjectIdentityResolverService'
import { EmailContactAttributionService } from '../semantic-memory/sources/EmailContactAttributionService'
import { GovernedEmailAtomicUnitRuntime } from './GovernedEmailAtomicUnitRuntime'
import { DeterministicEmailAttachmentExtractor } from './DeterministicEmailAttachmentExtractor'
import {
  createProductionEmailAtomicUnitSemanticExtractorDependencies,
  EmailAtomicUnitSemanticExtractor,
} from './EmailAtomicUnitSemanticExtractor'
import { KyselyPreparedAtomicUnitEmailExecutionRepository, recordEmailCompletionFenceRejection } from './KyselyPreparedAtomicUnitEmailExecutionRepository'
import { enqueueCommittedAtomicUnitRepresentations } from './PreparedRetrievalPipelineService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import {
  createChatAtomicUnitSubjectResolverDependencies,
  resolveChatAtomicUnitSubject,
} from './PreparedAtomicUnitChatMaterializationPipelineService'
import { KyselyPreparedAtomicUnitEmailSourceRepository } from './KyselyPreparedAtomicUnitEmailSourceRepository'
import {
  PreparedAtomicUnitEmailMaterializationPipelineService,
  sameGenerationFence,
  type EmailAtomicUnitExtractorPort,
  type PreparedAtomicUnitEmailMaterializationDependencies,
  type PreparedAtomicUnitEmailMaterializationLease,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

export const unavailableProductionEmailAtomicUnitExtractor: EmailAtomicUnitExtractorPort =
  Object.freeze({
    async preflight() {
      return {
        available: false as const,
        code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE' as const,
      }
    },
    async extract() {
      throw new Error('EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE')
    },
  })

/** Production composition is still default-off: exact governed materializer rollout is mandatory. */
export function createPreparedAtomicUnitEmailProductionPipeline(
  db: Kysely<Database>,
  contactWriter: ContactMailCanonicalFillPort = contactService
) {
  const extractor = new EmailAtomicUnitSemanticExtractor(
    createProductionEmailAtomicUnitSemanticExtractorDependencies(db, {
      attachment: new DeterministicEmailAttachmentExtractor(),
    })
  )
  return compose(db, extractor, contactWriter)
}

/**
 * Positive-path injection is deliberately test-only and accepts a deterministic extractor port,
 * not a provider, model, workload key, catalog, or resolver.
 */
export function createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
  db: Kysely<Database>,
  deterministicExtractor: EmailAtomicUnitExtractorPort,
  contactWriter?: ContactMailCanonicalFillPort
) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('EMAIL_DETERMINISTIC_EXTRACTOR_INJECTION_TEST_ONLY')
  }
  return compose(db, deterministicExtractor, contactWriter)
}

function compose(db: Kysely<Database>, extractor: EmailAtomicUnitExtractorPort,
  contactWriter?: ContactMailCanonicalFillPort) {
  return new PreparedAtomicUnitEmailMaterializationPipelineService(
    compositionDependencies(db, extractor, contactWriter)
  )
}

function compositionDependencies(
  db: Kysely<Database>,
  extractor: EmailAtomicUnitExtractorPort,
  contactWriter?: ContactMailCanonicalFillPort,
  afterCommit?: (work: () => Promise<void>) => void
): PreparedAtomicUnitEmailMaterializationDependencies {
  const sources = new KyselyPreparedAtomicUnitEmailSourceRepository(db)
  const governed = new GovernedEmailAtomicUnitRuntime(db)
  return {
    atomicMaterialization: db.isTransaction,
    protectUnsupportedStatements: (claim, statements) => protectEmailExtractionLimitations({
      tenantId: claim.tenantId, workspaceKey: claim.sourceGeneration.workspaceKey, preparedJobId: claim.preparedJobId,
    }, statements),
    ...(contactWriter ? {contactEnrichment: new ContactMailEnrichmentService(db, contactWriter)} : {}),
    ...(!db.isTransaction
      ? {
          materializationTransaction: (
            run: Parameters<
              NonNullable<
                PreparedAtomicUnitEmailMaterializationDependencies['materializationTransaction']
              >
            >[0],
            scope: PreparedAtomicUnitEmailMaterializationLease
          ) => {
            let committedAssessmentEffects: Array<() => Promise<void>> = []
            return (async () => {
              // Extraction already completed outside this transaction. Retry the complete
              // rolled-back write, preserving its claim/source/lease fences and provider result.
              for (let attempt = 0; ; attempt += 1) {
                try {
                  committedAssessmentEffects = []
                  return await db
                    .transaction()
                    .setIsolationLevel('serializable')
                    .execute(async (transaction) => {
                      await new KyselyPreparedAtomicUnitEmailExecutionRepository(transaction)
                        .fenceMaterialization(scope)
                      return run(compositionDependencies(transaction, extractor, contactWriter, work => committedAssessmentEffects.push(work)))
                    })
                } catch (error) {
                  if (!isRetryableMaterializationConflict(error)) {
                    // Outside the rolled-back candidate transaction; diagnostic only, guarded
                    // by the exact live lease. No semantic write or settlement is authorized.
                    if (error instanceof Error &&
                        error.message === 'PREPARED_ATOMIC_UNIT_EMAIL_COMPLETION_FENCE_REJECTED') {
                      await recordEmailCompletionFenceRejection(db, scope)
                    }
                    throw error
                  }
                  let liveLease: boolean | null = null
                  try {
                    const lease = await db.selectFrom('prepared_job').select('id')
                      .where('tenant_id', '=', scope.tenantId).where('id', '=', scope.preparedJobId)
                      .where('status', '=', 'running').where('lease_owner', '=', scope.workerId)
                      .where('lease_generation', '=', String(scope.leaseGeneration))
                      .where('lease_until', '>', new Date()).executeTakeFirst()
                    liveLease = Boolean(lease)
                  } catch (leaseError) {
                    if (!semanticSourceInfrastructureCode(leaseError)) throw leaseError
                    // A disconnected DB cannot prove loss of authority or authorize a new
                    // provider call. Keep the existing result, then re-fence after recovery.
                  }
                  if (liveLease === false) throw error
                  // Provider result stays in this invocation; source/rights/lease are fenced on
                  // every short retry. No SQL connection is held during the backoff.
                  await new Promise(resolve => setTimeout(resolve,
                    Math.min(1000, 25 * (attempt + 1)) + Math.floor(Math.random() * 20)))
                }
              }
            })()
              .then(async (result) => {
                for (const effect of committedAssessmentEffects) await effect()
                if (result.enrichedContactIds?.length) refreshEnrichedContacts(scope.tenantId, result.enrichedContactIds)
                if (result.processedUnitCount > 0) {
                  // This callback runs after COMMIT; it only ensures an existing embedding job.
                  await enqueueCommittedAtomicUnitRepresentations(db, {
                    tenantId: scope.tenantId,
                    preparedJobId: result.preparedJobId,
                  })
                }
                return result
              })
          },
        }
      : {}),
    claims: sources,
    laneBridge: sources,
    assetReadiness: sources,
    extractor,
    emailAssessment: db.isTransaction
      ? new EmailAssessmentInfoBridge(db, { afterCommit })
      : { saveAndNotify: async ({ claim, assessment, payment }) => {
          const source = await new EmailAssessmentInfoBridge(db).prepareSource(claim)
          const effects: Array<() => Promise<void>> = []
          const result = await db.transaction().setIsolationLevel('serializable').execute(async transaction => {
            await new KyselyPreparedAtomicUnitEmailExecutionRepository(transaction).fenceMaterialization(claim)
            const current = await new KyselyPreparedAtomicUnitEmailSourceRepository(transaction).readCurrentFence(claim)
            if (!current?.admitted || current.generation.deleted || current.generation.noAiUsage ||
                !sameGenerationFence(current.generation, claim.sourceGeneration)) {
              throw new Error('EMAIL_ASSESSMENT_SOURCE_FENCE_REJECTED')
            }
            return new EmailAssessmentInfoBridge(transaction, { preparedSource: source, afterCommit: work => effects.push(work) }).saveAndNotify({ claim, assessment, ...(payment ? { payment } : {}) })
          })
          for (const effect of effects) await effect()
          return result
        } },
    contactAttribution: new EmailContactAttributionService(new ObjectIdentityResolverService(db)),
    resolveCompanySubject: async (tenantId, sourceName) => {
      const result = await resolveChatAtomicUnitSubject(
        createChatAtomicUnitSubjectResolverDependencies(db),
        tenantId,
        { kind: 'company', name: sourceName }
      )
      return result.outcome === 'resolved' && result.subject?.object_type === 'company'
        ? { companyId: result.subject.object_id }
        : null
    },
    candidateValidator: governed,
    candidateRecords: governed,
    candidateStore: governed,
    reconciler: governed,
    objectLinks: {
      linkForUnit: async ({ claim, candidate, unitId, operationId }) => {
        if (!db.isTransaction) throw new Error('EMAIL_OBJECT_LINK_TRANSACTION_REQUIRED')
        const fields = candidate.meaning.qualifiers.fields
        const rows = await new KyselyEmailAtomicUnitLinkPlanLoader(db).plan({
          tenantId: claim.tenantId,
          workspaceKey: claim.sourceGeneration.workspaceKey,
          unitId,
          evidenceObjects: [...candidate.source_refs, ...candidate.evidence_refs]
            .map((ref) => ref.object),
          subjectObject: candidate.meaning.subject,
          subjectObjectRefId: typeof fields.subject_object_ref_id === 'string'
            ? fields.subject_object_ref_id : null,
          subjectAddressNorm: typeof fields.subject_name === 'string' ? fields.subject_name : null,
        })
        return new AtomicUnitObjectLinkStore(db).link(rows, {
          origin: 'materialization', operationId,
        })
      },
    },
    completion: { complete: async input => {
      const result = await new KyselyPreparedAtomicUnitEmailExecutionRepository(db).complete(input)
      if (!db.isTransaction && result.accepted && result.outcome === 'stale_reprocess_required') {
        try {
          const source = await db.selectFrom('prepared_job').select(['source_job_table', 'source_job_id'])
            .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId).executeTakeFirst()
          if (source?.source_job_id &&
              (source.source_job_table === 'email_message' || source.source_job_table === 'email_attachment')) {
            // Dispatch always rereads registration/admission; completed/current work is deduplicated.
            const dispatched = await createProductionEmailSemanticSourceAdmissionTrigger(db).dispatch({
              tenantId: input.tenantId, sourceFamily: source.source_job_table, sourceObjectId: source.source_job_id,
            })
            if (dispatched.status === 'failed') console.warn('[prepared-email] source re-evaluation failed', {
              tenantId: input.tenantId, preparedJobId: input.preparedJobId,
              code: dispatched.failureKind === 'infrastructure' ? 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' : 'SOURCE_SYSTEM_FAILURE',
            })
          }
        } catch (error) {
          // The old claim is already fenced and committed. Discovery owns the next retry;
          // do not attempt to settle this completed old lease a second time.
          console.warn('[prepared-email] source re-evaluation failed', { tenantId: input.tenantId,
            preparedJobId: input.preparedJobId, code: semanticSourceInfrastructureCode(error)
              ? 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' : 'SOURCE_SYSTEM_FAILURE' })
        }
      }
      return result
    } },
    // Renews the claim lease for the whole run: the calibrated extraction call may hold the
    // provider connection for up to 420s while the static lease is far shorter (ledger 0825).
    leaseExtension: new PreparedWorkLedgerService(db),
  }
}

/** Retry structured infrastructure only after the write rolled back; never call the provider again. */
function isRetryableMaterializationConflict(error: unknown): boolean {
  return semanticSourceInfrastructureCode(error) !== null
}
