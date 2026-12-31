import { Kysely, sql } from 'kysely'
import { exposedToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import type { Database } from '../../config/database'

export interface PreparedObjectDetailMappingJob {
  tenant_id: string
  object_ref_id: string
  object_type: string
  object_id: string
}

export interface PreparedObjectRecommendedToolCall {
  tool: string
  reason: string
  payload_preview: Record<string, unknown>
}

export interface PreparedObjectDetailToolMapping {
  object_type: string
  requested_tool: string
  available: boolean
  dynamic?: boolean
}

const REQUESTED_DETAIL_TOOL_BY_OBJECT_TYPE: Record<string, string> = {
  email_message: 'email_message_lookup_one',
  email_thread: 'email_thread_lookup_one',
  calendar_event: 'calendar_event_lookup_one',
  task: 'task_lookup_one',
  note: 'note_lookup_one',
  contact: 'crm_contact_lookup_one',
  company: 'company_lookup_one',
  initiative: 'initiative_lookup_one',
  initiative_goal: 'initiative_goal_lookup_one',
  initiative_deliverable: 'initiative_deliverable_lookup_one',
  ai_proposal: 'ai_proposal_lookup_one',
  agent_todo: 'employee_work_item_lookup_one',
}

const ASSET_DETAIL_TOOL = 'document_lookup_one'
const ASSET_TEXT_DETAIL_TOOL = 'document_text_read'
const CANONICAL_AGENT_TOOL_NAMES = new Set(Object.keys(exposedToolSchemas))
const TEMPORARILY_BLOCKED_DETAIL_TOOLS = new Set(['email_thread_lookup_one'])

const BASE_DETAIL_REASON =
  'Prepared metadata is deterministic only; inspect the source/detail record before final answer, ranking, or execution.'

export function canonicalAgentHasPreparedObjectDetailTool(toolName: string): boolean {
  return CANONICAL_AGENT_TOOL_NAMES.has(toolName) && !TEMPORARILY_BLOCKED_DETAIL_TOOLS.has(toolName)
}

export function listPreparedObjectDetailToolMappings(): PreparedObjectDetailToolMapping[] {
  return [
    ...Object.entries(REQUESTED_DETAIL_TOOL_BY_OBJECT_TYPE).map(([objectType, requestedTool]) => ({
      object_type: objectType,
      requested_tool: requestedTool,
      available: canonicalAgentHasPreparedObjectDetailTool(requestedTool),
    })),
    {
      object_type: 'asset',
      requested_tool: ASSET_DETAIL_TOOL,
      available: canonicalAgentHasPreparedObjectDetailTool(ASSET_DETAIL_TOOL),
      dynamic: true,
    },
    {
      object_type: 'asset',
      requested_tool: ASSET_TEXT_DETAIL_TOOL,
      available: canonicalAgentHasPreparedObjectDetailTool(ASSET_TEXT_DETAIL_TOOL),
      dynamic: true,
    },
  ]
}

function exactPayloadPreview(job: PreparedObjectDetailMappingJob, toolName: string) {
  switch (toolName) {
    case 'crm_contact_lookup_one':
      return { selector_type: 'contact_id', contact_id: job.object_id }
    case 'calendar_event_lookup_one':
      return {
        selector_type: 'event_id',
        event_id: job.object_id,
        scoped_ref_note:
          'Prepared-object runtime can convert this tenant-scoped event_id to a scoped event_ref before calling calendar_event_lookup_one.',
      }
    case 'email_message_lookup_one':
      return { selector_type: 'message_id', message_id: job.object_id }
    case 'email_thread_lookup_one':
      return { selector_type: 'thread_id', thread_id: job.object_id }
    case 'task_lookup_one':
      return { task_id: job.object_id }
    case 'note_lookup_one':
      return { note_id: job.object_id }
    case 'document_lookup_one':
      return { asset_id: job.object_id }
    case 'document_text_read':
      return { asset_id: job.object_id, include_text: true }
    case 'company_lookup_one':
      return { company_id: job.object_id }
    case 'initiative_lookup_one':
      return { initiative_id: job.object_id }
    case 'initiative_goal_lookup_one':
      return { initiative_goal_id: job.object_id }
    case 'initiative_deliverable_lookup_one':
      return { initiative_deliverable_id: job.object_id }
    case 'ai_proposal_lookup_one':
      return { proposal_id: job.object_id }
    case 'employee_work_item_lookup_one':
      return { agent_todo_id: job.object_id }
    default:
      return { object_type: job.object_type, object_id: job.object_id }
  }
}

function buildMissingToolCall(
  job: PreparedObjectDetailMappingJob,
  requestedTool: string
): PreparedObjectRecommendedToolCall {
  return {
    tool: 'missing_tool',
    reason: `${BASE_DETAIL_REASON} The requested Canonical agent runtime detail tool is not available yet.`,
    payload_preview: {
      missing_tool: requestedTool,
      reason_code: 'canonical_agent_tool_missing',
      object_type: job.object_type,
      object_id: job.object_id,
      object_ref_id: job.object_ref_id,
      expected_payload_preview: exactPayloadPreview(job, requestedTool),
    },
  }
}

function buildExactToolCall(
  job: PreparedObjectDetailMappingJob,
  toolName: string
): PreparedObjectRecommendedToolCall {
  return {
    tool: toolName,
    reason: BASE_DETAIL_REASON,
    payload_preview: exactPayloadPreview(job, toolName),
  }
}

export function buildPreparedObjectDetailToolCall(
  job: PreparedObjectDetailMappingJob,
  requestedTool: string
): PreparedObjectRecommendedToolCall {
  return canonicalAgentHasPreparedObjectDetailTool(requestedTool)
    ? buildExactToolCall(job, requestedTool)
    : buildMissingToolCall(job, requestedTool)
}

export class PreparedObjectSourceToolMappingService {
  constructor(private db: Kysely<Database>) {}

  async buildDetailToolCall(
    job: PreparedObjectDetailMappingJob
  ): Promise<PreparedObjectRecommendedToolCall> {
    const requestedTool =
      job.object_type === 'asset'
        ? await this.resolveAssetDetailTool(job)
        : (REQUESTED_DETAIL_TOOL_BY_OBJECT_TYPE[job.object_type] ?? null)

    if (!requestedTool) {
      return buildMissingToolCall(job, `${job.object_type}_lookup_one`)
    }

    return buildPreparedObjectDetailToolCall(job, requestedTool)
  }

  private async resolveAssetDetailTool(job: PreparedObjectDetailMappingJob): Promise<string> {
    const hasText = await this.assetHasExtractedText(job)
    return hasText ? ASSET_TEXT_DETAIL_TOOL : ASSET_DETAIL_TOOL
  }

  private async assetHasExtractedText(job: PreparedObjectDetailMappingJob): Promise<boolean> {
    const row = await this.db
      .selectFrom('assets as asset')
      .where('asset.work_capture_id', 'is', null)
      .innerJoin('asset_versions as version', 'version.asset_id', 'asset.id')
      .innerJoin('asset_text as text', 'text.asset_version_id', 'version.id')
      .select('text.asset_version_id')
      .where('asset.tenant_id', '=', job.tenant_id)
      .where('asset.id', '=', job.object_id)
      .where('asset.deleted_at', 'is', null)
      .where('version.deleted_at', 'is', null)
      .where(sql<boolean>`length(btrim(text.text_plain)) > 0`)
      .limit(1)
      .executeTakeFirst()

    return Boolean(row)
  }
}
