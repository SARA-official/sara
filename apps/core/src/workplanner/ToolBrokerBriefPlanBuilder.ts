import type { ToolBrokerIntent } from '../toolbroker/types'
import {
  WORKPLANNER_PLAN_VERSION,
  type WorkPlannerBudgetProfile,
  type WorkPlannerPlan,
} from './types'

export const TOOL_BROKER_BRIEF_CAPABILITY_ID = 'toolbroker.brief'
export const TOOL_BROKER_BRIEF_CAPABILITY_VERSION = '1.0.0'
export const TOOL_BROKER_BRIEF_PLAN_VERSION = 'sara.toolbroker.brief-plan.v1'

export interface ToolBrokerBriefSubject {
  entity: string
  query: string
}

export interface ToolBrokerBriefEmailRequest {
  source_key: string
  kind: 'email_retrieval'
  required?: boolean
  max_preview_records?: number
  request: {
    query_terms: string[]
    direction?: 'inbound' | 'outbound' | 'all'
    source_account_ids?: string[]
    date_range?: { from?: string; to?: string }
    mailbox_roles?: Array<'business' | 'private' | 'billing' | 'shared_alias' | 'unclassified'>
    noise_policy?: 'default' | 'opportunity_research' | 'forensic_research'
    exclude_auto_generated?: boolean
    reply_states?: string[]
    order_by?: 'relevance' | 'newest_first' | 'oldest_first'
  }
}

export interface ToolBrokerBriefSemanticConnectorRequest {
  source_key: string
  kind: 'semantic_connector_read'
  required?: boolean
  max_preview_records?: number
  semantic_intent: ToolBrokerIntent
}

export type ToolBrokerBriefSourceRequest =
  | ToolBrokerBriefEmailRequest
  | ToolBrokerBriefSemanticConnectorRequest

export interface ToolBrokerBriefPlanInput {
  subject: ToolBrokerBriefSubject
  sources: ToolBrokerBriefSourceRequest[]
  budget_profile?: Extract<WorkPlannerBudgetProfile, 'fast' | 'balanced' | 'deep'>
  result_mode?: 'preview' | 'summary'
}

const SOURCE_KEY_PATTERN = /^[a-z][a-z0-9._-]{0,47}$/

function requiredText(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`${label} is required.`)
  return normalized
}

function uniqueTrimmed(values: readonly string[], maximum: number, label: string): string[] {
  const normalized = [...new Set(values.map((value) => value.trim()).filter(Boolean))]
  if (normalized.length === 0) throw new Error(`${label} requires at least one value.`)
  if (normalized.length > maximum) throw new Error(`${label} supports at most ${maximum} values.`)
  return normalized
}

function boundedPreviewCount(value: number | undefined): number {
  if (value === undefined) return 10
  if (!Number.isInteger(value) || value < 1 || value > 20) {
    throw new Error('Each brief source supports between 1 and 20 preview records.')
  }
  return value
}

function sourceTimeout(profile: ToolBrokerBriefPlanInput['budget_profile']): number {
  if (profile === 'deep') return 120_000
  if (profile === 'balanced') return 45_000
  return 15_000
}

export function buildToolBrokerBriefPlan(input: ToolBrokerBriefPlanInput): WorkPlannerPlan {
  const subject = {
    entity: requiredText(input.subject.entity, 'Brief subject entity'),
    query: requiredText(input.subject.query, 'Brief subject query'),
  }
  if (input.sources.length < 2 || input.sources.length > 8) {
    throw new Error('A Tool Broker brief requires between 2 and 8 source requests.')
  }

  const sourceKeys = new Set<string>()
  const budgetProfile = input.budget_profile ?? 'balanced'
  const sourceNodes = input.sources.map((source) => {
    const sourceKey = requiredText(source.source_key, 'Brief source key')
    if (!SOURCE_KEY_PATTERN.test(sourceKey)) {
      throw new Error(`Invalid brief source key: ${sourceKey}`)
    }
    if (sourceKeys.has(sourceKey)) throw new Error(`Duplicate brief source key: ${sourceKey}`)
    sourceKeys.add(sourceKey)
    const maxPreviewRecords = boundedPreviewCount(source.max_preview_records)
    const commonInput = {
      operation: 'toolbroker_brief_source_read',
      source_key: sourceKey,
      source_kind: source.kind,
      required: source.required ?? false,
      subject,
      max_preview_records: maxPreviewRecords,
    }

    if (source.kind === 'email_retrieval') {
      return {
        node_key: `source_${sourceKey}`,
        node_type: 'email_retrieval' as const,
        input: {
          ...commonInput,
          request: {
            ...source.request,
            query_terms: uniqueTrimmed(source.request.query_terms, 12, 'Email query terms'),
          },
        },
        required: source.required ?? false,
        priority: 200,
        cost_class: 'medium' as const,
        latency_class: 'medium' as const,
        parallelizable: true,
        timeout_ms: sourceTimeout(budgetProfile),
        max_attempts: 2,
      }
    }

    const semanticIntent: ToolBrokerIntent = {
      ...source.semantic_intent,
      operation: 'read',
      count: Math.min(source.semantic_intent.count ?? maxPreviewRecords, maxPreviewRecords),
      coverage_goal: 'bounded',
      result_level: 'preview',
    }
    requiredText(semanticIntent.entity, `Semantic intent entity for ${sourceKey}`)
    requiredText(semanticIntent.mode, `Semantic intent mode for ${sourceKey}`)

    return {
      node_key: `source_${sourceKey}`,
      node_type: 'provider_live_read' as const,
      input: {
        ...commonInput,
        semantic_intent: semanticIntent,
      },
      required: source.required ?? false,
      priority: 200,
      cost_class: 'medium' as const,
      latency_class: 'medium' as const,
      parallelizable: true,
      timeout_ms: sourceTimeout(budgetProfile),
      max_attempts: 2,
    }
  })
  const sourceNodeKeys = sourceNodes.map((node) => node.node_key)

  return {
    version: WORKPLANNER_PLAN_VERSION,
    capability_id: TOOL_BROKER_BRIEF_CAPABILITY_ID,
    capability_version: TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
    budget_profile: budgetProfile,
    nodes: [
      ...sourceNodes,
      {
        node_key: 'final_pack',
        node_type: 'final_pack',
        depends_on: sourceNodeKeys,
        input: {
          operation: 'toolbroker_brief_final_pack',
          subject,
          source_keys: [...sourceKeys],
          source_descriptors: input.sources.map((source) => ({
            source_key: source.source_key.trim(),
            source_kind: source.kind,
            required: source.required ?? false,
          })),
          result_mode: input.result_mode ?? 'summary',
        },
        required: true,
        priority: 100,
        cost_class: 'low',
        latency_class: 'fast',
        parallelizable: false,
        timeout_ms: 15_000,
        max_attempts: 1,
      },
    ],
    metadata: {
      toolbroker_brief_plan_version: TOOL_BROKER_BRIEF_PLAN_VERSION,
      subject_entity: subject.entity,
      source_count: sourceNodes.length,
      independent_source_nodes: true,
      normalized_previews_only: true,
      raw_provider_payloads_allowed: false,
      negative_claims_from_missing_sources_allowed: false,
    },
  }
}
