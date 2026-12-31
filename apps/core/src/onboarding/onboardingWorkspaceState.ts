import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import { isUiLocale, type UiLocale } from '@sara/contracts/src/locale'
import { isWebsiteQuestionOpen, openOnboardingSteps, reopenSkippedOnboardingSteps, onboardingStepDecision } from '@sara/contracts/src/onboarding/flow'
import type { Database } from '../config/database'
import { ChatService } from '../services/ChatService'
import { OperationError } from '../utils/errors'
import { assertOnboardingDecisionModel } from './onboardingDecisionModel'
import { onboardingFlow } from './onboardingFlow'

export const onboardingLocaleSchema = z.enum([
  'en', 'de', 'zh-Hans', 'es', 'pt-BR', 'fr', 'ja', 'ko', 'zh-Hant', 'ru', 'id', 'tr', 'it', 'pl',
])

export const onboardingDecisionsSchema = z.object({
  background_model: z.enum(['accepted', 'skipped']).optional(),
  decision_model: z.enum(['accepted', 'skipped']).optional(),
  connections: z.enum(['accepted', 'skipped']).optional(),
  profile_photo: z.enum(['accepted', 'skipped']).optional(),
  website: z.enum(['accepted', 'skipped']).optional(),
}).strict()

const workspaceProgressSchema = z.object({
  status: z.enum(['not_started', 'in_progress', 'deferred', 'completed']),
  thread_id: z.string().uuid().nullable(),
  onboarding_locale: onboardingLocaleSchema,
  name_saved: z.boolean().default(false),
  credential_id: z.string().uuid().nullable().default(null),
  imported_first_message_id: z.string().uuid().nullable().default(null),
  decisions: onboardingDecisionsSchema.default({}),
  reminder_dismissed: z.boolean().default(false),
})

export type OnboardingLocale = z.infer<typeof onboardingLocaleSchema>
export type OnboardingDecisions = z.infer<typeof onboardingDecisionsSchema>
type WorkspaceProgress = z.infer<typeof workspaceProgressSchema>
export type OnboardingScope = { tenantId: string; userId: string }
export type OnboardingStateView =
  | ({ eligible: true } & WorkspaceProgress)
  | { eligible: false; status: null; thread_id: null; onboarding_locale: null }

type Db = Kysely<Database>
export const ONBOARDING_THREAD_CATEGORY = 'onboarding'
const initialProgress = (locale: UiLocale) =>
  workspaceProgressSchema.parse({ status: 'not_started', thread_id: null, onboarding_locale: locale })

function progressUpdate(tenantId: string, value: WorkspaceProgress) {
  // Read every sibling from the current row. A full Preferences document from an earlier read
  // would race writes from other workspaces and preferences surfaces.
  return sql<Record<string, unknown>>`jsonb_set(
    coalesce(nullif(additional_preferences, 'null'::jsonb), '{}'::jsonb),
    '{onboarding}',
    coalesce(nullif(additional_preferences -> 'onboarding', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object(
      'workspaces',
      coalesce(nullif(additional_preferences #> '{onboarding,workspaces}', 'null'::jsonb), '{}'::jsonb)
      || jsonb_build_object(${tenantId}::text, ${JSON.stringify(value)}::jsonb)
    )
  )`
}

const storedPreferences = z.object({
  onboarding: z.object({ workspaces: z.record(z.string(), z.unknown()).optional() }).optional(),
})

function parseStoredProgress(preferences: unknown, tenantId: string): WorkspaceProgress | null {
  const parsed = storedPreferences.safeParse(preferences ?? {})
  if (parsed.success) {
    const value = parsed.data.onboarding?.workspaces?.[tenantId]
    if (value === undefined) return null
    const progress = workspaceProgressSchema.safeParse(value)
    if (progress.success) return progress.data
  }
  throw new OperationError('The saved onboarding state could not be read.', 'ONBOARDING_STATE_UNAVAILABLE', 409)
}

function view(progress: WorkspaceProgress | null): OnboardingStateView {
  return progress
    ? { eligible: true, ...progress }
    : { eligible: false, status: null, thread_id: null, onboarding_locale: null }
}

