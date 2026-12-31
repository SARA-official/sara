import { createHash } from 'node:crypto'
import type { CoreEngineRequestContext } from '../types'

export const BOARD_SCHEMA_APPROVAL_INTENTS = [
  'boards.entity_types.create',
  'boards.entity_types.update',
  'boards.entity_types.archive',
  'boards.fields.create',
  'boards.fields.update',
  'boards.fields.archive',
  'boards.field_options.replace',
] as const

export const BOARD_SCHEMA_CONFIRM_EXECUTABLE_INTENTS = [
  'boards.entity_types.create',
  'boards.entity_types.update',
  'boards.entity_types.archive',
  'boards.fields.create',
  'boards.fields.update',
  'boards.fields.archive',
  'boards.field_options.replace',
] as const

export type BoardSchemaApprovalIntent = (typeof BOARD_SCHEMA_APPROVAL_INTENTS)[number]

export const BOARD_FIELD_SCHEMA_CHAT_INTENTS = [
  'boards.fields.create',
  'boards.fields.update',
  'boards.fields.archive',
  'boards.field_options.replace',
] as const

export type BoardFieldSchemaChatIntent = (typeof BOARD_FIELD_SCHEMA_CHAT_INTENTS)[number]

export type BoardSchemaChatRequestContext = Pick<
  CoreEngineRequestContext,
  'authenticatedTenantId' | 'authenticatedUserId' | 'authenticatedChatTurnId' | 'actorContext'
>

export interface BoardSchemaExecutionIdentity {
  source: string
  lane: string
  intent: string
  tenantId: string
  principalType: string
  principalId: string
  actorType: string
  actorId: string
  expectedSchemaVersion?: unknown
  executionMode?: string
  approvalRequested?: boolean
  requestContext?: BoardSchemaChatRequestContext
}

/**
 * A canonical Chat run is allowed to author Board fields only on behalf of the authenticated
 * human who initiated it. The owner remains the CoreEngine principal/actor; the separately
 * attributed SARA agent comes from trusted in-process request context, never model payload.
 */
export function boardSchemaChatAgentAttribution(
  identity: Pick<
    BoardSchemaExecutionIdentity,
    | 'source'
    | 'tenantId'
    | 'principalType'
    | 'principalId'
    | 'actorType'
    | 'actorId'
    | 'requestContext'
  >
): string | null {
  const requestContext = identity.requestContext
  const agentContext = requestContext?.actorContext
  if (
    identity.source !== 'chat' ||
    identity.principalType !== 'human' ||
    identity.actorType !== 'user' ||
    identity.actorId !== identity.principalId ||
    requestContext?.authenticatedTenantId !== identity.tenantId ||
    requestContext.authenticatedUserId !== identity.principalId ||
    typeof requestContext.authenticatedChatTurnId !== 'string' ||
    requestContext.authenticatedChatTurnId.trim().length === 0 ||
    agentContext?.source !== 'canonical-agent' ||
    agentContext.actorType !== 'ai_employee' ||
    agentContext.tenantId !== identity.tenantId ||
    typeof agentContext.actorId !== 'string' ||
    agentContext.actorId.trim().length === 0
  ) {
    return null
  }
  return agentContext.actorId
}

export function isExactBoardSchemaVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function boardSchemaTypeAdminAllowed(
  tenantId: string,
  access: { tenantId?: string; tenantRole?: string; isPlatformAdmin: boolean }
): boolean {
  return access.tenantId === tenantId && (access.tenantRole === 'admin' || access.isPlatformAdmin)
}

export function isBoardFieldSchemaChatIntent(value: string): value is BoardFieldSchemaChatIntent {
  return (BOARD_FIELD_SCHEMA_CHAT_INTENTS as readonly string[]).includes(value)
}

