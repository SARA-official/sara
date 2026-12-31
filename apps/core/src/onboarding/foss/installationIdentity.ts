import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { getPlatformAdminRoleDatabase } from '../../config/database-runtime'
import { getSupabaseServiceClient } from '../../lib/auth'
import { TenantBootstrapService } from '../../services/TenantBootstrapService'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { OperationError } from '../../utils/errors'
import { isFossWelcomeInstallation, setupUnavailable, type FossSetupOwnerState } from './setupSession'
import { installationMetadataKey } from './authIdentity'
import { assertFossSetupSignupClosed } from './setupAuthSettings'

const noLoginBan = '876000h'
const bootstrapReason = 'Initialize the first workspace for this FOSS installation'
const defaultWorkspaceName = 'SARA'

interface InstallationProvisionInput {
  installationId: string
  tenantId: string | null
  technicalUserId: string | null
  owner: FossSetupOwnerState | null
}

async function ensureTechnicalAuthSubject(input: InstallationProvisionInput, technicalEmail: string) {
  const admin = getSupabaseServiceClient().auth.admin
  // At most the technical subject and the pending claimant can belong to a
  // fresh installation. A third subject proves this is not that installation.
  const { data, error } = await admin.listUsers({ page: 1, perPage: 3 })
  if (error || data.users.length > 2) throw setupUnavailable()
  const matching = data.users.find(user => user.email === technicalEmail)
  const isPendingOwner = (user: typeof data.users[number]) => input.owner &&
    user.email?.toLowerCase() === input.owner.email &&
    user.app_metadata?.foss_welcome_owner_operation === input.owner.operationId &&
    (!input.owner.userId || input.owner.userId === user.id)
  if (data.users.some(user => user !== matching && !isPendingOwner(user))) throw setupUnavailable()
  if (matching && (matching.app_metadata[installationMetadataKey] !== input.installationId ||
    (input.technicalUserId && matching.id !== input.technicalUserId))) throw setupUnavailable()
  if (!matching && input.technicalUserId) throw setupUnavailable()

  const subject = matching ?? (await admin.createUser({
    email: technicalEmail,
    email_confirm: false,
    ban_duration: noLoginBan,
    // Neither this unrecoverable password nor any Auth token is kept or issued.
    password: randomBytes(48).toString('base64url'),
    app_metadata: { [installationMetadataKey]: input.installationId },
  })).data.user
  if (!subject || subject.app_metadata[installationMetadataKey] !== input.installationId) throw setupUnavailable()
  const { data: banned, error: lockError } = await admin.updateUserById(subject.id, {
    ban_duration: noLoginBan,
  })
  if (lockError || !banned.user || !('banned_until' in banned.user) ||
    typeof banned.user.banned_until !== 'string' ||
    !(new Date(banned.user.banned_until).getTime() > Date.now())) throw setupUnavailable()
  return subject.id
}

