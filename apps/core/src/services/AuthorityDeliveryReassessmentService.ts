import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { AuthorityDeliveryPolicyService, isAuthorityDeliverySender } from './AuthorityDeliveryPolicyService'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { EmailGateLaneAService } from './EmailGateLaneAService'
import { EmailGateProductionService } from './EmailGateProductionService'
import { EmailAssessmentInfoBridge } from './prepared-work/EmailAssessmentInfoBridge'
import { EmailMessageAssessmentSchema, type EmailMessageAssessmentResult } from './prepared-work/EmailAtomicUnitSemanticEnvelope'

/** Explicit one-off repair. Reuses intake, source registration and assessment persistence; no hand-edited verdicts. */
export class AuthorityDeliveryReassessmentService {
  constructor(private readonly db: Kysely<Database>) {}

  async reassess(input: { tenantId: string; userId: string; messageId: string; operationId: string }) {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== input.tenantId || actor?.userId !== input.userId) throw new Error('AUTHORITY_DELIVERY_ACTOR_MISMATCH')
    const { findAuthorityReassessmentSource, findAuthorityReassessmentCurrent, findAuthorityReassessmentPrior } =
      await import('../db/repositories/emailMessage')
    const source = await findAuthorityReassessmentSource({ ...input, trx: this.db })
    const settings = await new AuthorityDeliveryPolicyService(this.db).getSettings(input)
    if (!source || !isAuthorityDeliverySender(source.from_email_norm, settings)) return { status: 'not_applicable' as const }

    await new EmailGateLaneAService(this.db).persistQualification(input)
    await new EmailGateProductionService(this.db).registerCurrentGateObjects(input)
    // Registration above is the canonical creator of a missing source reference (measured on the newest BRZ mail).
    const current = await findAuthorityReassessmentCurrent({ ...input, trx: this.db })
    if (!current) return { status: 'source_unavailable' as const }
    const prior = await findAuthorityReassessmentPrior({ ...input, trx: this.db }, current.source_hash)
    const parsed = EmailMessageAssessmentSchema.safeParse(prior ? { important: prior.important, urgent: prior.urgent,
      reason: prior.reason, needs_decision: prior.needs_decision, decision_question: prior.decision_question,
      due_at: prior.due_at ? new Date(prior.due_at).toISOString() : null } : null)
    const assessment: EmailMessageAssessmentResult = parsed.success && prior
      ? { status: 'complete', value: parsed.data, provider: prior.provider, model: prior.model }
      : { status: 'unavailable', provider: 'deterministic', model: 'authority-delivery.v1' }
    return new EmailAssessmentInfoBridge(this.db).saveAndNotify({
      claim: { tenantId: input.tenantId, preparedJobId: input.operationId,
        sourceGeneration: { sourceFamily: 'email_message', sourceObjectId: input.messageId,
          objectRefId: current.object_ref_id, sourceHash: current.source_hash,
          sourceAccountId: current.source_account_id, ownerUserId: input.userId } },
      assessment, authorityDeliveryBackfill: true,
    })
  }
}
