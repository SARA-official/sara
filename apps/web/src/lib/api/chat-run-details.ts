import type { ChatAnsweredBy, ChatSourceOmissions } from '@sara/contracts'
import type { ReadableSourceReference } from '@sara/contracts'
import type { MemoryProvenance } from './memory-inspection'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export interface KnowledgeReceiptEntry {
  unit_id: string | null
  action: 'stored' | 'confirmed' | 'updated' | 'withdrawn' | 'rejected' | 'unconfirmed'
  activated?: boolean
  provenance?: MemoryProvenance
  limitations?: string[]
  scope?: 'thread' | 'user' | 'object' | 'tenant' | null
  derivation?: string | null
  relation?: string | null
  target_unit_id?: string | null
  subject?: { label: string | null; resolved: boolean }
  sources?: Array<{ type: string | null; id: string | null; thread_id: string | null; quote: string | null }>
  subject_unresolved?: { kind: string; name: string; candidate_count?: number }
  kind: string | null
  value: unknown
  wording?: string
  saved_at?: string
  withdrawn_at?: string
  purge_at?: string
  withdrawn_by_viewer?: boolean
  valid_from?: string
  valid_until?: string | null
  said_by?: 'owner' | 'source' | 'sara'
  fixed_rule?: { wording: string; rule_number: string; valid_from: string; valid_until: string | null }
  source: { source_message_id: string | null; thread_id: string | null; source_quote: string | null }
  error_code?: string
  missing_count?: number
  message?: string
}

export interface ChatRunDetails {
  memory_pass?: { status: 'queued' | 'running' | 'completed' | 'failed' | 'skipped' | null;
    reason?: string | null; failed_reason?: string | null; saving?: boolean; entries?: KnowledgeReceiptEntry[] | null } | null
  compactions?: Array<{
    event_id: string; occurred_at: string | null; checkpoint_id: string | null
    generation: number | null; message_count: number | null; tokens_before: number | null; tokens_after: number | null
    /** Saved checkpoint budget and trigger usage; absent historical fields stay unknown. */
    configured_threshold_tokens?: number | null; effective_threshold_tokens?: number | null
    size_counting_source?: 'estimate' | null
    trigger_count_source?: 'provider' | 'estimate' | null
    trigger_input_tokens?: number | null; trigger_cached_input_tokens?: number | null; trigger_new_input_tokens?: number | null
    replacement_kind?: 'pointers' | 'full_compaction' | 'none' | null
    note_status?: 'failed' | 'empty' | 'unfinished' | 'written' | 'sources_changed' | 'not_asked' | null
    model_window_too_small?: boolean | null
    reason: 'transcript_budget' | 'provider_context_capacity' | 'read_notes_projection' | 'read_reference_projection' | null
  }>
  answered_by?: ChatAnsweredBy | null
  source_omissions?: ChatSourceOmissions | null
  provider_calls?: ChatRunDetails['calls']
  /** Actual saved web-reader observations; absence means an older server or no web receipt. */
  web_read_history?: { reads: Array<{
    history: 'recorded' | 'access_withheld'; mode: 'search' | 'page_read' | 'unknown'; status: string | null;
    url: string | null; title: string | null; returned_count: number | null;
    ranges: Array<{ start: number; end: number; total: number }>
  }> }
  /** Post-answer safety notice; optional for older Core builds. */
  read_coverage_warning?: boolean
  understanding?: { text: string | null; delivery: 'next_call' | 'not_recorded' | 'not_applicable' } | null
  run: {
    id: string
    session_id: string | null
    source_entity_type: string | null
    source_entity_id: string | null
    run_type: string | null
    execution_mode: string | null
    stop_reason: string | null
    started_at: string | null
    finished_at: string | null
  }
  model: { configured_model_id: string | null; configured_model_label?: string | null; history: string; actual_models: string[]; actual_model_labels?: string[] }
  tokens: {
    /** Occupancy of the last MAIN dispatch, distinct from cumulative prompt usage. */
    context_used_tokens?: number | null
    cached_input_tokens?: number | null
    context_window_tokens?: number | null
    context_used_percent?: number | null
    prompt: number | null
    completion: number | null
    reasoning?: number | null
    missing_usage_calls?: number
    total_calls?: number
    source: string
    provider_usage: Array<Record<string, unknown>>
  }
  calls: Array<{
    id: string
    trace_id: string | null
    runtime_key: string | null
    workload?: string | null
    purpose_key?: string | null
    role?: 'execution' | 'helper'
    route?: 'token_plan' | 'direct' | 'typesafe'
    route_fallback?: {
      from_provider: string | null
      from_model: string | null
      http_status: number | null
      error_code: string | null
    } | null
    provider: string | null
    model: string | null
    model_label?: string | null
    protocol: string | null
    status: string | null
    stop_reason: string | null
    input_tokens: number | null
    output_tokens: number | null
    reasoning_tokens: number | null
    total_tokens: number | null
    thinking: {
      enabled: boolean | null
      reasoning_effort_configured: boolean | null
      budget: number | null
      history: string
    }
    created_at: string | null
  }>
  tools: {
    offered: Array<{ name: string | null; status: string | null; schema_hash: string | null }> | null
    withheld: Array<{ name: string | null; reason: string | null; message: string | null }> | null
    history: string
    executed: Array<Record<string, unknown> & {
      /** Saved after the answer was sent, so the answer text holds no receipt of it. */
      after_answer?: boolean
      entries?: KnowledgeReceiptEntry[]
      country?: string
      language?: string
      search_passes?: Array<{ scope: string; country: string | null; language: string }>
    }>
  }
  sources: {
    history: string
    reads: Array<{
      broker_run_id: string
      capability_id: string | null
      status: string | null
      provider: string | null
      resource: string | null
      operation: string | null
      source_refs: string[] | null
      /** Actual chat reader stages; absent for historical or non-chat reads. */
      chat_search?: { method: 'meaning_and_words' | 'words' | 'unknown'; semantic_timed_out: boolean }
      /** Optional for legacy servers. Exact saved source refs, labels only, never result bodies. */
      display_sources?: ReadableSourceReference[] | null
      history: string
    }>
  }
  knowledge: {
    history: string
    reads: Array<{
      broker_run_id: string
      capability_id: string | null
      adapter_key: string | null
      status: string | null
      schema: string | null
      enabled: boolean | null
      included_unit_count: number | null
      omitted_unit_count: number | null
      omitted_item_count: number | null
      fallback_reason: string | null
      prompt_budget_cap_chars: number | null
      created_at: string | null
    }>
  }
  settings: {
    prompt_hash: string | null
    prompt_id: string | null
    prompt_id_history: string
    policy_id: string | null
    tool_scope_hash: string | null
    semantic_tool_names: string[] | null
    history: string
  }
  completeness: { rows: string; historical_capture: string; note: string }
}

export async function fetchChatRunDetails(runId: string): Promise<ChatRunDetails> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/chat/runs/${encodeURIComponent(runId)}/details`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  if (!response.ok) throw new Error(`Run details request failed (${response.status})`)
  return (await response.json()) as ChatRunDetails
}
