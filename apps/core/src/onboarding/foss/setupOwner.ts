import { randomBytes, randomUUID } from 'node:crypto'
import type { User } from '@supabase/supabase-js'
import { sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { getSupabaseServiceClient } from '../../lib/auth'
import { ChatService } from '../../services/ChatService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { tenantAccessService } from '../../services/TenantAccessService'
import { OperationError } from '../../utils/errors'
import { setOnboardingDefaultModel } from '../onboardingDefaultModel'
import { commitFossOnboardingTransfer, ONBOARDING_THREAD_CATEGORY } from '../onboardingWorkspaceState'
import {
  activatedOwnerMarker, findAuthIdentity, hasEmail, identityUnavailable, isActivatedOwner, isBanned, ownerMarker,
} from './authIdentity'
import { assertFossSetupSignupClosed } from './setupAuthSettings'
import {
  beginFossSetupOperation,
  checkpointFossSetupOperation,
  finishFossSetupOperation,
  isFossWelcomeInstallation,
  readClaimedFossOwner,
  setupUnavailable,
  type FossSetupOwnerState,
} from './setupSession'

interface OwnerInput {
  name: string
  email: string
  password: string
}

const stagingBan = '876000h'

function ownerConflict() {
  return new OperationError('The setup account and the existing account do not match.', 'FOSS_SETUP_OWNER_CONFLICT', 409)
}

function assertOwnerIdentity(user: User, binding: FossSetupOwnerState) {
  if (user.email?.toLowerCase() !== binding.email ||
    user.app_metadata?.[ownerMarker] !== binding.operationId ||
    (binding.userId && user.id !== binding.userId)) throw ownerConflict()
  return user
}

async function obtainAuthIdentity(binding: FossSetupOwnerState, tenantId: string, name: string, previouslyBound: boolean): Promise<User> {
  const admin = getSupabaseServiceClient().auth.admin
  if (binding.userId) {
    const { data, error } = await admin.getUserById(binding.userId)
    if (error || !data.user) throw identityUnavailable()
    return assertOwnerIdentity(data.user, binding)
  }

  if (previouslyBound) {
    const prior = await findAuthIdentity(hasEmail(binding.email))
    if (prior) return assertOwnerIdentity(prior, binding)
  }

  const { data, error } = await admin.createUser({
    email: binding.email,
    password: `Aa1!${randomBytes(48).toString('base64url')}`,
    email_confirm: false,
    ban_duration: stagingBan,
    app_metadata: { [ownerMarker]: binding.operationId },
    user_metadata: { full_name: name, tenant_id: tenantId },
  })
  if (!error && data.user) return assertOwnerIdentity(data.user, binding)
  const recovered = await findAuthIdentity(hasEmail(binding.email))
  if (recovered) return assertOwnerIdentity(recovered, binding)
  throw identityUnavailable()
}

/**
 * Called only after the owner profile, roles, thread and import receipt are committed.
 *
 * The installation itself confirms the address of its first account: nobody else could reach this step,
 * and a new installation has no way to send mail. Until setup is claimed, the password typed last counts.
 */
async function activateAuthIdentity(user: User, binding: FossSetupOwnerState, password: string): Promise<void> {
  await assertFossSetupSignupClosed()
  const { data, error } = await getSupabaseServiceClient().auth.admin.updateUserById(user.id, {
    password, email_confirm: true, ban_duration: 'none',
    app_metadata: { [ownerMarker]: binding.operationId, [activatedOwnerMarker]: binding.operationId },
  })
  if (error || !data.user) throw identityUnavailable()
  const owner = assertOwnerIdentity(data.user, binding)
  if (isBanned(owner) || !isActivatedOwner(owner) || !owner.email_confirmed_at) throw identityUnavailable()
}

let isOwnerChecked = false

/**
 * Earlier versions could close setup while the first account still waited for a confirmation mail.
 * Such an account gets in after the update. Looks once per process.
 */
export async function confirmClaimedFossOwner(): Promise<void> {
  if (isOwnerChecked || !isFossWelcomeInstallation()) return
  const owner = await readClaimedFossOwner(getDatabase())
  if (!owner?.userId) return
  const admin = getSupabaseServiceClient().auth.admin
  const { data, error } = await admin.getUserById(owner.userId)
  if (error && error.status !== 404) throw identityUnavailable()
  const user = data.user
  if (user && !user.email_confirmed_at && hasEmail(owner.email)(user) &&
    user.app_metadata?.[ownerMarker] === owner.operationId && isActivatedOwner(user)) {
    const confirmed = await admin.updateUserById(user.id, { email_confirm: true })
    if (confirmed.error) throw identityUnavailable()
  }
  isOwnerChecked = true
}

/**
 * A name that equals the login word (Anna on anna@...) counts as a placeholder everywhere except in first_name, the
 * field a person fills in. One word is a given name; more words are not taken apart.
 */
export const givenName = (name: string): string | null => /\s/u.test(name.trim()) ? null : name.trim() || null

/** Provision the first human admin of this installation and transfer the real setup conversation. */
export async function completeFossSetupOwner(session: string, input: OwnerInput): Promise<void> {
  if (!isFossWelcomeInstallation()) throw setupUnavailable()
  const db = getDatabase()
  const { generation, progress } = await beginFossSetupOperation(db, session, 'owner')
  let finished = false
  try {
    const model = progress.model
    const name = progress.name
    if (!name || !model?.modelId || !model.credentialId || !model.greeting?.content.trim()) {
      throw new OperationError('SARA must reply before creating the first account.', 'FOSS_SETUP_FIRST_ANSWER_REQUIRED', 409)
    }
    await assertFossSetupSignupClosed()
    const greeting = model.greeting
    const modelId = model.modelId
    const credentialId = model.credentialId
    const email = input.email.trim().toLowerCase()
    let binding = progress.owner
    if (binding && binding.email !== email) throw ownerConflict()
    if (!binding) {
      if (await findAuthIdentity(hasEmail(email))) throw ownerConflict()
      binding = { operationId: randomUUID(), email }
      await checkpointFossSetupOperation(db, session, generation, { owner: binding })
    }
    const user = await obtainAuthIdentity(binding, progress.tenantId, input.name, Boolean(progress.owner))
    let owner = { ...binding, userId: user.id }
    await checkpointFossSetupOperation(db, session, generation, { owner })

    const scope = { tenantId: progress.tenantId, userId: user.id }
    if (!owner.threadId) {
      if (!isBanned(user)) throw identityUnavailable()
      const threadId = await runWithDatabaseTenantContext({ ...scope, tenantRole: 'admin', isPlatformAdmin: false }, () =>
        db.transaction().execute(async transaction => {
          // Lock and revalidate setup before granting this exact identity access.
          const current = await checkpointFossSetupOperation(transaction, session, generation)
          // Provision the same product profile as invited registration; clean Schema V1
          // installations have no legacy sign-up profile trigger.
          const profile = await sql`
            INSERT INTO public.user_profiles (id, user_id, tenant_id, email, full_name, display_name, first_name, role)
            VALUES (${scope.userId}, ${scope.userId}, ${scope.tenantId}, ${email}, ${input.name}, ${input.name}, ${givenName(input.name)}, 'admin')
            ON CONFLICT (user_id) DO UPDATE SET
              full_name = EXCLUDED.full_name, display_name = EXCLUDED.display_name, first_name = EXCLUDED.first_name,
              role = 'admin', updated_at = now()
            WHERE user_profiles.tenant_id = EXCLUDED.tenant_id AND user_profiles.email = EXCLUDED.email
            RETURNING user_id
          `.execute(transaction)
          if (!profile.rows.length) throw identityUnavailable()
          await transaction.insertInto('user_roles').values({
            tenant_id: scope.tenantId, user_id: scope.userId, role: 'admin', assigned_by: null,
          }).onConflict(conflict => conflict.columns(['user_id', 'tenant_id']).doUpdateSet({ role: 'admin' })).execute()

          const chat = new ChatService(transaction)
          const thread = await chat.createThread({
            tenant_id: scope.tenantId, owner_user_id: scope.userId, visibility: 'private',
            context_type: 'none', context_id: null, detected_entities: [], hat_id: null,
            current_mode: 'standard', category: ONBOARDING_THREAD_CATEGORY, title: null, is_archived: false,
            ai_settings: { model: modelId, effort: model.effort ?? null },
          })
          const baseMessage = {
            reasoning_content: null, used_snippets: [], sources: [], agent_session_id: null, agent_session_run_id: null,
          }
          const greetingTime = new Date()
          // The name was the user's first message in the setup conversation.
          await chat.createMessage(thread.id, scope.tenantId, { ...baseMessage, role: 'user', content: name }, scope.userId, {
            trustedCreatedAt: new Date(greetingTime.getTime() - 1),
          })
          const firstReply = await chat.createMessage(thread.id, scope.tenantId, {
            ...baseMessage, role: 'assistant', content: greeting.content,
          }, scope.userId, { trustedCreatedAt: greetingTime })
          await commitFossOnboardingTransfer(transaction, scope, {
            threadId: thread.id, firstMessageId: firstReply.id, locale: current.locale, credentialId,
          })
          // A retry resumes external Auth activation without rewriting application data.
          await checkpointFossSetupOperation(transaction, session, generation, { owner: { ...owner, threadId: thread.id } })
          return thread.id
        })
      )
      owner = { ...owner, threadId }
    }
    tenantAccessService.invalidateUserAccess(user.id)
    await db.transaction().execute(async transaction => {
      // The setup row lock prevents another tab from rotating the lease or writing
      // the password while this Auth activation is in flight.
      await checkpointFossSetupOperation(transaction, session, generation)
      await runWithDatabaseTenantContext({ ...scope, tenantRole: 'admin', isPlatformAdmin: false }, () =>
        setOnboardingDefaultModel({
          ...scope, modelId, credentialId, effort: model.effort ?? null, operationId: owner.operationId,
        }))
      const activeUser = await obtainAuthIdentity(owner, scope.tenantId, input.name, true)
      await activateAuthIdentity(activeUser, owner, input.password)
      await finishFossSetupOperation(transaction, session, generation, { owner, claimed: true })
    })
    finished = true
  } finally {
    if (!finished) {
      // A stale caller must never unlock a renewed lease or reopen an already claimed setup.
      await finishFossSetupOperation(db, session, generation).catch(() => undefined)
    }
  }
}
