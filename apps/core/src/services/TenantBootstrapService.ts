import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { RuntimeProfileService } from '../ai-runtime/profiles/RuntimeProfileService'
import { standardEmployeeSeedService } from './StandardEmployeeSeedService'
import { tenantSettingsService } from './TenantSettingsService'
import { policyService } from './PolicyService'
import { preparedMetadataPromptRuntimeService } from './prepared-metadata'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { OperationError } from '../utils/errors'
import { STANDARD_EMPLOYEES } from './standardEmployees'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../settings/paretoRegistry'
import { listToolBrokerCapabilityOwners } from '../toolbroker/governance/CapabilityOwnershipRegistry'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from './atomic-units/AtomicUnitAu5Routing'
import { OWN_STATEMENT_WITHDRAWAL_REVISION } from './atomic-units/AtomicUnitOwnStatementWithdrawalPolicy'
import { releaseOwnStatementWithdrawal } from './atomic-units/ownStatementRelease'
import { startProjectionWriterControl } from './atomic-units/projectionWriterControlStart'
import { OBJECT_WIKI_EDIT_CAPABILITY_ID } from './semantic-memory/wiki/ObjectWikiProjectionContracts'
import { DEFAULT_AI_MODES, DEFAULT_SYSTEM_PROMPT, getPromptService } from './PromptService'
import { getGeneralEncryptionKeyRing } from '../security/VersionedKeyRing'
import {
  assertTenantBootstrapInvitationCipherReady,
  decryptTenantBootstrapInvitationToken,
  encryptTenantBootstrapInvitationToken,
} from './TenantBootstrapInvitationCipher'

export type TenantBootstrapRole = 'admin'
export type TenantBootstrapOperationStatus = 'running' | 'succeeded' | 'partial' | 'failed'
export type TenantBootstrapStepKey =
  | 'tenant'
  | 'policy'
  | 'search_defaults'
  | 'standard_team'
  | 'runtime_profiles'
  | 'prepared_metadata'
  | 'sara_prompt_defaults'
  | 'invitation_activation'
  | 'complete'

type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'

interface StepState {
  status: StepStatus
  message: string | null
  updated_at: string | null
}

type StepStateMap = Record<TenantBootstrapStepKey, StepState>

interface PreviewTokenPayload {
  v: 1
  previewId: string
  name: string
  ownerEmail: string
  ownerRole: 'admin'
  expiresAt: string
  demoTenantId?: string
}

export interface TenantBootstrapPreview {
  preview_id: string
  preview_token: string
  preview_hash: string
  expires_at: string
  normalized_input: {
    name: string
    owner_email: string
    owner_role: 'admin'
    tenant_id?: string
  }
  planned: {
    standard_team: {
      total: number
      create: number
      update: number
      skip: number
    }
    defaults: {
      default_policy: 'planned'
      search_provider: 'planned'
      ai_runtime_profiles: 'planned'
      prepared_metadata_prompts: 'planned'
      sara_prompt_defaults: 'planned'
      owner_invitation: 'planned'
    }
  }
}

export interface TenantBootstrapExecuteInput {
  previewToken: string
  previewHash: string
  idempotencyKey: string
  actorId: string
  reason?: string
  requestId: string
  confirmedName: string
}

export interface TenantBootstrapOperationView {
  id: string
  status: TenantBootstrapOperationStatus
  current_step: TenantBootstrapStepKey
  tenant: { id: string; name: string } | null
  owner_email: string
  owner_role: 'admin'
  invitation_available: boolean
  invitation_claimed_at: string | null
  invitation_expires_at: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
  steps: Array<{
    key: TenantBootstrapStepKey
    status: StepStatus
    message: string | null
    updated_at: string | null
  }>
  error: { code: string; message: string } | null
}

export interface TenantRegistryResult {
  items: Array<{
    id: string
    name: string
    status: 'provisioning' | 'active' | 'suspended' | 'cancelled'
    owner_email: string | null
    created_at: string
    bootstrap_status: 'complete' | 'pending' | 'failed' | 'unknown'
    bootstrap_operation_id: string | null
  }>
  next_cursor: string | null
  totals: {
    all: number
    active: number
    suspended: number
    bootstrap_issues: number
  }
}

export interface TenantDeletionBlocker {
  code: string
  message: string
  table: string | null
  count: number
}

export interface TenantDeletionPreview {
  tenant: {
    id: string
    name: string
    status: 'provisioning' | 'active' | 'suspended' | 'cancelled'
  }
  eligible: boolean
  generated_rows: Record<string, number>
  blockers: TenantDeletionBlocker[]
}

export interface TenantAdminDetail {
  id: string
  name: string
  status: 'provisioning' | 'active' | 'suspended' | 'cancelled'
  created_at: string
  bootstrap: {
    operation_id: string | null
    status: TenantBootstrapOperationStatus | 'unknown'
    completed_at: string | null
  }
  owner_invitation: {
    email: string | null
    state: 'pending' | 'accepted' | 'revoked' | 'expired' | 'unavailable'
    expires_at: string | null
    accepted_at: string | null
    link_available: boolean
    replacement_available: boolean
  }
}

const STEP_ORDER: readonly TenantBootstrapStepKey[] = [
  'tenant',
  'policy',
  'search_defaults',
  'standard_team',
  'runtime_profiles',
  'prepared_metadata',
  'sara_prompt_defaults',
  'invitation_activation',
  'complete',
]
const DEFAULT_INVITE_DAYS = 14
const PREVIEW_TTL_MS = 15 * 60 * 1000
const DEMO_OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const DEMO_OWNER_TENANT_NAME = 'Northstar Digital GmbH'
const DEMO_OWNER_TENANT_EMAIL = 'northstar-owner@demo.example'
const DEFAULT_CREATE_REASON = 'tenant_created_via_platform_admin'
const UNUSED_TENANT_DELETE_REASON = 'unused_bootstrap_tenant_deleted'
const GENERATED_TENANT_TABLES = new Set([
  'agent',
  'atomic_unit_au7_governance_decision',
  'atomic_unit_projection_writer_control',
  'tool_broker_capability_rollout_decision',
  'ai_policy',
  'ai_runtime_profile',
  'ai_runtime_profile_binding',
  'prepared_metadata_prompt_fixture',
  'prepared_metadata_prompt_revision',
  'prompt_profiles',
  'system_prompts',
  'ai_modes',
  'ai_mode_versions',
  'settings_mutation_event',
  'tenant_bootstrap_operation',
  'tenant_invitations',
  'tenant_settings',
])
/**
 * Settings a new workspace starts with. A self-hosted SARA learns from the chat from the first day
 * (decided 28.12.2026). The hosted product default stays off, so nothing changes for hosted or
 * existing workspaces.
 */
export function newWorkspaceSettings(deploymentMode = process.env.SARA_DEPLOYMENT_MODE) {
  return [
    { key: 'search_provider', value: { provider: 'auto' } },
    ...(deploymentMode === 'foss'
      ? [{ key: CHAT_MEMORY_PASS_SETTING_KEY, value: { enabled: true, dry_run: false, catalog_variant: true } }]
      : []),
  ]
}

/**
 * Functions a new workspace may use at once. On the hosted product an operator releases them per
 * workspace. A self-hosted installation has no such operator, so it starts with every function whose
 * owner allows a full release without a scorecard. The rest keeps its own gate, for example
 * knowledge from mail, which also needs a permission of its own. The hosted SARA does not use the
 * separate chat context lookup, so it stays off here too.
 */
export function newWorkspaceReleases(deploymentMode = process.env.SARA_DEPLOYMENT_MODE) {
  if (deploymentMode !== 'foss') return []
  return listToolBrokerCapabilityOwners()
    .filter(({ capability_id, operator_activation: release }) => release?.target_stage === 'default' &&
      !release.scorecard_required && capability_id !== ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.id &&
      // Every new workspace has this one from the moment it exists (`releaseOwnStatementWithdrawal`).
      capability_id !== OBJECT_WIKI_EDIT_CAPABILITY_ID)
    .map(owner => ({ capabilityId: owner.capability_id, capabilityVersion: owner.capability_version }))
}