export function boardSchemaAuthoringExecutionAllowed(
  identity: BoardSchemaExecutionIdentity
): boolean {
  const directHumanUi =
    identity.source === 'ui' &&
    identity.lane === 'execution' &&
    identity.principalType === 'human' &&
    identity.actorType === 'user'

  if (directHumanUi) return true

  return (
    identity.lane === 'execution' &&
    (isBoardFieldSchemaChatIntent(identity.intent) ||
      (identity.intent.startsWith('boards.entity_types.') &&
        isBoardSchemaApprovalIntent(identity.intent) &&
        identity.executionMode === 'dry_run' && identity.approvalRequested === true)) &&
    isExactBoardSchemaVersion(identity.expectedSchemaVersion) &&
    boardSchemaChatAgentAttribution(identity) !== null
  )
}

/** Manifest Apply is a reviewed import, and its source identity must resolve to the human actor. */
export function boardManifestApplyExecutionAllowed(
  identity: BoardSchemaExecutionIdentity
): boolean {
  return (
    identity.intent === 'boards.import_manifest' &&
    identity.actorId === identity.principalId &&
    identity.requestContext?.authenticatedTenantId === identity.tenantId &&
    identity.requestContext?.authenticatedUserId === identity.principalId &&
    boardSchemaAuthoringExecutionAllowed(identity)
  )
}

export const BOARD_SCHEMA_APPROVAL_TTL_MS = 30 * 60 * 1000

export interface BoardSchemaApprovalBinding {
  readonly schema: 'sara.board-schema-approval.v1'
  readonly tenant_id: string
  readonly principal_type: 'human'
  readonly principal_id: string
  readonly source: 'ui' | 'chat'
  readonly lane: 'execution'
  readonly intent: BoardSchemaApprovalIntent
  readonly payload_hash: string
  readonly observed_schema_version: number
  readonly expires_at: string
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)])
    )
  }
  return value
}

export function isBoardSchemaApprovalIntent(value: string): value is BoardSchemaApprovalIntent {
  return (BOARD_SCHEMA_APPROVAL_INTENTS as readonly string[]).includes(value)
}

export function isBoardSchemaConfirmExecutableIntent(value: string): boolean {
  return (BOARD_SCHEMA_CONFIRM_EXECUTABLE_INTENTS as readonly string[]).includes(value)
}

export function boardSchemaPayloadHash(payload: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)))
    .digest('hex')
}

export function createBoardSchemaApprovalBinding(input: {
  tenantId: string
  principalId: string
  intent: BoardSchemaApprovalIntent
  payload: Record<string, unknown>
  observedSchemaVersion: number
  source?: 'ui' | 'chat'
  now?: Date
}): BoardSchemaApprovalBinding {
  const now = input.now ?? new Date()
  return {
    schema: 'sara.board-schema-approval.v1',
    tenant_id: input.tenantId,
    principal_type: 'human',
    principal_id: input.principalId,
    source: input.source ?? 'ui',
    lane: 'execution',
    intent: input.intent,
    payload_hash: boardSchemaPayloadHash(input.payload),
    observed_schema_version: input.observedSchemaVersion,
    expires_at: new Date(now.getTime() + BOARD_SCHEMA_APPROVAL_TTL_MS).toISOString(),
  }
}

export function isBoardSchemaApprovalBinding(value: unknown): value is BoardSchemaApprovalBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const binding = value as Record<string, unknown>
  return (
    binding.schema === 'sara.board-schema-approval.v1' &&
    typeof binding.tenant_id === 'string' &&
    binding.principal_type === 'human' &&
    typeof binding.principal_id === 'string' &&
    (binding.source === 'ui' || binding.source === 'chat') &&
    binding.lane === 'execution' &&
    typeof binding.intent === 'string' &&
    isBoardSchemaApprovalIntent(binding.intent) &&
    typeof binding.payload_hash === 'string' &&
    /^[a-f0-9]{64}$/.test(binding.payload_hash) &&
    Number.isInteger(binding.observed_schema_version) &&
    Number(binding.observed_schema_version) >= 0 &&
    typeof binding.expires_at === 'string' &&
    Number.isFinite(Date.parse(binding.expires_at))
  )
}
