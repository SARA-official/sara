import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import {
  ONBOARDING_THREAD_CATEGORY,
  readOnboardingState,
  type OnboardingDecisions,
  type OnboardingLocale,
  type OnboardingScope,
} from './onboardingWorkspaceState'

export type OnboardingChatContext = OnboardingScope & {
  kind: 'onboarding'
  threadId: string
  locale: OnboardingLocale
  decisions: OnboardingDecisions
}

/** Resolve from the authorized actor and persisted binding. The incoming message cannot choose this context. */
export async function resolveOnboardingChatContext(
  db: Kysely<Database>, scope: { tenantId: string; userId: string | null }, threadId: string,
): Promise<OnboardingChatContext | null> {
  const thread = await db.selectFrom('chat_threads').select(['category', 'owner_user_id', 'visibility', 'is_archived'])
    .where('id', '=', threadId).where('tenant_id', '=', scope.tenantId)
    .executeTakeFirst()
  if (thread?.category !== ONBOARDING_THREAD_CATEGORY) return null

  const { tenantId, userId } = scope
  if (!userId || thread.owner_user_id !== userId || thread.visibility !== 'private' || thread.is_archived) {
    throw new OperationError('The onboarding conversation is unavailable.', 'ONBOARDING_THREAD_UNAVAILABLE', 409)
  }
  const state = await readOnboardingState(db, { tenantId, userId })
  if (!state.eligible || state.thread_id !== threadId) {
    throw new OperationError('The onboarding conversation is unavailable.', 'ONBOARDING_THREAD_UNAVAILABLE', 409)
  }
  return { kind: 'onboarding', tenantId, userId, threadId, locale: state.onboarding_locale, decisions: state.decisions }
}