const DEFAULT_RUNTIME_PROFILE_KEYS = [
  'default.fast_chat',
  'chat_preset.auto',
  'chat_preset.fast',
  'default.json_small',
  'canonical_agent.tool_intent_normalizer',
  'canonical_agent.relationship_research',
  'prepared_metadata.agentic_enrichment',
  'knowledge.generation',
  'email_triage.step_b',
  'uconnector.setup_assistant',
  'openrouter.glm52_novita_fp8',
] as const
const DEFAULT_RUNTIME_BINDING_KEYS = [
  'global.default',
  'canonical_agent.chat',
  'canonical_agent.tool_intent_normalizer',
  'canonical_agent.relationship_research',
  'prepared_metadata.agentic_enrichment',
  'knowledge.generation',
  'email_triage.step_b',
  'uconnector.setup_assistant',
] as const

export function normalizeTenantBootstrapReason(value: string | undefined): string {
  const normalized = value?.trim() || ''
  if (!normalized) return DEFAULT_CREATE_REASON
  if (normalized.length > 500) {
    throw new OperationError(
      'An internal note cannot exceed 500 characters',
      'VALIDATION_ERROR',
      400
    )
  }
  return normalized
}

function normalizeInternalNote(value: string | undefined): string | null {
  const normalized = value?.trim() || ''
  if (!normalized) return null
  if (normalized.length > 500) {
    throw new OperationError(
      'An internal note cannot exceed 500 characters',
      'VALIDATION_ERROR',
      400
    )
  }
  return normalized
}

export function runWithTenantBootstrapTargetContext<T>(input: {
  tenantId: string
  actorId: string
  action: () => T
}): T {
  return runWithDatabaseTenantContext(
    {
      tenantId: input.tenantId,
      userId: input.actorId,
      tenantRole: 'platform_admin',
    },
    input.action
  )
}

export function normalizeTenantBootstrapName(value: string): string {
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (!normalized) throw new OperationError('Tenant name is required', 'VALIDATION_ERROR', 400)
  if (normalized.length > 160) {
    throw new OperationError('Tenant name is too long', 'VALIDATION_ERROR', 400)
  }
  return normalized
}

export function normalizeTenantBootstrapOwnerEmail(value: string): string {
  const normalized = value.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new OperationError('A valid owner email is required', 'VALIDATION_ERROR', 400)
  }
  return normalized
}

function secretMaterial(): string {
  const secret = getGeneralEncryptionKeyRing().activeKey()
  if (secret.length < 16) {
    throw new OperationError(
      'Tenant bootstrap cryptography is not configured',
      'BOOTSTRAP_CRYPTO_UNAVAILABLE',
      503
    )
  }
  return secret
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function signPreview(payload: PreviewTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', secretMaterial()).update(encoded).digest('base64url')
  return `${encoded}.${signature}`
}

function verifyPreview(token: string, expectedHash: string): PreviewTokenPayload {
  if (digest(token) !== expectedHash) {
    throw new OperationError('Preview hash does not match', 'INVALID_PREVIEW', 400)
  }
  const [encoded, suppliedSignature, extra] = token.split('.')
  if (!encoded || !suppliedSignature || extra) {
    throw new OperationError('Preview token is invalid', 'INVALID_PREVIEW', 400)
  }
  const expectedSignature = createHmac('sha256', secretMaterial())
    .update(encoded)
    .digest('base64url')
  const supplied = Buffer.from(suppliedSignature)
  const expected = Buffer.from(expectedSignature)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new OperationError('Preview token is invalid', 'INVALID_PREVIEW', 400)
  }

  let payload: PreviewTokenPayload
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PreviewTokenPayload
  } catch {
    throw new OperationError('Preview token is invalid', 'INVALID_PREVIEW', 400)
  }
  if (
    payload.v !== 1 ||
    !payload.previewId ||
    payload.ownerRole !== 'admin' ||
    (payload.demoTenantId !== undefined &&
      (payload.demoTenantId !== DEMO_OWNER_TENANT_ID ||
        payload.name !== DEMO_OWNER_TENANT_NAME ||
        payload.ownerEmail !== DEMO_OWNER_TENANT_EMAIL)) ||
    Date.parse(payload.expiresAt) <= Date.now()
  ) {
    throw new OperationError('Preview token is stale or invalid', 'STALE_PREVIEW', 409)
  }
  return payload
}

function invitationTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function initialSteps(): StepStateMap {
  return Object.fromEntries(
    STEP_ORDER.map((key) => [key, { status: 'pending', message: null, updated_at: null }])
  ) as StepStateMap
}

function asDateString(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return (value instanceof Date ? value : new Date(value)).toISOString()
}

function safeSteps(value: unknown): StepStateMap {
  const defaults = initialSteps()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaults
  for (const key of STEP_ORDER) {
    const candidate = (value as Record<string, unknown>)[key]
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const state = candidate as Partial<StepState>
    if (['pending', 'running', 'succeeded', 'failed', 'skipped'].includes(String(state.status))) {
      defaults[key] = {
        status: state.status as StepStatus,
        message: typeof state.message === 'string' ? state.message : null,
        updated_at: typeof state.updated_at === 'string' ? state.updated_at : null,
      }
    }
  }
  return defaults
}

function publicOperation(row: any): TenantBootstrapOperationView {
  const steps = safeSteps(row.steps_json)
  return {
    id: row.id,
    status: row.status,
    current_step: row.current_step,
    tenant: row.tenant_id ? { id: row.tenant_id, name: row.tenant_name } : null,
    owner_email: row.owner_email,
    owner_role: 'admin',
    invitation_available: Boolean(row.status === 'succeeded' && row.invitation_token_ciphertext),
    invitation_claimed_at: asDateString(row.invitation_claimed_at),
    invitation_expires_at: asDateString(row.invitation_expires_at),
    created_at: asDateString(row.created_at)!,
    updated_at: asDateString(row.updated_at)!,
    completed_at: asDateString(row.completed_at),
    steps: STEP_ORDER.map((key) => ({ key, ...steps[key] })),
    error:
      row.error_code && row.error_message
        ? { code: row.error_code, message: row.error_message }
        : null,
  }
}

function safeFailure(error: unknown): { code: string; message: string } {
  if (error instanceof OperationError) return { code: error.code, message: error.message }
  const code =
    error && typeof error === 'object' && 'code' in error ? String((error as any).code) : ''
  if (code === '23505') {
    return { code: 'TENANT_NAME_CONFLICT', message: 'A tenant with this name already exists.' }
  }
  return { code: 'BOOTSTRAP_STEP_FAILED', message: 'Tenant bootstrap could not complete.' }
}