export async function readOnboardingState(db: Db, scope: OnboardingScope): Promise<OnboardingStateView> {
  const row = await db.selectFrom('user_preferences').select('additional_preferences')
    .where('user_id', '=', scope.userId).executeTakeFirst()
  return view(parseStoredProgress(row?.additional_preferences, scope.tenantId))
}

async function findImportedSetupAnswer(db: Db, scope: OnboardingScope, threadId: string, messageId: string) {
  return db.selectFrom('chat_messages').innerJoin('chat_threads', 'chat_threads.id', 'chat_messages.thread_id')
    .select('chat_messages.id').where('chat_messages.id', '=', messageId)
    .where('chat_threads.id', '=', threadId).where('chat_threads.tenant_id', '=', scope.tenantId)
    .where('chat_threads.owner_user_id', '=', scope.userId).where('chat_threads.visibility', '=', 'private')
    .where('chat_threads.category', '=', ONBOARDING_THREAD_CATEGORY)
    .where('chat_threads.is_archived', 'is not', true)
    .where('chat_messages.role', '=', 'assistant').where('chat_messages.deleted_at', 'is', null)
    .where('chat_messages.content', 'is not', null).executeTakeFirst()
}

export async function readOnboardingAccessState(db: Db, scope: OnboardingScope, canManageModels = false) {
  const state = await readOnboardingState(db, scope)
  let first_answer_ready = false
  let first_answer_message_id: string | null = null
  let failed_first_turn_id: string | null = null
  let main_model: string | null = null
  let background_model: string | null = null
  if (state.eligible && state.thread_id) {
    const thread = await findAuthorizedOnboardingThread(db, scope, state.thread_id)
    if (!thread) {
      throw new OperationError('The onboarding conversation is unavailable.', 'ONBOARDING_THREAD_UNAVAILABLE', 409)
    }
    const turns = db.selectFrom('chat_turn').where('tenant_id', '=', scope.tenantId)
      .where('thread_id', '=', state.thread_id).where('requested_by_user_id', '=', scope.userId)
    const [answered, latest, imported] = await Promise.all([
      turns.select('final_message_id').where('status', '=', 'completed').where('final_message_id', 'is not', null)
        .orderBy('created_at', 'asc').orderBy('id', 'asc').executeTakeFirst(),
      turns.select(['id', 'status']).orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst(),
      state.imported_first_message_id
        ? findImportedSetupAnswer(db, scope, state.thread_id, state.imported_first_message_id)
        : undefined,
    ])
    first_answer_message_id = imported?.id ?? answered?.final_message_id ?? null
    first_answer_ready = first_answer_message_id !== null
    failed_first_turn_id = !first_answer_ready && latest?.status === 'failed' ? latest.id : null
    main_model = thread.ai_settings?.model ?? null
    if (first_answer_ready) {
      // The first run stores this choice as the setting of the small chat helpers.
      const background = await db.selectFrom('ai_runtime_profile').select('model')
        .where('tenant_id', '=', scope.tenantId).where('profile_key', '=', 'chat.utility').executeTakeFirst()
      background_model = background?.model ?? null
    }
  }
  const open_steps: string[] = !state.eligible ? []
    : first_answer_ready ? openOnboardingSteps(onboardingFlow(), state.decisions, canManageModels)
      : state.status === 'completed' ? [] : ['model']
  const has_deferred_steps = state.eligible &&
    Object.entries(state.decisions).some(([key, decision]) => key !== 'website' && decision === 'skipped')
  return {
    ...state, first_answer_ready, first_answer_message_id, failed_first_turn_id, main_model, background_model,
    flow: onboardingFlow().id, can_manage_models: canManageModels, open_steps, has_deferred_steps,
  }
}

async function lockProgress(trx: Transaction<Database>, scope: OnboardingScope) {
  const row = await trx.selectFrom('user_preferences').select('additional_preferences')
    .where('user_id', '=', scope.userId).forUpdate().executeTakeFirst()
  return parseStoredProgress(row?.additional_preferences, scope.tenantId)
}

