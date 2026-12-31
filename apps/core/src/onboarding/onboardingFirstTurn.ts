import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { listTenantCatalogModels } from '../services/ApiKeyService'
import { assertChatModelSelectable } from '../routes/chat/chatSelectableModels'
import { resolveChatSettings } from '../routes/chat/chatEnginePresets'
import { chatTurnLifecycleService } from '../services/chat/ChatTurnLifecycleService'
import { resolveOnboardingChatContext } from './onboardingChatContext'
import { setUnchosenDefaultModel } from './onboardingDefaultModel'
import { readOnboardingAccessState, type OnboardingScope } from './onboardingWorkspaceState'

type ConfirmedOnboardingModel = {
  model: string
  effort: string | null
  retryAfterTurnId?: string
  /** Whether this person may set the models of the workspace. */
  canManageModels: boolean
}

/**
 * Prepare the existing public chat message contract after the canonical model and budget writes.
 * The caller submits through ordinary chat admission and uses its durable turn/stream receipt.
 */
export async function prepareOnboardingFirstTurn(
  db: Kysely<Database>, scope: OnboardingScope, selection: ConfirmedOnboardingModel,
) {
  const state = await readOnboardingAccessState(db, scope)
  const context = (state.status === 'in_progress' || state.status === 'deferred') && state.thread_id
    ? await resolveOnboardingChatContext(db, scope, state.thread_id) : null
  if (!context) {
    throw new OperationError('The onboarding conversation is unavailable.', 'ONBOARDING_THREAD_UNAVAILABLE', 409)
  }
  if (state.first_answer_ready) {
    throw new OperationError('SARA has already answered in this conversation.', 'ONBOARDING_FIRST_ANSWER_READY', 409)
  }
  const profile = await db.selectFrom('user_profiles').select(['display_name', 'full_name'])
    .where('user_id', '=', scope.userId).where('tenant_id', '=', scope.tenantId).executeTakeFirst()
  const content = profile?.display_name?.trim() || profile?.full_name?.trim()
  if (!state.eligible || !state.name_saved || !content) {
    throw new OperationError('Save your name before confirming the model.', 'ONBOARDING_NAME_REQUIRED', 409)
  }
  const model = selection.model.trim()
  await assertChatModelSelectable(scope.tenantId, scope.userId, model)
  if (state.eligible && state.credential_id) {
    const catalog = await listTenantCatalogModels({ db, tenantId: scope.tenantId })
    if (!catalog.some(entry => entry.credential_id === state.credential_id && entry.selection_model === model &&
        entry.catalog_verified && entry.chat_available && entry.modality === 'text')) {
      throw new OperationError('The chosen model does not belong to this model connection.', 'ONBOARDING_MODEL_UNAVAILABLE', 400)
    }
  }
  if (selection.canManageModels) {
    await setUnchosenDefaultModel({
      ...scope, modelId: model, effort: selection.effort, credentialId: state.credential_id ?? null,
      previousModelId: state.main_model,
      operationId: `onboarding-first:${context.threadId}`,
    })
  }
  const retryId = selection.retryAfterTurnId ?? state.failed_first_turn_id
  if (retryId) {
    const override = { model, effort: selection.effort }
    const resolved = await resolveChatSettings({ ...scope, selection: null, overrides: override })
    const turn = await chatTurnLifecycleService.retryOnboardingGreeting({
      ...scope, threadId: context.threadId, turnId: retryId, override, thinking: resolved.thinking,
      settings: { phase: 'resolved', resolved: resolved.chat_settings.resolved },
    })
    if (!turn?.agent_session_id) {
      throw new OperationError('No failed onboarding turn can be retried.', 'ONBOARDING_RETRY_UNAVAILABLE', 409)
    }
    if (turn.status === 'queued') await chatTurnLifecycleService.dispatchNext({
      tenantId: scope.tenantId, threadId: context.threadId, sessionId: turn.agent_session_id, startRequestExecution: true,
    })
    return { thread_id: context.threadId, message_id: turn.user_message_id }
  }
  return {
    thread_id: context.threadId,
    message: {
      content, model, effort: selection.effort, preserve_thread_settings: false,
      idempotency_key: `onboarding-first:${context.threadId}`,
    },
  }
}