export class TenantBootstrapService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async preview(input: {
    name: string
    ownerEmail: string
    demoTenantId?: string
  }): Promise<TenantBootstrapPreview> {
    const name = normalizeTenantBootstrapName(input.name)
    const ownerEmail = normalizeTenantBootstrapOwnerEmail(input.ownerEmail)
    const demoTenantId = input.demoTenantId ?? null
    if (
      demoTenantId !== null &&
      (demoTenantId !== DEMO_OWNER_TENANT_ID ||
        name !== DEMO_OWNER_TENANT_NAME ||
        ownerEmail !== DEMO_OWNER_TENANT_EMAIL)
    ) {
      throw new OperationError(
        'Fixed tenant IDs are reserved for the approved isolated Demo owner identity',
        'DEMO_TENANT_AUTHORITY_REQUIRED',
        403
      )
    }
    await this.assertTenantNameAvailable(name)

    const teamPlan = await standardEmployeeSeedService.planSeedForTenant(
      demoTenantId ?? randomUUID()
    )
    const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS).toISOString()
    const payload: PreviewTokenPayload = {
      v: 1,
      previewId: randomUUID(),
      name,
      ownerEmail,
      ownerRole: 'admin',
      expiresAt,
      ...(demoTenantId ? { demoTenantId } : {}),
    }
    const previewToken = signPreview(payload)
    return {
      preview_id: payload.previewId,
      preview_token: previewToken,
      preview_hash: digest(previewToken),
      expires_at: expiresAt,
      normalized_input: {
        name,
        owner_email: ownerEmail,
        owner_role: 'admin',
        ...(demoTenantId ? { tenant_id: demoTenantId } : {}),
      },
      planned: {
        standard_team: {
          total: teamPlan.preview.total,
          create: teamPlan.preview.create.count,
          update: teamPlan.preview.update.count,
          skip: teamPlan.preview.skip.count,
        },
        defaults: {
          default_policy: 'planned',
          search_provider: 'planned',
          ai_runtime_profiles: 'planned',
          prepared_metadata_prompts: 'planned',
          sara_prompt_defaults: 'planned',
          owner_invitation: 'planned',
        },
      },
    }
  }

  async execute(input: TenantBootstrapExecuteInput): Promise<TenantBootstrapOperationView> {
    const payload = verifyPreview(input.previewToken, input.previewHash)
    const reason = normalizeTenantBootstrapReason(input.reason)
    if (input.confirmedName !== payload.name) {
      throw new OperationError(
        'Tenant name confirmation does not match',
        'CONFIRMATION_FAILED',
        400
      )
    }
    const requestHash = digest(
      JSON.stringify({
        previewId: payload.previewId,
        name: payload.name,
        ownerEmail: payload.ownerEmail,
        ...(payload.demoTenantId ? { demoTenantId: payload.demoTenantId } : {}),
        reason,
      })
    )

    // An existing idempotent replay does not need live encryption, but every
    // new durable operation must prove the invitation writer and reader agree.
    const replay = await this.db
      .selectFrom('tenant_bootstrap_operation')
      .selectAll()
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    if (replay) {
      if (replay.request_hash !== requestHash) {
        throw new OperationError(
          'Idempotency key was already used for another request',
          'IDEMPOTENCY_CONFLICT',
          409
        )
      }
      return publicOperation(replay)
    }

    await assertTenantBootstrapInvitationCipherReady()

    const inserted = await this.db
      .insertInto('tenant_bootstrap_operation')
      .values({
        idempotency_key: input.idempotencyKey,
        request_hash: requestHash,
        actor_user_id: input.actorId,
        reason,
        request_id: input.requestId,
        tenant_id: null,
        tenant_name: payload.name,
        owner_email: payload.ownerEmail,
        owner_role: 'admin',
        current_step: 'tenant',
        steps_json: initialSteps(),
        error_code: null,
        error_message: null,
        invitation_id: null,
        invitation_token_ciphertext: null,
        invitation_claimed_at: null,
        invitation_claimed_by: null,
        invitation_expires_at: null,
        completed_at: null,
      })
      .onConflict((conflict) => conflict.column('idempotency_key').doNothing())
      .returningAll()
      .executeTakeFirst()

    if (!inserted) {
      const existing = await this.db
        .selectFrom('tenant_bootstrap_operation')
        .selectAll()
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow()
      if (existing.request_hash !== requestHash) {
        throw new OperationError(
          'Idempotency key was already used for another request',
          'IDEMPOTENCY_CONFLICT',
          409
        )
      }
      return publicOperation(existing)
    }

    await this.appendEvent(inserted.id, input.actorId, input.requestId, {
      eventType: 'operation_created',
      step: 'tenant',
      status: 'running',
      reason,
      detail: { preview_id: payload.previewId },
    })
    return this.run(inserted.id, input.actorId, input.requestId, payload.demoTenantId ?? null)
  }

  async retry(input: {
    operationId: string
    actorId: string
    reason: string
    requestId: string
  }): Promise<TenantBootstrapOperationView> {
    const reason = input.reason.trim()
    if (reason.length < 3 || reason.length > 500) {
      throw new OperationError('An audit reason is required', 'VALIDATION_ERROR', 400)
    }
    // Retry can resume directly at invitation activation, so cryptography must
    // be ready before claiming or mutating the durable operation.
    await assertTenantBootstrapInvitationCipherReady()
    const claimed = await this.db
      .updateTable('tenant_bootstrap_operation')
      .set({
        status: 'running',
        error_code: null,
        error_message: null,
        reason,
        request_id: input.requestId,
        updated_at: new Date(),
      })
      .where('id', '=', input.operationId)
      .where('status', 'in', ['partial', 'failed'])
      .returningAll()
      .executeTakeFirst()
    if (!claimed) {
      const existing = await this.getOperation(input.operationId)
      if (existing.status === 'succeeded' || existing.status === 'running') return existing
      throw new OperationError('Bootstrap operation cannot be retried', 'INVALID_STATE', 409)
    }
    await this.appendEvent(input.operationId, input.actorId, input.requestId, {
      eventType: 'operation_retried',
      step: claimed.current_step,
      status: 'running',
      reason,
      detail: {},
    })
    return this.run(input.operationId, input.actorId, input.requestId)
  }

  async getOperation(operationId: string): Promise<TenantBootstrapOperationView> {
    const row = await this.db
      .selectFrom('tenant_bootstrap_operation')
      .selectAll()
      .where('id', '=', operationId)
      .executeTakeFirst()
    if (!row) throw new OperationError('Bootstrap operation not found', 'NOT_FOUND', 404)
    return publicOperation(row)
  }

  /**
   * Resolve a caller-supplied idempotency key to the operation it already
   * created, without minting a preview.
   *
   * `execute()` has always had a replay branch behind the UNIQUE
   * `idempotency_key`, but a second bootstrap of the same tenant never reaches
   * it: `preview()` refuses first with TENANT_NAME_CONFLICT, which is also what
   * "another operator took that name" looks like. Resolving the key first is
   * what lets a caller tell "already done by me" from "lost the race", and the
   * `tenant_name` is returned so the caller can prove the key belongs to this
   * request rather than trusting the key alone.
   */
  async findOperationByIdempotencyKey(
    idempotencyKey: string
  ): Promise<{ operation: TenantBootstrapOperationView; tenant_name: string } | null> {
    const key = idempotencyKey.trim()
    if (!key) throw new OperationError('An idempotency key is required', 'VALIDATION_ERROR', 400)
    const row = await this.db
      .selectFrom('tenant_bootstrap_operation')
      .selectAll()
      .where('idempotency_key', '=', key)
      .executeTakeFirst()
    if (!row) return null
    return { operation: publicOperation(row), tenant_name: row.tenant_name }
  }

  async claimInvitation(input: {
    operationId: string
    actorId: string
    requestId: string
    reason: string
  }): Promise<{ token: string; expires_at: string }> {
    const reason = input.reason.trim()
    if (reason.length < 3 || reason.length > 500) {
      throw new OperationError('An audit reason is required', 'VALIDATION_ERROR', 400)
    }
    const result = await this.db.transaction().execute(async (trx) => {
      const query = await sql<any>`
        SELECT op.status,
               op.invitation_token_ciphertext,
               op.invitation_claimed_at,
               op.invitation_expires_at,
               invitation.accepted_at,
               invitation.revoked_at,
               invitation.expires_at AS persisted_expires_at
          FROM public.tenant_bootstrap_operation op
          LEFT JOIN public.tenant_invitations invitation ON invitation.id = op.invitation_id
         WHERE op.id = ${input.operationId}::uuid
         FOR UPDATE OF op
      `.execute(trx)
      const row = query.rows[0]
      if (!row) throw new OperationError('Bootstrap operation not found', 'NOT_FOUND', 404)
      if (row.status !== 'succeeded' || !row.invitation_token_ciphertext) {
        throw new OperationError('Invitation is not available', 'INVITATION_UNAVAILABLE', 409)
      }
      if (row.accepted_at) {
        throw new OperationError('Invitation was already accepted', 'INVITATION_ACCEPTED', 409)
      }
      if (row.revoked_at) {
        throw new OperationError('Invitation was revoked', 'INVITATION_REVOKED', 409)
      }
      const expiresAt = row.persisted_expires_at ?? row.invitation_expires_at
      if (!expiresAt || new Date(expiresAt).getTime() <= Date.now()) {
        throw new OperationError('Invitation has expired', 'INVITATION_EXPIRED', 410)
      }
      const token = await decryptTenantBootstrapInvitationToken(row.invitation_token_ciphertext)
      await trx
        .updateTable('tenant_bootstrap_operation')
        .set({
          invitation_claimed_at: row.invitation_claimed_at ?? new Date(),
          invitation_claimed_by: row.invitation_claimed_at ? undefined : input.actorId,
          updated_at: new Date(),
        })
        .where('id', '=', input.operationId)
        .execute()
      await trx
        .insertInto('tenant_bootstrap_operation_event')
        .values({
          operation_id: input.operationId,
          actor_user_id: input.actorId,
          event_type: 'invitation_revealed',
          step_key: 'complete',
          status: 'succeeded',
          reason,
          request_id: input.requestId,
          detail: {},
        })
        .execute()
      return { token, expires_at: asDateString(expiresAt)! }
    })
    return result
  }

  async listTenants(input: {
    search?: string
    status?: string
    limit?: number
    cursor?: string
  }): Promise<TenantRegistryResult> {
    const search = input.search?.trim() || null
    const status = input.status?.trim() || null
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100)
    let cursorDate: string | null = null
    let cursorId: string | null = null
    if (input.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))
        cursorDate = typeof decoded.created_at === 'string' ? decoded.created_at : null
        cursorId = typeof decoded.id === 'string' ? decoded.id : null
      } catch {
        throw new OperationError('Invalid tenant list cursor', 'VALIDATION_ERROR', 400)
      }
    }

    const rows = await sql<any>`
      SELECT
        t.id, t.name, t.status, t.created_at,
        op.owner_email,
        op.id AS bootstrap_operation_id,
        CASE
          WHEN op.status = 'succeeded' THEN 'complete'
          WHEN op.status IN ('partial', 'failed') THEN 'failed'
          WHEN op.status = 'running' OR t.status = 'provisioning' THEN 'pending'
          ELSE 'unknown'
        END AS bootstrap_status
      FROM public.tenant t
      LEFT JOIN LATERAL (
        SELECT id, owner_email, status
        FROM public.tenant_bootstrap_operation
        WHERE tenant_id = t.id
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) op ON TRUE
      WHERE (${search}::text IS NULL OR t.name ILIKE '%' || ${search} || '%')
        AND (${status}::text IS NULL OR t.status = ${status})
        AND (
          ${cursorDate}::timestamptz IS NULL
          OR (t.created_at, t.id) < (${cursorDate}::timestamptz, ${cursorId}::uuid)
        )
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ${limit + 1}
    `.execute(this.db)

    const totals = await sql<any>`
      SELECT
        count(*)::int AS all,
        count(*) FILTER (WHERE status = 'active')::int AS active,
        count(*) FILTER (WHERE status = 'suspended')::int AS suspended,
        (
          SELECT count(*)::int
          FROM public.tenant_bootstrap_operation
          WHERE status IN ('partial', 'failed')
        ) AS bootstrap_issues
      FROM public.tenant
    `.execute(this.db)

    const hasNext = rows.rows.length > limit
    const page = rows.rows.slice(0, limit)
    const last = page.at(-1)
    return {
      items: page.map((row: any) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        owner_email: row.owner_email ?? null,
        created_at: asDateString(row.created_at)!,
        bootstrap_status: row.bootstrap_status,
        bootstrap_operation_id: row.bootstrap_operation_id ?? null,
      })),
      next_cursor:
        hasNext && last
          ? Buffer.from(
              JSON.stringify({ created_at: asDateString(last.created_at), id: last.id }),
              'utf8'
            ).toString('base64url')
          : null,
      totals: totals.rows[0] ?? { all: 0, active: 0, suspended: 0, bootstrap_issues: 0 },
    }
  }

  async getTenantDetail(tenantId: string, actorId: string): Promise<TenantAdminDetail> {
    return runWithTenantBootstrapTargetContext({
      tenantId,
      actorId,
      action: async () => {
        const result = await sql<any>`
          SELECT t.id, t.name, t.status, t.created_at,
                 op.id AS operation_id,
                 op.status AS bootstrap_status,
                 op.completed_at,
                 op.owner_email,
                 op.invitation_token_ciphertext,
                 invitation.accepted_at,
                 invitation.revoked_at,
                 COALESCE(invitation.expires_at, op.invitation_expires_at) AS invitation_expires_at
            FROM public.tenant t
            LEFT JOIN LATERAL (
              SELECT *
                FROM public.tenant_bootstrap_operation
               WHERE tenant_id = t.id
               ORDER BY created_at DESC, id DESC
               LIMIT 1
            ) op ON TRUE
            LEFT JOIN public.tenant_invitations invitation ON invitation.id = op.invitation_id
           WHERE t.id = ${tenantId}::uuid
        `.execute(this.db)
        const row = result.rows[0]
        if (!row) throw new OperationError('Tenant not found', 'NOT_FOUND', 404)

        const expiresAt = asDateString(row.invitation_expires_at)
        const state: TenantAdminDetail['owner_invitation']['state'] = row.accepted_at
          ? 'accepted'
          : row.revoked_at
            ? 'revoked'
            : expiresAt && Date.parse(expiresAt) <= Date.now()
              ? 'expired'
              : row.operation_id
                ? 'pending'
                : 'unavailable'
        return {
          id: row.id,
          name: row.name,
          status: row.status,
          created_at: asDateString(row.created_at)!,
          bootstrap: {
            operation_id: row.operation_id ?? null,
            status: row.bootstrap_status ?? 'unknown',
            completed_at: asDateString(row.completed_at),
          },
          owner_invitation: {
            email: row.owner_email ?? null,
            state,
            expires_at: expiresAt,
            accepted_at: asDateString(row.accepted_at),
            link_available: state === 'pending' && Boolean(row.invitation_token_ciphertext),
            replacement_available: Boolean(
              row.operation_id && row.bootstrap_status === 'succeeded' && state !== 'accepted'
            ),
          },
        }
      },
    })
  }

  async getDeletionPreview(tenantId: string, actorId: string): Promise<TenantDeletionPreview> {
    return runWithTenantBootstrapTargetContext({
      tenantId,
      actorId,
      action: () => this.deletionPreviewWithDb(this.db, tenantId),
    })
  }

  async revealTenantInvitation(input: {
    tenantId: string
    actorId: string
    requestId: string
    internalNote?: string
  }): Promise<{ token: string; expires_at: string }> {
    const operation = await this.db
      .selectFrom('tenant_bootstrap_operation')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    if (!operation) throw new OperationError('Bootstrap operation not found', 'NOT_FOUND', 404)
    return this.claimInvitation({
      operationId: operation.id,
      actorId: input.actorId,
      requestId: input.requestId,
      reason: normalizeInternalNote(input.internalNote) ?? 'pending_invitation_revealed',
    })
  }

  async replaceTenantInvitation(input: {
    tenantId: string
    actorId: string
    requestId: string
    idempotencyKey: string
    internalNote?: string
  }): Promise<{ token: string; expires_at: string }> {
    const note = normalizeInternalNote(input.internalNote)
    return runWithTenantBootstrapTargetContext({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: () =>
        this.db.transaction().execute(async (trx) => {
          const operationResult = await sql<any>`
            SELECT op.id, op.status, op.owner_email, op.invitation_id,
                   op.invitation_token_ciphertext,
                   invitation.accepted_at, invitation.revoked_at
              FROM public.tenant_bootstrap_operation op
              LEFT JOIN public.tenant_invitations invitation ON invitation.id = op.invitation_id
             WHERE op.tenant_id = ${input.tenantId}::uuid
             ORDER BY op.created_at DESC, op.id DESC
             LIMIT 1
             FOR UPDATE OF op
          `.execute(trx)
          const operation = operationResult.rows[0]
          if (!operation) {
            throw new OperationError('Bootstrap operation not found', 'NOT_FOUND', 404)
          }
          if (operation.status !== 'succeeded') {
            throw new OperationError(
              'Invitation cannot be replaced until bootstrap completes',
              'INVALID_STATE',
              409
            )
          }
          if (operation.accepted_at) {
            throw new OperationError(
              'The owner invitation was already accepted',
              'INVITATION_ACCEPTED',
              409
            )
          }

          const repeated = await trx
            .selectFrom('tenant_bootstrap_operation_event')
            .select('id')
            .where('operation_id', '=', operation.id)
            .where('idempotency_key', '=', input.idempotencyKey)
            .executeTakeFirst()
          if (repeated) {
            if (!operation.invitation_token_ciphertext) {
              throw new OperationError('Invitation is not available', 'INVITATION_UNAVAILABLE', 409)
            }
            const current = await sql<any>`
              SELECT expires_at
                FROM public.tenant_invitations
               WHERE id = ${operation.invitation_id}::uuid
            `.execute(trx)
            return {
              token: await decryptTenantBootstrapInvitationToken(
                operation.invitation_token_ciphertext
              ),
              expires_at: asDateString(current.rows[0]?.expires_at)!,
            }
          }

          if (operation.invitation_id && !operation.revoked_at) {
            await sql`
              UPDATE public.tenant_invitations
                 SET revoked_at = NOW(), updated_at = NOW()
               WHERE id = ${operation.invitation_id}::uuid
                 AND accepted_at IS NULL
                 AND revoked_at IS NULL
            `.execute(trx)
          }

          const token = randomBytes(32).toString('base64url')
          const expiresAt = new Date(Date.now() + DEFAULT_INVITE_DAYS * 24 * 60 * 60 * 1000)
          const invitation = await sql<any>`
            INSERT INTO public.tenant_invitations (
              tenant_id, email, role, token_hash, invited_by, expires_at, created_at, updated_at
            ) VALUES (
              ${input.tenantId}::uuid,
              ${operation.owner_email},
              'admin',
              ${invitationTokenHash(token)},
              ${input.actorId}::uuid,
              ${expiresAt},
              NOW(),
              NOW()
            )
            RETURNING id
          `.execute(trx)
          const invitationId = invitation.rows[0].id
          await trx
            .updateTable('tenant_bootstrap_operation')
            .set({
              invitation_id: invitationId,
              invitation_token_ciphertext: await encryptTenantBootstrapInvitationToken(token),
              invitation_claimed_at: null,
              invitation_claimed_by: null,
              invitation_expires_at: expiresAt,
              updated_at: new Date(),
            })
            .where('id', '=', operation.id)
            .execute()
          await trx
            .insertInto('tenant_bootstrap_operation_event')
            .values({
              operation_id: operation.id,
              actor_user_id: input.actorId,
              event_type: 'invitation_replaced',
              step_key: 'complete',
              status: 'succeeded',
              reason: note ?? 'pending_invitation_replaced',
              request_id: input.requestId,
              idempotency_key: input.idempotencyKey,
              detail: { invitation_id: invitationId, previous_invitation_revoked: true },
            })
            .execute()
          return { token, expires_at: expiresAt.toISOString() }
        }),
    })
  }

  async deleteUnusedTenant(input: {
    tenantId: string
    expectedName: string
    actorId: string
    requestId: string
    idempotencyKey: string
    internalNote?: string
  }): Promise<{ id: string; tenant_id: string; tenant_name: string; deleted_at: string }> {
    const note = normalizeInternalNote(input.internalNote)
    const prior = await this.db
      .selectFrom('platform_tenant_deletion_event')
      .selectAll()
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    if (prior) {
      if (prior.tenant_id !== input.tenantId || prior.tenant_name !== input.expectedName) {
        throw new OperationError(
          'Idempotency key was already used for another deletion',
          'IDEMPOTENCY_CONFLICT',
          409
        )
      }
      return {
        id: prior.id,
        tenant_id: prior.tenant_id,
        tenant_name: prior.tenant_name,
        deleted_at: asDateString(prior.created_at)!,
      }
    }

    return runWithTenantBootstrapTargetContext({
      tenantId: input.tenantId,
      actorId: input.actorId,
      action: () =>
        this.db.transaction().execute(async (trx) => {
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.tenantId}, 0))`.execute(
            trx
          )
          const tenant = await trx
            .selectFrom('tenant')
            .select(['id', 'name'])
            .where('id', '=', input.tenantId)
            .forUpdate()
            .executeTakeFirst()
          if (!tenant) throw new OperationError('Tenant not found', 'NOT_FOUND', 404)
          if (input.expectedName !== tenant.name) {
            throw new OperationError(
              'Tenant name confirmation does not match',
              'CONFIRMATION_FAILED',
              400
            )
          }

          const preview = await this.deletionPreviewWithDb(trx, input.tenantId)
          if (!preview.eligible) {
            throw new OperationError(
              'Tenant contains data or ownership and cannot be deleted',
              'TENANT_DELETION_BLOCKED',
              409
            )
          }

          const deletion = await trx
            .insertInto('platform_tenant_deletion_event')
            .values({
              idempotency_key: input.idempotencyKey,
              tenant_id: tenant.id,
              tenant_name: tenant.name,
              actor_user_id: input.actorId,
              reason: UNUSED_TENANT_DELETE_REASON,
              internal_note: note,
              request_id: input.requestId,
              deleted_row_summary: preview.generated_rows,
            })
            .returningAll()
            .executeTakeFirstOrThrow()

          const operations = await trx
            .selectFrom('tenant_bootstrap_operation')
            .select(['id', 'owner_email'])
            .where('tenant_id', '=', input.tenantId)
            .execute()
          for (const operation of operations) {
            await trx
              .updateTable('tenant_bootstrap_operation')
              .set({
                tenant_id: null,
                invitation_id: null,
                invitation_token_ciphertext: null,
                owner_email: `deleted+${digest(operation.owner_email).slice(0, 24)}@invalid.local`,
                updated_at: new Date(),
              })
              .where('id', '=', operation.id)
              .execute()
          }

          const removed = await trx
            .deleteFrom('tenant')
            .where('id', '=', input.tenantId)
            .executeTakeFirst()
          if (Number(removed.numDeletedRows) !== 1) {
            throw new OperationError('Tenant deletion did not complete', 'DELETE_FAILED', 500)
          }
          return {
            id: deletion.id,
            tenant_id: deletion.tenant_id,
            tenant_name: deletion.tenant_name,
            deleted_at: asDateString(deletion.created_at)!,
          }
        }),
    })
  }

  private async deletionPreviewWithDb(
    db: Kysely<Database> | Transaction<Database>,
    tenantId: string
  ): Promise<TenantDeletionPreview> {
    const tenant = await db
      .selectFrom('tenant')
      .select(['id', 'name', 'status', 'settings'])
      .where('id', '=', tenantId)
      .executeTakeFirst()
    if (!tenant) throw new OperationError('Tenant not found', 'NOT_FOUND', 404)

    const inventoryResult = await sql<any>`
      SELECT public.platform_tenant_row_inventory(${tenantId}::uuid) AS rows
    `.execute(db)
    const inventory = Array.isArray(inventoryResult.rows[0]?.rows)
      ? inventoryResult.rows[0].rows
      : []
    const generatedRows: Record<string, number> = {}
    const blockers: TenantDeletionBlocker[] = []
    for (const item of inventory) {
      const table = String(item.table)
      const count = Number(item.count) || 0
      generatedRows[table] = (generatedRows[table] ?? 0) + count
      if (!GENERATED_TENANT_TABLES.has(table)) {
        blockers.push({
          code: 'TENANT_DATA_PRESENT',
          message: `${count} row${count === 1 ? '' : 's'} in ${table}`,
          table,
          count,
        })
      }
    }

    const standardAgentKeys = STANDARD_EMPLOYEES.map((employee) => employee.agent_key)
    const defaultProfileKeys = DEFAULT_RUNTIME_PROFILE_KEYS.map((key) => sql`${key}`)
    const defaultBindingKeys = DEFAULT_RUNTIME_BINDING_KEYS.map((key) => sql`${key}`)
    const defaultModeRows = DEFAULT_AI_MODES.map(
      (mode) =>
        sql`(${mode.key}::text, ${mode.label}::text, ${mode.content}::text, ${mode.sort_order}::int)`
    )
    const checks = await sql<any>`
      SELECT
        (SELECT count(*)::int FROM public.tenant_bootstrap_operation WHERE tenant_id = ${tenantId}::uuid) AS operation_count,
        (SELECT count(*)::int FROM public.tenant_bootstrap_operation WHERE tenant_id = ${tenantId}::uuid AND status = 'succeeded') AS succeeded_operation_count,
        (SELECT count(*)::int FROM public.tenant_invitations WHERE tenant_id = ${tenantId}::uuid AND accepted_at IS NOT NULL) AS accepted_invitation_count,
        (SELECT count(*)::int FROM public.tenant_invitations WHERE tenant_id = ${tenantId}::uuid) AS invitation_count,
        (SELECT count(*)::int FROM public.tenant_settings WHERE tenant_id = ${tenantId}::uuid AND key NOT IN (${sql.join(newWorkspaceSettings().map(({ key }) => sql`${key}`))})) AS custom_setting_count,
        (SELECT count(*)::int FROM public.settings_mutation_event WHERE tenant_id = ${tenantId}::uuid) AS mutation_count,
        (SELECT count(*)::int FROM public.agent WHERE tenant_id = ${tenantId}::uuid AND (created_by IS DISTINCT FROM 'sara' OR agent_key NOT IN (${sql.join(standardAgentKeys.map((key) => sql`${key}`))}))) AS custom_agent_count,
        (SELECT count(*)::int FROM public.agent WHERE tenant_id = ${tenantId}::uuid) AS agent_count,
        (SELECT count(*)::int FROM public.ai_policy WHERE tenant_id = ${tenantId}::uuid AND (is_system IS DISTINCT FROM TRUE OR is_default IS DISTINCT FROM TRUE)) AS custom_policy_count,
        (SELECT count(*)::int FROM public.ai_policy WHERE tenant_id = ${tenantId}::uuid) AS policy_count,
        (SELECT count(*)::int FROM public.ai_runtime_profile WHERE tenant_id = ${tenantId}::uuid AND (is_system IS DISTINCT FROM TRUE OR profile_key NOT IN (${sql.join(defaultProfileKeys)}))) AS custom_profile_count,
        (SELECT count(*)::int FROM public.ai_runtime_profile WHERE tenant_id = ${tenantId}::uuid) AS profile_count,
        (SELECT count(*)::int FROM public.ai_runtime_profile_binding WHERE tenant_id = ${tenantId}::uuid AND runtime_key NOT IN (${sql.join(defaultBindingKeys)})) AS custom_binding_count,
        (SELECT count(*)::int FROM public.ai_runtime_profile_binding WHERE tenant_id = ${tenantId}::uuid) AS binding_count,
        (SELECT count(*)::int FROM public.prepared_metadata_prompt_revision WHERE tenant_id = ${tenantId}::uuid AND NOT ((runtime_key = 'prepared_metadata.light_gate' AND prompt_key = 'prompt_1_light_gate') OR (runtime_key = 'prepared_metadata.agentic_enrichment' AND prompt_key = 'prompt_2_agentic_enrichment'))) AS custom_revision_count,
        (SELECT count(*)::int FROM public.prepared_metadata_prompt_revision WHERE tenant_id = ${tenantId}::uuid) AS revision_count,
        (SELECT count(*)::int FROM public.prepared_metadata_prompt_fixture WHERE tenant_id = ${tenantId}::uuid AND runtime_key NOT IN ('prepared_metadata.light_gate', 'prepared_metadata.agentic_enrichment')) AS custom_fixture_count,
        (SELECT count(*)::int FROM public.prepared_metadata_prompt_fixture WHERE tenant_id = ${tenantId}::uuid) AS fixture_count,
        (SELECT count(*)::int FROM public.atomic_unit_au7_governance_decision WHERE tenant_id = ${tenantId}::uuid
          AND decision_revision <> ${OWN_STATEMENT_WITHDRAWAL_REVISION}) AS custom_governance_count,
        (SELECT count(*)::int FROM public.tool_broker_capability_rollout_decision WHERE tenant_id = ${tenantId}::uuid
          AND capability_id <> ${OBJECT_WIKI_EDIT_CAPABILITY_ID}) AS custom_release_count,
        (SELECT count(*)::int FROM public.prompt_profiles WHERE tenant_id = ${tenantId}::uuid) AS sara_profile_count,
        (SELECT count(*)::int FROM public.prompt_profiles WHERE tenant_id = ${tenantId}::uuid AND (name IS DISTINCT FROM 'Default' OR is_default IS DISTINCT FROM TRUE)) AS custom_sara_profile_count,
        (SELECT count(*)::int FROM public.system_prompts WHERE tenant_id = ${tenantId}::uuid) AS sara_system_prompt_count,
        (SELECT count(*)::int
           FROM public.system_prompts prompt
           LEFT JOIN public.prompt_profiles profile
             ON profile.tenant_id = prompt.tenant_id AND profile.id = prompt.profile_id
          WHERE prompt.tenant_id = ${tenantId}::uuid
            AND (profile.is_default IS DISTINCT FROM TRUE OR prompt.content IS DISTINCT FROM ${DEFAULT_SYSTEM_PROMPT} OR prompt.version <> 1 OR prompt.is_active IS DISTINCT FROM TRUE)) AS custom_sara_system_prompt_count,
        (SELECT count(*)::int FROM public.ai_modes WHERE tenant_id = ${tenantId}::uuid) AS sara_mode_count,
        (SELECT count(*)::int
           FROM public.ai_modes mode
           LEFT JOIN public.prompt_profiles profile
             ON profile.tenant_id = mode.tenant_id AND profile.id = mode.profile_id
          WHERE mode.tenant_id = ${tenantId}::uuid
            AND (profile.is_default IS DISTINCT FROM TRUE OR mode.is_active IS DISTINCT FROM TRUE OR NOT EXISTS (
              SELECT 1 FROM (VALUES ${sql.join(defaultModeRows)}) AS expected(key, label, content, sort_order)
              WHERE mode.key = expected.key
                AND mode.label = expected.label
                AND mode.content IS NOT DISTINCT FROM expected.content
                AND mode.sort_order = expected.sort_order
            ))) AS custom_sara_mode_count,
        (SELECT count(*)::int FROM public.ai_mode_versions WHERE tenant_id = ${tenantId}::uuid) AS sara_mode_version_count,
        (SELECT count(*)::int
           FROM public.ai_mode_versions version
           LEFT JOIN public.ai_modes mode
             ON mode.tenant_id = version.tenant_id AND mode.id = version.mode_id
          WHERE version.tenant_id = ${tenantId}::uuid
            AND (version.version <> 1 OR version.content IS DISTINCT FROM mode.content OR mode.key NOT IN ('standard', 'brainstorm', 'research', 'structure', 'fact_check'))) AS custom_sara_mode_version_count
    `.execute(db)
    const values = checks.rows[0]
    const strictChecks: Array<[boolean, string, string, string, number]> = [
      [
        values.operation_count !== 1,
        'BOOTSTRAP_EVIDENCE_MISSING',
        'Expected exactly one bootstrap operation',
        'tenant_bootstrap_operation',
        values.operation_count,
      ],
      [
        values.succeeded_operation_count !== 1,
        'BOOTSTRAP_INCOMPLETE',
        'Bootstrap did not complete successfully',
        'tenant_bootstrap_operation',
        values.succeeded_operation_count,
      ],
      [
        values.accepted_invitation_count > 0,
        'OWNER_ACCEPTED_INVITATION',
        'The owner invitation was accepted',
        'tenant_invitations',
        values.accepted_invitation_count,
      ],
      [
        values.invitation_count > 1,
        'NONSTANDARD_INVITATIONS',
        'Additional invitations exist',
        'tenant_invitations',
        values.invitation_count,
      ],
      [
        values.custom_governance_count > 0,
        'CUSTOM_KNOWLEDGE_DECISIONS',
        'Decisions about changing knowledge were added',
        'atomic_unit_au7_governance_decision',
        values.custom_governance_count,
      ],
      [
        values.custom_release_count > 0,
        'CUSTOM_RELEASES',
        'Functions were released for this workspace',
        'tool_broker_capability_rollout_decision',
        values.custom_release_count,
      ],
      [
        values.custom_setting_count > 0,
        'CUSTOM_SETTINGS_PRESENT',
        'Custom tenant settings exist',
        'tenant_settings',
        values.custom_setting_count,
      ],
      [
        values.mutation_count > newWorkspaceSettings().length,
        'SETTINGS_HISTORY_PRESENT',
        'Tenant settings were changed after bootstrap',
        'settings_mutation_event',
        values.mutation_count,
      ],
      [
        values.custom_agent_count > 0 || values.agent_count > STANDARD_EMPLOYEES.length,
        'CUSTOM_AGENTS_PRESENT',
        'Nonstandard AI employees exist',
        'agent',
        Math.max(values.custom_agent_count, values.agent_count - STANDARD_EMPLOYEES.length),
      ],
      [
        values.custom_policy_count > 0 || values.policy_count > 1,
        'CUSTOM_POLICY_PRESENT',
        'A nonstandard AI policy exists',
        'ai_policy',
        Math.max(values.custom_policy_count, values.policy_count - 1),
      ],
      [
        values.custom_profile_count > 0 ||
          values.profile_count > DEFAULT_RUNTIME_PROFILE_KEYS.length,
        'CUSTOM_RUNTIME_PROFILES',
        'Nonstandard runtime profiles exist',
        'ai_runtime_profile',
        Math.max(
          values.custom_profile_count,
          values.profile_count - DEFAULT_RUNTIME_PROFILE_KEYS.length
        ),
      ],
      [
        values.custom_binding_count > 0 ||
          values.binding_count > DEFAULT_RUNTIME_BINDING_KEYS.length,
        'CUSTOM_RUNTIME_BINDINGS',
        'Nonstandard runtime bindings exist',
        'ai_runtime_profile_binding',
        Math.max(
          values.custom_binding_count,
          values.binding_count - DEFAULT_RUNTIME_BINDING_KEYS.length
        ),
      ],
      [
        values.custom_revision_count > 0 || values.revision_count > 2,
        'CUSTOM_PREPARED_PROMPTS',
        'Additional prepared prompts exist',
        'prepared_metadata_prompt_revision',
        Math.max(values.custom_revision_count, values.revision_count - 2),
      ],
      [
        values.custom_fixture_count > 0 || values.fixture_count > 14,
        'CUSTOM_PREPARED_FIXTURES',
        'Additional prepared fixtures exist',
        'prepared_metadata_prompt_fixture',
        Math.max(values.custom_fixture_count, values.fixture_count - 14),
      ],
      [
        values.custom_sara_profile_count > 0 || values.sara_profile_count !== 1,
        'CUSTOM_SARA_PROMPT_PROFILE',
        'SARA prompt profiles differ from the bootstrap defaults',
        'prompt_profiles',
        Math.max(values.custom_sara_profile_count, Math.abs(values.sara_profile_count - 1)),
      ],
      [
        values.custom_sara_system_prompt_count > 0 || values.sara_system_prompt_count !== 1,
        'CUSTOM_SARA_SYSTEM_PROMPT',
        'SARA system prompts differ from the bootstrap defaults',
        'system_prompts',
        Math.max(
          values.custom_sara_system_prompt_count,
          Math.abs(values.sara_system_prompt_count - 1)
        ),
      ],
      [
        values.custom_sara_mode_count > 0 || values.sara_mode_count !== DEFAULT_AI_MODES.length,
        'CUSTOM_SARA_MODES',
        'SARA modes differ from the bootstrap defaults',
        'ai_modes',
        Math.max(
          values.custom_sara_mode_count,
          Math.abs(values.sara_mode_count - DEFAULT_AI_MODES.length)
        ),
      ],
      [
        values.custom_sara_mode_version_count > 0 ||
          values.sara_mode_version_count !== DEFAULT_AI_MODES.length,
        'CUSTOM_SARA_MODE_VERSIONS',
        'SARA mode versions differ from the bootstrap defaults',
        'ai_mode_versions',
        Math.max(
          values.custom_sara_mode_version_count,
          Math.abs(values.sara_mode_version_count - DEFAULT_AI_MODES.length)
        ),
      ],
    ]
    for (const [blocked, code, message, table, count] of strictChecks) {
      if (blocked) blockers.push({ code, message, table, count: Number(count) || 0 })
    }
    if (tenant.settings && Object.keys(tenant.settings as Record<string, unknown>).length > 0) {
      blockers.push({
        code: 'LEGACY_TENANT_SETTINGS_PRESENT',
        message: 'Legacy tenant settings are not empty',
        table: 'tenant',
        count: 1,
      })
    }

    return {
      tenant: { id: tenant.id, name: tenant.name, status: tenant.status },
      eligible: blockers.length === 0,
      generated_rows: generatedRows,
      blockers,
    }
  }

  private async run(
    operationId: string,
    actorId: string,
    requestId: string,
    demoTenantId: string | null = null
  ): Promise<TenantBootstrapOperationView> {
    try {
      let row = await this.loadOperationRow(operationId)
      const steps = safeSteps(row.steps_json)

      if (steps.tenant.status !== 'succeeded') {
        await this.markStep(operationId, actorId, requestId, steps, 'tenant', 'running')
        row = await this.db.transaction().execute(async (trx) => {
          const existing = await trx
            .selectFrom('tenant')
            .select('id')
            .where(sql<boolean>`lower(btrim(name)) = lower(btrim(${row.tenant_name}))`)
            .executeTakeFirst()
          if (existing) {
            throw new OperationError(
              'Tenant with this name already exists',
              'TENANT_NAME_CONFLICT',
              409
            )
          }
          const tenant = await trx
            .insertInto('tenant')
            .values({
              ...(demoTenantId ? { id: demoTenantId } : {}),
              name: row.tenant_name,
              status: 'provisioning',
              settings: {},
            })
            .returning(['id'])
            .executeTakeFirstOrThrow()
          await releaseOwnStatementWithdrawal(trx, { tenantId: tenant.id, actorId, idempotencyKey: row.idempotency_key })
          await startProjectionWriterControl(trx, tenant.id)
          return trx
            .updateTable('tenant_bootstrap_operation')
            .set({ tenant_id: tenant.id, updated_at: new Date() })
            .where('id', '=', operationId)
            .returningAll()
            .executeTakeFirstOrThrow()
        })
        await this.markStep(operationId, actorId, requestId, steps, 'tenant', 'succeeded')
      }

      const tenantId = row.tenant_id
      if (!tenantId)
        throw new OperationError('Tenant creation did not persist', 'TENANT_CREATE_FAILED', 500)

      return await runWithTenantBootstrapTargetContext({
        tenantId,
        actorId,
        action: async () => {
          await this.runEnsureStep(operationId, actorId, requestId, steps, 'policy', () =>
            policyService.ensureDefaultPolicy(tenantId)
          )
          await this.runEnsureStep(
            operationId,
            actorId,
            requestId,
            steps,
            'search_defaults',
            async () => {
              for (const { key, value } of newWorkspaceSettings()) {
                if (await tenantSettingsService.getSetting(tenantId, key)) continue
                await tenantSettingsService.upsertSetting({
                  tenantId,
                  key,
                  value,
                  actorId,
                  actorKind: 'platform_admin',
                  reason: 'tenant_bootstrap_default',
                  requestId,
                  correlationId: operationId,
                  // One mutation per idempotency key. The first setting keeps the key it always had.
                  idempotencyKey: key === 'search_provider' ? row.idempotency_key : `${row.idempotency_key}:${key}`,
                })
              }
              for (const capability of newWorkspaceReleases()) {
                const { effective } = await new ToolBrokerRolloutService(this.db).requestDecision({
                  tenantId,
                  ...capability,
                  idempotencyKey: `${row.idempotency_key}:${capability.capabilityId}:${capability.capabilityVersion}`,
                  toStage: 'default',
                  reason: 'A self-hosted installation starts with this function.',
                  operatorActivationOptIn: true,
                  decidedBy: actorId,
                })
                if (!effective.execution_allowed)
                  throw new OperationError(`Function ${capability.capabilityId} could not be released`, 'TENANT_RELEASE_FAILED', 500)
              }
            }
          )
          await this.runEnsureStep(operationId, actorId, requestId, steps, 'standard_team', () =>
            standardEmployeeSeedService.seedForTenant(tenantId)
          )
          await this.runEnsureStep(operationId, actorId, requestId, steps, 'runtime_profiles', () =>
            new RuntimeProfileService().ensureTenantDefaults(tenantId)
          )
          await this.runEnsureStep(
            operationId,
            actorId,
            requestId,
            steps,
            'prepared_metadata',
            () => preparedMetadataPromptRuntimeService.ensureTenantDefaults(tenantId, actorId)
          )
          await this.runEnsureStep(
            operationId,
            actorId,
            requestId,
            steps,
            'sara_prompt_defaults',
            () => getPromptService().bootstrapTenant(tenantId, actorId)
          )

          if (steps.invitation_activation.status !== 'succeeded') {
            await this.markStep(
              operationId,
              actorId,
              requestId,
              steps,
              'invitation_activation',
              'running'
            )
            const token = randomBytes(32).toString('base64url')
            const expiresAt = new Date(Date.now() + DEFAULT_INVITE_DAYS * 24 * 60 * 60 * 1000)
            await this.db.transaction().execute(async (trx) => {
              const invitation = await trx
                .insertInto('tenant_invitations' as any)
                .values({
                  tenant_id: tenantId,
                  email: row.owner_email,
                  role: 'admin',
                  token_hash: invitationTokenHash(token),
                  invited_by: actorId,
                  expires_at: expiresAt,
                  created_at: new Date(),
                  updated_at: new Date(),
                })
                .returning(['id'])
                .executeTakeFirstOrThrow()
              const activated = await trx
                .updateTable('tenant')
                .set({ status: 'active', updated_at: new Date() })
                .where('id', '=', tenantId)
                .where('status', '=', 'provisioning')
                .executeTakeFirst()
              if (Number(activated.numUpdatedRows) !== 1) {
                throw new OperationError(
                  'Tenant is no longer in provisioning state',
                  'TENANT_ACTIVATION_CONFLICT',
                  409
                )
              }
              await trx
                .updateTable('tenant_bootstrap_operation')
                .set({
                  invitation_id: invitation.id,
                  invitation_token_ciphertext: await encryptTenantBootstrapInvitationToken(token),
                  invitation_expires_at: expiresAt,
                  updated_at: new Date(),
                })
                .where('id', '=', operationId)
                .execute()
            })
            await this.markStep(
              operationId,
              actorId,
              requestId,
              steps,
              'invitation_activation',
              'succeeded'
            )
          }

          await this.markStep(operationId, actorId, requestId, steps, 'complete', 'succeeded')
          const complete = await this.db
            .updateTable('tenant_bootstrap_operation')
            .set({
              status: 'succeeded',
              current_step: 'complete',
              error_code: null,
              error_message: null,
              completed_at: new Date(),
              updated_at: new Date(),
            })
            .where('id', '=', operationId)
            .returningAll()
            .executeTakeFirstOrThrow()
          await this.appendEvent(operationId, actorId, requestId, {
            eventType: 'operation_completed',
            step: 'complete',
            status: 'succeeded',
            reason: null,
            detail: { tenant_id: tenantId },
          })
          return publicOperation(complete)
        },
      })
    } catch (error) {
      const failure = safeFailure(error)
      const current = await this.loadOperationRow(operationId)
      const steps = safeSteps(current.steps_json)
      const failedStep: TenantBootstrapStepKey = STEP_ORDER.includes(current.current_step)
        ? (current.current_step as TenantBootstrapStepKey)
        : 'tenant'
      steps[failedStep] = {
        status: 'failed',
        message: failure.message,
        updated_at: new Date().toISOString(),
      }
      const failed = await this.db
        .updateTable('tenant_bootstrap_operation')
        .set({
          status: current.tenant_id ? 'partial' : 'failed',
          steps_json: steps,
          error_code: failure.code,
          error_message: failure.message,
          updated_at: new Date(),
        })
        .where('id', '=', operationId)
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.appendEvent(operationId, actorId, requestId, {
        eventType: 'step_failed',
        step: failedStep,
        status: failed.status,
        reason: null,
        detail: { code: failure.code },
      })
      return publicOperation(failed)
    }
  }

  private async runEnsureStep(
    operationId: string,
    actorId: string,
    requestId: string,
    steps: StepStateMap,
    step: TenantBootstrapStepKey,
    action: () => Promise<unknown>
  ): Promise<void> {
    if (steps[step].status === 'succeeded') return
    await this.markStep(operationId, actorId, requestId, steps, step, 'running')
    await action()
    await this.markStep(operationId, actorId, requestId, steps, step, 'succeeded')
  }

  private async markStep(
    operationId: string,
    actorId: string,
    requestId: string,
    steps: StepStateMap,
    step: TenantBootstrapStepKey,
    status: StepStatus
  ): Promise<void> {
    steps[step] = { status, message: null, updated_at: new Date().toISOString() }
    await this.db
      .updateTable('tenant_bootstrap_operation')
      .set({ current_step: step, steps_json: steps, updated_at: new Date() })
      .where('id', '=', operationId)
      .execute()
    await this.appendEvent(operationId, actorId, requestId, {
      eventType: 'step_transition',
      step,
      status,
      reason: null,
      detail: {},
    })
  }

  private async appendEvent(
    operationId: string,
    actorId: string | null,
    requestId: string,
    event: {
      eventType: string
      step: TenantBootstrapStepKey
      status: string
      reason: string | null
      detail: Record<string, unknown>
    }
  ): Promise<void> {
    await this.db
      .insertInto('tenant_bootstrap_operation_event')
      .values({
        operation_id: operationId,
        actor_user_id: actorId,
        event_type: event.eventType,
        step_key: event.step,
        status: event.status,
        reason: event.reason,
        request_id: requestId,
        detail: event.detail,
      })
      .execute()
  }

  private async loadOperationRow(operationId: string): Promise<any> {
    const row = await this.db
      .selectFrom('tenant_bootstrap_operation')
      .selectAll()
      .where('id', '=', operationId)
      .executeTakeFirst()
    if (!row) throw new OperationError('Bootstrap operation not found', 'NOT_FOUND', 404)
    return row
  }

  private async assertTenantNameAvailable(name: string): Promise<void> {
    const existing = await this.db
      .selectFrom('tenant')
      .select('id')
      .where(sql<boolean>`lower(btrim(name)) = lower(btrim(${name}))`)
      .executeTakeFirst()
    if (existing) {
      throw new OperationError('Tenant with this name already exists', 'TENANT_NAME_CONFLICT', 409)
    }
  }
}

export const tenantBootstrapService = new TenantBootstrapService()
