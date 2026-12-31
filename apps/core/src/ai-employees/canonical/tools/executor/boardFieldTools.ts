import { protectCredentialsInWorkspaceText } from './credentialReference'
import { createHash, randomUUID } from 'node:crypto'
import { coreEngine } from '../../../../coreengine/coreEngine'
import { entitySchemaService } from '../../../../services/EntitySchemaService'
import { hasPlannerQuestionTurnSource } from '../../../../services/chat/PlannerQuestionCarrier'
import {
  executionError,
  notFoundError,
  validationError,
  type CanonicalAgentExecutorContext,
} from './shared'

type BoardFieldToolName =
  | 'board_field_create'
  | 'board_field_update'
  | 'board_field_archive'
  | 'board_field_options_replace'

type BoardFieldIntent =
  | 'boards.entity_types.create'
  | 'boards.entity_types.update'
  | 'boards.entity_types.archive'
  | 'boards.fields.create'
  | 'boards.fields.update'
  | 'boards.fields.archive'
  | 'boards.field_options.replace'

const BOARD_FIELD_TOOLS: Record<
  BoardFieldToolName,
  { intent: BoardFieldIntent; fields: string[] }
> = {
  board_field_create: {
    intent: 'boards.fields.create',
    fields: [
      'entity_type_id',
      'expected_schema_version',
      'board_id',
      'key',
      'name',
      'description',
      'field_type',
      'scope',
      'is_required',
      'is_unique',
      'default_value',
      'validation_json',
      'config_json',
      'sort_order',
      'options',
    ],
  },
  board_field_update: {
    intent: 'boards.fields.update',
    fields: [
      'field_id',
      'expected_schema_version',
      'name',
      'description',
      'is_required',
      'is_unique',
      'default_value',
      'validation_json',
      'config_json',
      'sort_order',
    ],
  },
  board_field_archive: {
    intent: 'boards.fields.archive',
    fields: ['field_id', 'expected_schema_version'],
  },
  board_field_options_replace: {
    intent: 'boards.field_options.replace',
    fields: ['field_id', 'expected_schema_version', 'options'],
  },
}

const TYPE_SCHEMA_TOOLS: Partial<Record<BoardFieldToolName, { intent: BoardFieldIntent; fields: string[] }>> = {
  board_field_create: {
    intent: 'boards.entity_types.create',
    fields: ['key', 'name_singular', 'name_plural', 'description', 'icon', 'color', 'title_field'],
  },
  board_field_update: {
    intent: 'boards.entity_types.update',
    fields: ['entity_type_id', 'name_singular', 'name_plural', 'description', 'icon', 'color', 'title_field_id'],
  },
  board_field_archive: {
    intent: 'boards.entity_types.archive', fields: ['entity_type_id'],
  },
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

export function canonicalBoardFieldIdempotencyKey(
  input: CanonicalAgentExecutorContext['input'],
  toolName: BoardFieldToolName,
  payload: Record<string, unknown>
): string | null {
  const runtime = input.runtime
  const stepIdentity = runtime?.stepId?.trim() || runtime?.toolCallId?.trim() || null
  if (!input.userId || !runtime?.sessionId || !runtime.runId || !stepIdentity) return null

  return createHash('sha256')
    .update(
      stableJson({
        tenant_id: input.tenantId,
        requesting_user_id: input.userId,
        session_id: runtime.sessionId,
        run_id: runtime.runId,
        chat_turn_id: runtime.chatTurnId?.trim() || null,
        step_id: stepIdentity,
        tool_name: toolName,
        payload,
      })
    )
    .digest('hex')
}

function projectPayload(
  tool: { fields: string[] },
  input: Record<string, unknown>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const field of tool.fields) {
    if (Object.prototype.hasOwnProperty.call(input, field)) payload[field] = input[field]
  }
  // Confirmation is a mechanical CoreEngine intent contract for an explicit Chat tool call. It is
  // never model-owned and this path does not request a second approval click.
  payload.confirmed = true
  return payload
}

export async function executeCanonicalAgentBoardFieldTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const toolName = String(ctx.input.toolName) as BoardFieldToolName
  let tool = BOARD_FIELD_TOOLS[toolName]
  if (!tool) return null

  if (!ctx.input.userId || await hasPlannerQuestionTurnSource(ctx.db, ctx.input)) {
    return validationError('Board field changes require the authenticated requesting owner.')
  }
  const chatTurnId = ctx.input.runtime?.chatTurnId?.trim()
  if (!chatTurnId) {
    return validationError('Board field changes require an explicit current Chat turn.')
  }
  if (!ctx.parsed.data || typeof ctx.parsed.data !== 'object' || Array.isArray(ctx.parsed.data)) {
    return validationError('Board field changes require a validated field payload.')
  }

  const sourcePayload = ctx.parsed.data as Record<string, unknown>
  // Reuse the existing type-intent payloads directly, without a second command envelope.
  const typeProposal = toolName === 'board_field_create'
    ? typeof sourcePayload.name_singular === 'string'
    : toolName !== 'board_field_options_replace' && typeof sourcePayload.entity_type_id === 'string'
  if (typeProposal) tool = TYPE_SCHEMA_TOOLS[toolName]!
  const schemaProposal = typeProposal || toolName === 'board_field_options_replace'
  const protectedText = !typeProposal && (toolName === 'board_field_create' || toolName === 'board_field_update')
    ? await protectCredentialsInWorkspaceText(ctx, Object.fromEntries(['name', 'description', 'default_value']
      .filter(key => Object.prototype.hasOwnProperty.call(sourcePayload, key)).map(key => [key, sourcePayload[key]])))
    : { fields: {}, replaced: false }
  const payload = projectPayload(tool, { ...sourcePayload, ...protectedText.fields })
  if (tool.intent === 'boards.entity_types.create' && payload.title_field === undefined) {
    payload.title_field = { key: 'title', name: 'Title' }
  }
  // Board Chat commonly returns the Board id for both fields. The schema service needs the
  // Board's primary entity type, so resolve it from the authenticated tenant's active Board
  // before deriving retry identity or observing a schema version.
  if (
    toolName === 'board_field_create' &&
    typeof payload.board_id === 'string' &&
    payload.entity_type_id === payload.board_id
  ) {
    const board = await ctx.db
      .selectFrom('task_board')
      .select(['primary_entity_type_id'])
      .where('id', '=', payload.board_id)
      .where('tenant_id', '=', ctx.input.tenantId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!board) return notFoundError('Board not found in this tenant or is archived.')
    if (!board.primary_entity_type_id) {
      return validationError('Board has no primary entity type and cannot accept fields.')
    }
    payload.entity_type_id = board.primary_entity_type_id
  }
  // Retry identity is fixed before observing the mutable schema version. Otherwise the same
  // recovered tool step could create a second write after its first write advanced the version.
  const identityPayload = { ...payload }
  for (const key of Object.keys(protectedText.fields)) identityPayload[key] = sourcePayload[key]
  const idempotencyKey = canonicalBoardFieldIdempotencyKey(ctx.input, toolName, identityPayload)
  if (!idempotencyKey) {
    return validationError(
      'Board field changes require durable session, run, and step identity for idempotency.'
    )
  }
  // The provider-visible registry strips `expected_*` fields. Read the current exact version
  // server-side, then let CoreEngine's compare-and-set refuse any intervening schema change.
  if (payload.expected_schema_version === undefined) {
    payload.expected_schema_version = await entitySchemaService.observeApprovalSchemaVersion(
      ctx.input.tenantId,
      tool.intent,
      payload
    )
  }
  const expectedSchemaVersion = payload.expected_schema_version
  if (
    typeof expectedSchemaVersion !== 'number' ||
    !Number.isInteger(expectedSchemaVersion) ||
    expectedSchemaVersion < 0
  ) {
    return validationError('Board field changes require the exact current schema version.')
  }
  const traceId = randomUUID()
  const result = await coreEngine.execute(
    {
      source: 'chat',
      ...(schemaProposal ? { execution_mode: 'dry_run' as const, dry_run_approval_requested: true } : {}),
      lane: 'execution',
      tenant_id: ctx.input.tenantId,
      actor: { type: 'user', id: ctx.input.userId },
      principal_type: 'human',
      principal_id: ctx.input.userId,
      active_hat_id: ctx.input.runtime?.activeHatId ?? null,
      idempotency_key: idempotencyKey,
      raw_intent: { intent: tool.intent, payload },
    },
    {
      traceId,
      authenticatedTenantId: ctx.input.tenantId,
      authenticatedUserId: ctx.input.userId,
      authenticatedChatTurnId: chatTurnId,
      actorContext: {
        traceId,
        source: 'canonical-agent',
        actorType: 'ai_employee',
        actorId: ctx.input.agentId,
        tenantId: ctx.input.tenantId,
      },
    }
  )

  if (schemaProposal) {
    if (!['success', 'needs_input'].includes(result.status) || result.gate !== 'confirm' ||
      result.execution?.status !== 'noop' || result.execution.mutation_count !== 0 || !result.action_log_id) {
      return executionError(result.errors?.[0]?.message || 'The schema proposal could not be prepared.')
    }
    return JSON.stringify({
      status: 'awaiting_confirmation',
      action_log_id: result.action_log_id,
      approval_id: result.action_log_id,
      approval_href: `/approvals?approval=${encodeURIComponent(result.action_log_id)}`,
      human_confirmation_required: true,
      mutation_count: 0,
      intent: tool.intent,
      preview: payload,
    })
  }

  const output = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item && typeof item === 'object' && item.type === `${tool.intent}.result`
  )
  if (
    result.status !== 'success' ||
    result.gate !== 'confirm' ||
    result.execution?.status !== 'executed' ||
    !output
  ) {
    return executionError(
      result.errors?.[0]?.message || 'Board field change did not complete through CoreEngine.'
    )
  }

  return JSON.stringify(
    {
      action_log_id: result.action_log_id,
      ...(protectedText.replaced ? { credential_notice: 'Credential values were replaced with references.' } : {}),
      status: result.status,
      gate: result.gate,
      execution: result.execution,
      result: output,
    },
    null,
    2
  )
}
