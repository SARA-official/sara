/**
 * Chat Context Resolution Types
 *
 * Type definitions for the context resolution system.
 * Defines the data structures for tiered context loading.
 */

import { z } from 'zod'

// ============================================================================
// Enums
// ============================================================================

export enum ContextType {
  PERSON = 'contact',
  COMPANY = 'company',
  PROJECT = 'project',
  INBOX = 'inbox',
  TASK = 'task',
  NONE = 'none',
}

export enum ContextMode {
  STANDARD = 'standard', // Default: Tier 1 + Tier 2 (if intent detected)
  EXTENDED = 'extended', // Force Tier 1 + Tier 2 + Tier 3 (RAG)
  MINIMAL = 'minimal', // Tier 1 only
}

export enum ContextIntent {
  BASIC = 'basic', // Tier 1: Entity details only
  RELATIONSHIP = 'relationship', // Tier 2: + Relations, interactions
  RESEARCH = 'research', // Tier 3: + RAG knowledge fragments
  SALES = 'sales', // Tier 2: + Sales context
  SUPPORT = 'support', // Tier 2: + Support history
  UNKNOWN = 'unknown', // Will default to Tier 1
}

export enum ContextTier {
  TIER_1 = 1, // Entity details (always)
  TIER_2 = 2, // Relations, interactions, history
  TIER_3 = 3, // RAG knowledge fragments
}

export enum ClaimSource {
  DATABASE = 'db',
  SNAPSHOT = 'snapshot',
  RAG = 'rag',
  HAT = 'hat',
  SYSTEM = 'system',
}

// ============================================================================
// Core Types
// ============================================================================

export interface ContextClaim {
  id: string
  relevance: number // 0-1 score
  source: ClaimSource
  tier: ContextTier
  entity_ref: {
    type: ContextType
    id: string
  }
  text: string
  metadata?: Record<string, any>
  token_estimate?: number
}

/**
 * Structured disclosure of the one Atomic semantic resolution behind tier 3 (AU5 C11). Present
 * only when the tier-3 cell routed the request to the Atomic facade; `null`/absent means the
 * legacy path answered without an Atomic read. Working Context items live here and never in
 * `claims`. Kept loosely typed at this boundary so the chat bundle does not import the frozen
 * Atomic contract; the producing module (`AtomicUnitChatContextSemanticSource`) owns the shape.
 */
export interface ResolvedContextAtomicDisclosure {
  status: 'complete' | 'partial' | 'unavailable' | 'fallback'
  fallback_reason: string | null
  coverage: Record<
    string,
    {
      status: 'complete' | 'partial' | 'disabled' | 'unavailable'
      examined_count: number
      eligible_count: number
      returned_count: number
      limitations: readonly string[]
    }
  > | null
  omissions: ReadonlyArray<{
    selector: string
    reason_code: string
    count: number
    resumable: boolean
    continuation_ref: string | null
  }>
  continuations: Partial<Record<string, string>>
  working_context: ReadonlyArray<{
    item_id: string
    kind: string
    content: string
    runtime_ref: string
    observed_at: string
    instruction_authority: false
  }>
  trace_ref: string | null
  broker_run_id: string | null
}

export interface ResolvedContextBundle {
  context_type: ContextType
  context_id: string | null
  intent: ContextIntent
  tier: ContextTier
  claims: ContextClaim[]
  token_count: number
  metadata: {
    resolved_at: Date
    cache_hit: boolean
    snapshot_used: boolean
    rag_used: boolean
  }
  atomic?: ResolvedContextAtomicDisclosure | null
}

export interface ContextResolutionRequest {
  tenant_id: string
  user_id?: string
  context_type: ContextType
  context_id?: string
  hat_id?: string
  mode?: ContextMode
  message?: string // Last user message for intent detection
  conversation_history?: Array<{
    role: 'user' | 'assistant'
    content: string
    timestamp: Date
  }>
}