export async function provisionFossInstallation(input: InstallationProvisionInput) {
  if (!isFossWelcomeInstallation()) throw setupUnavailable()
  await assertFossSetupSignupClosed()
  const platformDb = getPlatformAdminRoleDatabase()
  const signupTrigger = await sql`
    SELECT 1 FROM pg_catalog.pg_trigger AS attached
    JOIN pg_catalog.pg_class AS relation ON relation.oid = attached.tgrelid
    JOIN pg_catalog.pg_namespace AS relation_schema ON relation_schema.oid = relation.relnamespace
    JOIN pg_catalog.pg_proc AS handler ON handler.oid = attached.tgfoid
    JOIN pg_catalog.pg_namespace AS handler_schema ON handler_schema.oid = handler.pronamespace
    WHERE relation_schema.nspname = 'auth' AND relation.relname = 'users'
      AND handler_schema.nspname = 'public' AND handler.proname = 'handle_new_user'
      AND attached.tgenabled IN ('O', 'A') AND (attached.tgtype & 4) <> 0
  `.execute(platformDb)
  if (signupTrigger.rows.length) {
    throw new OperationError('The installed legacy Auth profile trigger does not support a non-login setup identity.',
      'FOSS_SETUP_LEGACY_AUTH_TRIGGER', 409)
  }
  const bootstrap = new TenantBootstrapService(platformDb)
  const technicalEmail = `onboarding+${input.installationId}@setup.invalid`
  const existing = await bootstrap.findOperationByIdempotencyKey(input.installationId)
  const existingTenantId = existing?.operation.tenant?.id ?? null
  const tenantCount = await platformDb.selectFrom('tenant')
    .select('id').limit(2).execute()
  if (tenantCount.some(tenant => tenant.id !== existingTenantId)) throw setupUnavailable()

  const technicalUserId = await ensureTechnicalAuthSubject(input, technicalEmail)
  const hasMembership = await platformDb.selectFrom('user_roles')
    .select('tenant_id').where('user_id', '=', technicalUserId).executeTakeFirst()
  const hasProfile = await platformDb.selectFrom('user_profiles')
    .select('user_id').where('user_id', '=', technicalUserId).executeTakeFirst()
  if (hasMembership || hasProfile) throw setupUnavailable()

  const workspaceName = process.env.SARA_FOSS_WORKSPACE_NAME?.trim() || defaultWorkspaceName
  const requestId = randomUUID()
  let operation = existing?.operation
  if (!operation) {
    const preview = await bootstrap.preview({ name: workspaceName, ownerEmail: technicalEmail })
    operation = await bootstrap.execute({
      previewToken: preview.preview_token,
      previewHash: preview.preview_hash,
      idempotencyKey: input.installationId,
      actorId: technicalUserId,
      reason: bootstrapReason,
      requestId,
      confirmedName: preview.normalized_input.name,
    })
  }
  if (operation.owner_email !== technicalEmail ||
    (input.tenantId && operation.tenant?.id !== input.tenantId)) throw setupUnavailable()

  if (operation.status !== 'succeeded') {
    // All installer invocations hold the same setup singleton row lock. Recover
    // canonical bootstrap checkpoints left by a dead installer before retrying.
    const expectedOperationId = operation.id
    await platformDb.transaction().execute(async transaction => {
      const row = await transaction.selectFrom('tenant_bootstrap_operation')
        .select(['id', 'tenant_id', 'invitation_id'])
        .where('id', '=', expectedOperationId)
        .where('idempotency_key', '=', input.installationId)
        .where('actor_user_id', '=', technicalUserId)
        .forUpdate().executeTakeFirstOrThrow()
      if (row.tenant_id) {
        await sql`
          UPDATE public.tenant_bootstrap_operation
          SET steps_json = steps_json || jsonb_build_object('tenant', jsonb_build_object('status', 'succeeded'))
            || CASE WHEN invitation_id IS NULL THEN '{}'::jsonb
               ELSE jsonb_build_object('invitation_activation', jsonb_build_object('status', 'succeeded')) END
          WHERE id = ${row.id}
        `.execute(transaction)
      }
      await transaction.updateTable('tenant_bootstrap_operation')
        .set({ status: 'failed' })
        .where('id', '=', row.id)
        .where('status', '=', 'running').execute()
    })
    operation = await bootstrap.retry({ operationId: operation.id, actorId: technicalUserId,
      reason: bootstrapReason, requestId })
  }

  if (operation.status !== 'succeeded' || !operation.tenant) throw setupUnavailable()
  const tenantId = operation.tenant.id
  const operationId = operation.id
  // The canonical bootstrap emits an invitation. Withhold it from every surface
  // and revoke it before opening setup. The subject never becomes a member.
  await runWithDatabaseTenantContext({ tenantId, userId: technicalUserId, tenantRole: 'admin' }, () =>
    platformDb.transaction().execute(async transaction => {
      const operation = await transaction.selectFrom('tenant_bootstrap_operation')
        .select('invitation_id')
        .where('id', '=', operationId)
        .where('actor_user_id', '=', technicalUserId)
        .executeTakeFirstOrThrow()
      if (!operation.invitation_id) throw setupUnavailable()
      const revoked = await sql`
        UPDATE public.tenant_invitations
        SET revoked_at = coalesce(revoked_at, clock_timestamp()), updated_at = clock_timestamp()
        WHERE id = ${operation.invitation_id} AND tenant_id = ${tenantId}
          AND email = ${technicalEmail} AND accepted_at IS NULL
        RETURNING id
      `.execute(transaction)
      if (!revoked.rows.length) throw setupUnavailable()
      await transaction.updateTable('tenant_bootstrap_operation')
        .set({ invitation_token_ciphertext: null, updated_at: new Date() })
        .where('id', '=', operationId).execute()
    }))
  return { tenantId, technicalUserId }
}
