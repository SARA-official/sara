import {
  DraftError,
  outboundDraftService,
} from '../../services/outbound/drafts/OutboundDraftService'
import { OperationError } from '../../utils/errors'
import type { CoreAction } from '../planner/actionSchemas'
import type { ResolvedCoreContext } from '../types'

const MAIL_DRAFT_SETTINGS_PATH = '/settings/integrations#your-accounts'
const MAIL_DRAFT_REASONS = new Set([
  'MAIL_DRAFT_PERMISSION_REQUIRED',
  'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
  'MAIL_DRAFT_UNSUPPORTED',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_INVALID_RECIPIENT',
  'PROVIDER_REJECTED',
  'SENDER_REAUTH_REQUIRED',
  'SENDER_NOT_PERMITTED',
  'PREFLIGHT_FAILED',
  'PROVIDER_OUTCOME_UNKNOWN',
])

/** The existing durable draft owner performs the effect; CoreEngine retains policy/audit ownership. */
export async function executeEmailDraftCreate(input: {
  context: ResolvedCoreContext
  action: Extract<CoreAction, { type: 'email.draft.create' }>
  source: string
  lane?: string
  idempotencyKey?: string
}) {
  const { context } = input
  if (
    input.source !== 'chat' ||
    input.lane !== 'execution' ||
    context.principal.type !== 'human' ||
    context.actor.type !== 'user' ||
    context.actor.id !== context.principal.id ||
    !input.idempotencyKey
  ) {
    throw new OperationError(
      'Mailbox drafts require an authenticated owner chat execution and durable step identity.',
      'POLICY_VIOLATION',
      403
    )
  }
  try {
    const created = await outboundDraftService.createInMailbox(
      { tenantId: context.tenant_id, userId: context.principal.id },
      input.action.payload
    )
    return {
      type: 'email.draft.create.result' as const,
      state: created.state,
      sent: false as const,
      draft_id: created.draft.id,
      draft_snapshot: created.draft,
      subject: created.draft.subject,
      provider_draft: created.provider_draft,
      account_selection_reason: created.account_selection_reason,
    }
  } catch (error) {
    if (!(error instanceof DraftError)) throw error
    // Refusals and account questions are durable, observable outcomes, never a fabricated draft.
    const reason =
      typeof error.details?.reason === 'string' && MAIL_DRAFT_REASONS.has(error.details.reason)
        ? error.details.reason
        : undefined
    const settingsPath =
      error.code === 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT' ||
      error.details?.settings_path === MAIL_DRAFT_SETTINGS_PATH
        ? MAIL_DRAFT_SETTINGS_PATH
        : undefined
    return {
      type: 'email.draft.create.result' as const,
      state: 'refused' as const,
      sent: false as const,
      error: {
        code: error.code,
        message: error.message,
        status: error.statusCode,
        ...(error.code === 'MAIL_DRAFT_ACCOUNT_REQUIRED'
          ? { accounts: error.details?.accounts ?? [] }
          : {}),
        ...(reason ? { reason } : {}),
        ...(settingsPath ? { settings_path: settingsPath } : {}),
        ...(error.code === 'PROACTIVE_THREAD_DRAFT_EXISTS' &&
          typeof error.details?.existing_draft_id === 'string' && typeof error.details?.thread_id === 'string'
          ? { existing_draft_id: error.details.existing_draft_id, thread_id: error.details.thread_id } : {}),
      },
    }
  }
}