export interface ContextResolutionOptions {
  force_refresh?: boolean // Bypass cache
  max_tokens?: number // Override default budget
  include_rag?: boolean // Force include/exclude RAG
  as_of?: Date // Server-owned snapshot time shared by legacy/AU shadow reads
  atomic_unit_cohort?: 'control' | 'canary' // Server-selected rollout cohort
}

// ============================================================================
// Snapshot Types
// ============================================================================

export interface ContactSnapshot {
  id: string
  contact_id: string
  version: number
  summary: string | null
  next_action: string | null
  confidence: number | null
  diff: any
  last_interaction_id: string | null
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export interface ProjectSnapshot {
  id: string
  project_id: string
  version: number
  summary: string | null
  next_action: string | null
  confidence: number | null
  diff: any
  last_interaction_id: string | null
  tenant_id: string
  created_at: Date
  updated_at: Date
}

// ============================================================================
// RAG Types
// ============================================================================

export interface KnowledgeFragment {
  id: string
  scope: string
  reference_id: string | null
  last_modified_by_agent_id: string | null
  content: string
  embedding: any // pgvector type
  importance_score: number
  source: string
  last_used_at: Date | null
  usage_count: number
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export interface VectorSearchResult {
  fragment: KnowledgeFragment
  similarity: number
}

// ============================================================================
// Validation Schemas
// ============================================================================

export const ContextResolutionRequestSchema = z.object({
  tenant_id: z.string().uuid(),
  user_id: z.string().uuid().optional(),
  context_type: z.nativeEnum(ContextType),
  context_id: z.string().uuid().optional(),
  hat_id: z.string().uuid().optional(),
  mode: z.nativeEnum(ContextMode).optional(),
  message: z.string().optional(),
  conversation_history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string(),
        timestamp: z.date(),
      })
    )
    .optional(),
})

export const ResolvedContextBundleSchema = z.object({
  context_type: z.nativeEnum(ContextType),
  context_id: z.string().uuid().nullable(),
  intent: z.nativeEnum(ContextIntent),
  tier: z.nativeEnum(ContextTier),
  claims: z.array(
    z.object({
      id: z.string(),
      relevance: z.number().min(0).max(1),
      source: z.nativeEnum(ClaimSource),
      tier: z.nativeEnum(ContextTier),
      entity_ref: z.object({
        type: z.nativeEnum(ContextType),
        id: z.string().uuid(),
      }),
      text: z.string(),
      metadata: z.record(z.string(), z.any()).optional(),
      token_estimate: z.number().optional(),
    })
  ),
  token_count: z.number(),
  metadata: z.object({
    resolved_at: z.date(),
    cache_hit: z.boolean(),
    snapshot_used: z.boolean(),
    rag_used: z.boolean(),
  }),
  atomic: z
    .object({
      status: z.enum(['complete', 'partial', 'unavailable', 'fallback']),
      fallback_reason: z.string().nullable(),
      coverage: z
        .record(
          z.string(),
          z.object({
            status: z.enum(['complete', 'partial', 'disabled', 'unavailable']),
            examined_count: z.number().int().nonnegative(),
            eligible_count: z.number().int().nonnegative(),
            returned_count: z.number().int().nonnegative(),
            limitations: z.array(z.string()),
          })
        )
        .nullable(),
      omissions: z.array(
        z.object({
          selector: z.string(),
          reason_code: z.string(),
          count: z.number().int().nonnegative(),
          resumable: z.boolean(),
          continuation_ref: z.string().nullable(),
        })
      ),
      continuations: z.record(z.string(), z.string()),
      working_context: z.array(
        z.object({
          item_id: z.string(),
          kind: z.string(),
          content: z.string(),
          runtime_ref: z.string(),
          observed_at: z.string(),
          instruction_authority: z.literal(false),
        })
      ),
      trace_ref: z.string().nullable(),
      broker_run_id: z.string().nullable(),
    })
    .nullable()
    .optional(),
})