async function writeProgress(trx: Transaction<Database>, scope: OnboardingScope, value: WorkspaceProgress, uiLocale?: UiLocale) {
  await trx.updateTable('user_preferences')
    .set({
      additional_preferences: progressUpdate(scope.tenantId, value), updated_at: new Date(),
      ...(uiLocale ? { ui_locale: uiLocale } : {}),
    })
    .where('user_id', '=', scope.userId).executeTakeFirstOrThrow()
  return view(value)
}

function requireProgress(value: WorkspaceProgress | null): WorkspaceProgress {
  if (!value) throw new OperationError('Onboarding is unavailable for this workspace.', 'ONBOARDING_NOT_AVAILABLE', 404)
  return value
}

/** Commit the model's explicit website refusal alongside its canonical reply. */
export async function saveOnboardingWebsiteDecline(
  trx: Transaction<Database>, scope: OnboardingScope, input: { threadId: string; userMessageId: string },
) {
  if (!await findAuthorizedOnboardingThread(trx, scope, input.threadId)) return
  const progress = await lockProgress(trx, scope)
  if (!progress || progress.thread_id !== input.threadId || progress.status === 'completed' ||
      !isWebsiteQuestionOpen(onboardingFlow(), progress.decisions)) return
  const message = await trx.selectFrom('chat_messages').select('content')
    .where('id', '=', input.userMessageId).where('thread_id', '=', input.threadId)
    .where('role', '=', 'user').where('deleted_at', 'is', null).where('ai_context_enabled', 'is not', false)
    .executeTakeFirst()
  if (!message?.content || /https?:\/\/\S+/u.test(message.content)) return
  await writeProgress(trx, scope, { ...progress, decisions: { ...progress.decisions, website: 'skipped' } })
}

/** Called by the trusted new-account registration path after workspace membership is established. */
export async function initializeOnboardingRegistration(db: Db, scope: OnboardingScope, locale: UiLocale = 'en') {
  const initialize = async (trx: Transaction<Database>) => {
    await trx.insertInto('user_preferences').values({ user_id: scope.userId, ui_locale: locale })
      .onConflict(conflict => conflict.column('user_id').doNothing()).execute()
    const existing = await lockProgress(trx, scope)
    return existing ? view(existing) : writeProgress(trx, scope, initialProgress(locale))
  }
  return db.isTransaction ? initialize(db as Transaction<Database>) : db.transaction().execute(initialize)
}

/** Invoked by the FOSS handoff in the same transaction that persists the private conversation. */
export async function commitFossOnboardingTransfer(trx: Transaction<Database>, scope: OnboardingScope, input: {
  threadId: string
  firstMessageId: string
  locale: OnboardingLocale
  credentialId: string | null
}) {
  const imported = await findImportedSetupAnswer(trx, scope, input.threadId, input.firstMessageId)
  if (!imported) throw new OperationError('The setup answer could not be transferred.', 'ONBOARDING_FIRST_ANSWER_REQUIRED', 409)
  await initializeOnboardingRegistration(trx, scope, isUiLocale(input.locale) ? input.locale : 'en')
  const existing = requireProgress(await lockProgress(trx, scope))
  if (existing.thread_id) {
    if (existing.thread_id === input.threadId && existing.imported_first_message_id === input.firstMessageId) return view(existing)
    throw new OperationError('An onboarding conversation is already assigned.', 'ONBOARDING_THREAD_UNAVAILABLE', 409)
  }
  return writeProgress(trx, scope, {
    ...existing, thread_id: input.threadId, status: 'in_progress', name_saved: true,
    onboarding_locale: input.locale, credential_id: input.credentialId, imported_first_message_id: input.firstMessageId,
  })
}

