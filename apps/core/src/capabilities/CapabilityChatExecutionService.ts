import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import type { Kysely } from 'kysely'
import {
  capabilityExecutionService,
  CapabilityExecutionError,
  type CapabilityExecutionResult,
} from './CapabilityExecutionService'

type CapabilityExecutor = Pick<typeof capabilityExecutionService, 'executePrivateReadonly'>

export interface CapabilityChatInjectedTool {
  tool_key: string
  display_name?: string
  tier: 'tier1' | 'tier2'
  risk_level: 'read_only' | 'mutation' | 'destructive'
}

export interface CapabilityChatToolResolveSnapshot {
  injected_tools: CapabilityChatInjectedTool[]
}

export interface CapabilityChatExecutionEvent {
  tool_key: string
  capability_id: string
  capability_version_id: string
  usage_id: string
  success: boolean
  duration_ms: number
}

export interface CapabilityChatExecutionContextResult extends CapabilityChatExecutionEvent {
  display_name: string
  output_json: unknown
  error: string | null
  resource_usage: unknown
}

export type CapabilityChatExecutionAttempt =
  | {
      status: 'disabled' | 'skipped'
      reason: string
      error_code?: string
    }
  | {
      status: 'executed'
      event: CapabilityChatExecutionEvent
      context_result: CapabilityChatExecutionContextResult
    }

interface CapabilityCatalogRow {
  tool_key: string
  display_name: string
  tenant_id: string | null
  catalog_source: 'code' | 'capability'
  status: 'active' | 'deprecated'
  risk_level: 'read_only' | 'mutation' | 'destructive'
  requires: unknown
  created_from_capability_id: string | null
  created_from_capability_version_id: string | null
}

function recordFromUnknown(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringFromUnknown(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function sanitizeForChat(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForChat(item))
  }
  if (!value || typeof value !== 'object') {
    return value
  }

  const sanitized: Record<string, unknown> = {}
  for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.toLowerCase()
    if (
      normalizedKey === 'source' ||
      normalizedKey === 'content_ref' ||
      normalizedKey === 'contentref'
    ) {
      continue
    }
    sanitized[key] = sanitizeForChat(nestedValue)
  }
  return sanitized
}

function capabilityIdsFromCatalogRow(row: CapabilityCatalogRow): {
  capabilityId: string | null
  capabilityVersionId: string | null
} {
  const requires = recordFromUnknown(row.requires)
  return {
    capabilityId:
      stringFromUnknown(requires.capability_id) ?? row.created_from_capability_id ?? null,
    capabilityVersionId:
      stringFromUnknown(requires.capability_version_id) ??
      row.created_from_capability_version_id ??
      null,
  }
}

function buildInputPayload(input: {
  userMessage: string
  selectedEntity?: Record<string, unknown> | null
}): Record<string, unknown> {
  return {
    raw_request: input.userMessage,
    items: input.selectedEntity ? [input.selectedEntity] : [],
  }
}

function buildExecutionPayload(input: {
  row: CapabilityCatalogRow
  capabilityId: string
  execution: CapabilityExecutionResult
}): Extract<CapabilityChatExecutionAttempt, { status: 'executed' }> {
  const event: CapabilityChatExecutionEvent = {
    tool_key: input.row.tool_key,
    capability_id: input.capabilityId,
    capability_version_id: input.execution.capability_version_id,
    usage_id: input.execution.usage.id,
    success: input.execution.result.success,
    duration_ms: input.execution.result.duration_ms,
  }

  return {
    status: 'executed',
    event,
    context_result: {
      ...event,
      display_name: input.row.display_name,
      output_json: sanitizeForChat(input.execution.result.output_json),
      error: input.execution.result.error,
      resource_usage: sanitizeForChat(input.execution.result.resource_usage),
    },
  }
}

export class CapabilityChatExecutionService {
  private db: Kysely<Database>
  private executionService: CapabilityExecutor

  constructor(deps?: { db?: Kysely<Database>; executionService?: CapabilityExecutor }) {
    this.db = deps?.db ?? getDatabase()
    this.executionService = deps?.executionService ?? capabilityExecutionService
  }

  async maybeExecutePromotedReadonly(input: {
    enabled: boolean
    tenantId: string
    userId: string
    userMessage: string
    selectedEntity?: Record<string, unknown> | null
    toolResolveResult: CapabilityChatToolResolveSnapshot
  }): Promise<CapabilityChatExecutionAttempt> {
    if (!input.enabled) {
      return { status: 'disabled', reason: 'flag_disabled' }
    }

    const injectedReadonlyTier2Keys = Array.from(
      new Set(
        input.toolResolveResult.injected_tools
          .filter((tool) => tool.tier === 'tier2' && tool.risk_level === 'read_only')
          .map((tool) => tool.tool_key)
          .filter((toolKey) => toolKey.length > 0)
      )
    )

    if (injectedReadonlyTier2Keys.length === 0) {
      return { status: 'skipped', reason: 'no_readonly_tier2_tool' }
    }

    const rows = await this.db
      .selectFrom('tool_catalog')
      .select([
        'tool_key',
        'display_name',
        'tenant_id',
        'catalog_source',
        'status',
        'risk_level',
        'requires',
        'created_from_capability_id',
        'created_from_capability_version_id',
      ])
      .where('tool_key', 'in', injectedReadonlyTier2Keys)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'active')
      .execute()

    const capabilityRows = rows.filter((row): row is CapabilityCatalogRow => {
      const ids = capabilityIdsFromCatalogRow(row)
      return (
        row.catalog_source === 'capability' &&
        row.tenant_id === input.tenantId &&
        row.risk_level === 'read_only' &&
        Boolean(ids.capabilityId && ids.capabilityVersionId)
      )
    })

    if (capabilityRows.length === 0) {
      return { status: 'skipped', reason: 'no_matching_capability_tool' }
    }
    if (capabilityRows.length > 1) {
      return { status: 'skipped', reason: 'ambiguous_capability_tools' }
    }

    const row = capabilityRows[0]
    const ids = capabilityIdsFromCatalogRow(row)
    if (!ids.capabilityId || !ids.capabilityVersionId) {
      return { status: 'skipped', reason: 'missing_capability_reference' }
    }

    try {
      const execution = await this.executionService.executePrivateReadonly({
        tenantId: input.tenantId,
        userId: input.userId,
        capabilityId: ids.capabilityId,
        capabilityVersionId: ids.capabilityVersionId,
        inputPayload: buildInputPayload(input),
      })

      return buildExecutionPayload({
        row,
        capabilityId: ids.capabilityId,
        execution,
      })
    } catch (error) {
      if (error instanceof CapabilityExecutionError) {
        return {
          status: 'skipped',
          reason: 'precondition_failed',
          error_code: error.code,
        }
      }

      return { status: 'skipped', reason: 'execution_error' }
    }
  }
}

export const capabilityChatExecutionService = new CapabilityChatExecutionService()
