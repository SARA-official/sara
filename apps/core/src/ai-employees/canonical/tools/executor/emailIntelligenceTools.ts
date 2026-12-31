import { getMailboxReadableEmailIdentity } from '../../../../db/repositories/emailMessage'
import {
  mailboxReadPredicate,
  mailboxOwnerScopeInsufficientResult,
  MailboxOwnerScopeError,
  requireMailboxOwner,
  resolveMailboxReadScope,
} from '../../../../services/MailIdentityService'
import { PreparedEmailIntelligenceService } from '../../../../services/prepared-metadata/PreparedEmailIntelligenceService'
import { ToolBrokerRolloutService } from '../../../../toolbroker/rollout/ToolBrokerRolloutService'
import { NO_ACTING_USER_MAIL_REFUSAL } from './emailTools'
import { actingUserRefusalError } from './errors'
import { notFoundError, resultPayloadString, type CanonicalAgentExecutorContext } from './shared'

interface EmailIntelligenceLookupPayload {
  message_id: string
}

export async function executeCanonicalAgentEmailIntelligenceTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'email_classification_read') return null

  await ToolBrokerRolloutService.forTurn(ctx.db as any).assertExecutionAllowed(
    ctx.input.tenantId,
    'sara.email_intelligence.signals',
    '1.0.0'
  )

  const payload = ctx.parsed.data as EmailIntelligenceLookupPayload
  // The signals are derived from one message; the message has to be in the acting user's own
  // active mailboxes before anything about it is read.
  let mailboxOwner: string
  try {
    mailboxOwner = requireMailboxOwner(ctx.input.userId)
  } catch (error) {
    if (!(error instanceof MailboxOwnerScopeError)) throw error
    return actingUserRefusalError(NO_ACTING_USER_MAIL_REFUSAL, {
      reason: 'no_acting_user',
      tool_name: 'email_classification_read',
    })
  }
  const gate = await ctx.db.transaction().execute(async (trx) => {
    const scope = await resolveMailboxReadScope(trx, {
      tenantId: ctx.input.tenantId,
      userId: mailboxOwner,
    })
    if (!scope.readable) return { scope, owned: false }
    const row = await getMailboxReadableEmailIdentity({ tenantId: ctx.input.tenantId, trx }, scope, payload.message_id)
    return { scope, owned: Boolean(row) }
  })
  if (!gate.scope.readable) {
    return resultPayloadString(mailboxOwnerScopeInsufficientResult(gate.scope))
  }
  if (!gate.owned) {
    return notFoundError(
      "Prepared email-intelligence data is not available for this email in the acting user's own mailboxes."
    )
  }
  const service = new PreparedEmailIntelligenceService(ctx.db)
  const result = await service.lookupMessage({
    tenantId: ctx.input.tenantId,
    messageId: payload.message_id,
  })
  if (!result)
    return notFoundError('Prepared email-intelligence data is not available for this email.')

  return resultPayloadString({
    source_policy: {
      raw_source_inspected: false,
      raw_bodies_included: false,
      model_classification_executed: false,
      reply_state_requires_coverage: true,
    },
    email_intelligence: result,
  })
}