export async function updateOnboardingProgress(db: Db, scope: OnboardingScope, patch: {
  status?: 'deferred' | 'completed'
  onboarding_locale?: OnboardingLocale
  name_saved?: true
  credential_id?: string | null
  decisions?: OnboardingDecisions
  reopen_skipped?: true
  reminder_dismissed?: true
}) {
  return db.transaction().execute(async trx => {
    const existing = requireProgress(await lockProgress(trx, scope))
    if (patch.credential_id) {
      const credential = await trx.selectFrom('tenant_api_keys').select('id')
        .where('id', '=', patch.credential_id).where('tenant_id', '=', scope.tenantId)
        .where('is_active', '=', true).executeTakeFirst()
      if (!credential) throw new OperationError('The model connection is unavailable.', 'ONBOARDING_CREDENTIAL_UNAVAILABLE', 404)
    }
    if (patch.decisions?.decision_model === 'accepted' && existing.decisions.decision_model !== 'accepted') {
      await assertOnboardingDecisionModel(trx, scope)
    }
    const decisions = patch.reopen_skipped ? reopenSkippedOnboardingSteps(existing.decisions) : { ...existing.decisions }
    for (const key of Object.values(onboardingStepDecision)) {
      const decision = patch.decisions?.[key]
      // Another tab can dismiss a card it loaded before the genuine success.
      if (decision && decisions[key] !== 'accepted') decisions[key] = decision
    }
    const hasUnresolved = openOnboardingSteps(onboardingFlow(), decisions, true).length > 0
    // Explicitly revisiting an older completed entry can defer still-open choices.
    // A stale dismissal cannot reopen a fully resolved entry.
    const status = existing.status === 'completed' && !(patch.status === 'deferred' && hasUnresolved)
      ? 'completed' : patch.status ?? existing.status
    if (status === 'completed' && existing.status !== 'completed') {
      const answer = existing.thread_id && await trx.selectFrom('chat_turn').select('id')
        .where('thread_id', '=', existing.thread_id).where('tenant_id', '=', scope.tenantId)
        .where('requested_by_user_id', '=', scope.userId).where('status', '=', 'completed')
        .where('final_message_id', 'is not', null).executeTakeFirst()
      const imported = existing.thread_id && existing.imported_first_message_id
        ? await findImportedSetupAnswer(trx, scope, existing.thread_id, existing.imported_first_message_id)
        : undefined
      if (!answer && !imported) {
        throw new OperationError('The main model must answer before onboarding can be completed.', 'ONBOARDING_FIRST_ANSWER_REQUIRED', 409)
      }
    }
    return writeProgress(trx, scope, {
      ...existing, status, onboarding_locale: patch.onboarding_locale ?? existing.onboarding_locale,
      name_saved: patch.name_saved ?? existing.name_saved,
      credential_id: patch.credential_id === undefined ? existing.credential_id : patch.credential_id,
      reminder_dismissed: patch.reminder_dismissed ?? existing.reminder_dismissed,
      decisions,
      // The app has German and English. Any other welcome language leaves the app as it is.
    }, isUiLocale(patch.onboarding_locale) ? patch.onboarding_locale : undefined)
  })
}

export async function findAuthorizedOnboardingThread(db: Db, scope: OnboardingScope, threadId: string) {
  return db.selectFrom('chat_threads').select(['id', 'ai_settings']).where('id', '=', threadId)
    .where('tenant_id', '=', scope.tenantId).where('owner_user_id', '=', scope.userId)
    .where('visibility', '=', 'private').where('category', '=', ONBOARDING_THREAD_CATEGORY)
    .where('is_archived', 'is not', true).executeTakeFirst()
}

/** The client supplies neither a thread ID nor the thread classification. */
export async function getOrCreateOnboardingThread(db: Db, scope: OnboardingScope) {
  return db.transaction().execute(async trx => {
    const existing = requireProgress(await lockProgress(trx, scope))
    if (existing.thread_id) {
      if (!await findAuthorizedOnboardingThread(trx, scope, existing.thread_id)) {
        throw new OperationError('The onboarding conversation is unavailable.', 'ONBOARDING_THREAD_UNAVAILABLE', 409)
      }
      return view(existing)
    }
    if (existing.status === 'completed') return view(existing)
    // This transaction serializes concurrent tabs at the Preferences row. Creating through the
    // canonical ChatService in the same transaction keeps a thread and its binding inseparable.
    const thread = await new ChatService(trx).createThread({
      tenant_id: scope.tenantId, owner_user_id: scope.userId, visibility: 'private',
      context_type: 'none', context_id: null, detected_entities: [], hat_id: null,
      current_mode: 'standard', category: ONBOARDING_THREAD_CATEGORY, title: null, is_archived: false,
    })
    return writeProgress(trx, scope, { ...existing, status: existing.status === 'deferred' ? 'deferred' : 'in_progress', thread_id: thread.id })
  })
}
