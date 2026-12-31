import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export interface KnowledgeRecordRow {
  id: string
  record_type: string
  generation_mode: 'auto' | 'signal_gated' | 'manual' | 'curated'
  primary_entity_type: string | null
  primary_entity_id: string | null
  title: string | null
  summary_short: string | null
  summary_long: string | null
  status_text: string | null
  language: string | null
  importance_score: number | null
  confidence_score: number | null
  freshness_score: number | null
  source_count: number
  facts?: unknown[]
  decisions?: unknown[]
  action_items?: unknown[]
  risks?: unknown[]
  opportunities?: unknown[]
  entity_refs?: unknown[]
  generated_at: string
  updated_at: string
  metadata_json?: Record<string, unknown> | null
}

export interface KnowledgeLinkRow {
  id: string
  entity_type: string
  entity_id: string
  relation_type: string
  confidence_score: number | null
  is_primary: boolean
}

export interface KnowledgeEvidenceRow {
  id: string
  source_entity_type: string
  source_entity_id: string
  evidence_role: string
  signal_score: number | null
  snippet_preview: string | null
}

export interface EntityKnowledgePayload {
  record: KnowledgeRecordRow
  links: KnowledgeLinkRow[]
  evidence: KnowledgeEvidenceRow[]
}

export interface KnowledgeJobRow {
  id: string
  job_type: 'refresh_entity' | 'backfill_legacy'
  entity_type: string | null
  entity_id: string | null
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'cancelled'
  progress_percentage: number
  processed_items: number
  total_items: number
  error_message: string | null
  metadata_json: Record<string, unknown> | null
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
}

export interface KnowledgeOverviewBucket {
  key: string
  total_records: number
  current_records: number
  stale_current_records: number
}

export type KnowledgeWriterControlStatus =
  | {
      state: 'available'
      stage: 'legacy_primary' | 'shadow' | 'compatibility_primary' | 'writer_freeze'
    }
  | { state: 'unknown'; reason: 'not_configured' }
  | { state: 'error'; code: string }
  | { state: 'not_applicable' }

export interface KnowledgePrimaryEntityBucket extends KnowledgeOverviewBucket {
  /** Optional while an already-loaded page retains an overview response from before this field. */
  writer_control?: KnowledgeWriterControlStatus
}

export interface KnowledgeRecordOriginRow {
  id: string
  record_type: string
  primary_entity_id: string | null
  projection_origin: string | null
}

export interface KnowledgeRecordOriginPage {
  family: string
  records: KnowledgeRecordOriginRow[]
  observed_at: string
  next_cursor: string | null
}

function isKnowledgeRecordOriginPage(
  value: unknown,
  family: string
): value is KnowledgeRecordOriginPage {
  if (!value || typeof value !== 'object') return false
  const page = value as Partial<KnowledgeRecordOriginPage>
  return (
    page.family === family &&
    typeof page.observed_at === 'string' &&
    (page.next_cursor === null ||
      (typeof page.next_cursor === 'string' && page.next_cursor.length > 0)) &&
    Array.isArray(page.records) &&
    page.records.every(
      (record) =>
        Boolean(record) &&
        typeof record.id === 'string' &&
        typeof record.record_type === 'string' &&
        (record.primary_entity_id === null || typeof record.primary_entity_id === 'string') &&
        (record.projection_origin === null || typeof record.projection_origin === 'string')
    )
  )
}

export interface KnowledgeOverview {
  total_records: number
  current_records: number
  stale_current_records: number
  fresh_current_records: number
  invalidated_records: number
  total_embeddings: number
  current_embeddings: number
  total_traces: number
  latest_generated_at: string | null
  embedding_runtime: {
    ready: boolean
    reason: 'active_embedding_runtime' | 'no_active_embedding_runtime' | 'no_user_context'
    provider: string | null
    model: string
    policy: string
  }
  generation_prompt: {
    version: string
    text: string
  }
  jobs: {
    total: number
    pending: number
    running: number
    completed: number
    failed: number
    skipped: number
    refresh_entity: number
    backfill_legacy: number
  }
  embedding_batches: {
    total: number
    pending: number
    running: number
    completed: number
    failed: number
    cancelled: number
  }
  by_record_type: KnowledgeOverviewBucket[]
  by_primary_entity_type: KnowledgePrimaryEntityBucket[]
}

export interface KnowledgeEmbeddingBatchRow {
  id: string
  knowledge_job_id: string | null
  scope: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  embedding_provider: string
  embedding_model: string
  completion_window: string
  total_records: number
  eligible_records: number
  processed_records: number
  embedded_records: number
  failed_records: number
  total_segments: number
  completed_segments: number
  failed_segments: number
  progress_percentage: number
  error_message: string | null
  metadata_json: Record<string, unknown> | null
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const baseUrl = getApiBaseUrl()
  if (init.signal?.aborted) throw new DOMException('The request was cancelled.', 'AbortError')
  const authHeaders = init.signal
    ? await new Promise<Awaited<ReturnType<typeof getAuthHeaders>>>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('The request was cancelled.', 'AbortError'))
        init.signal!.addEventListener('abort', onAbort, { once: true })
        getAuthHeaders().then(
          (headers) => {
            init.signal!.removeEventListener('abort', onAbort)
            resolve(headers)
          },
          (error) => {
            init.signal!.removeEventListener('abort', onAbort)
            reject(error)
          }
        )
      })
    : await getAuthHeaders()
  const hasBody = init.body !== undefined
  const headers: Record<string, string> = {
    ...(authHeaders as Record<string, string>),
    ...((init.headers as Record<string, string> | undefined) || {}),
  }

  if (!hasBody) {
    delete headers['Content-Type']
  }

  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers,
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `Request failed: ${response.status}`)
  }

  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export async function getEntityKnowledge(
  entityType: string,
  entityId: string
): Promise<EntityKnowledgePayload[]> {
  const response = await requestJson<{ records?: unknown }>(
    `/api/knowledge/entity/${entityType}/${entityId}`
  )
  if (!response || typeof response !== 'object' || !Array.isArray(response.records)) {
    throw new Error('Invalid knowledge entity response: records must be an array.')
  }
  return response.records as EntityKnowledgePayload[]
}

export async function getKnowledgeOverview(signal?: AbortSignal): Promise<KnowledgeOverview> {
  const response = await requestJson<{ overview: KnowledgeOverview }>(`/api/knowledge/overview`, {
    signal,
  })
  return response.overview
}

export async function getKnowledgeRecordOriginPage(
  family: string,
  cursor?: string | null
): Promise<KnowledgeRecordOriginPage> {
  const search = new URLSearchParams({ origin_family: family })
  if (cursor) search.set('origin_cursor', cursor)
  const response = await requestJson<{ record_origins?: unknown }>(
    `/api/knowledge/overview?${search}`
  )
  if (!isKnowledgeRecordOriginPage(response.record_origins, family)) {
    throw new Error('Knowledge origin page is unavailable or incomplete.')
  }
  return response.record_origins
}

export async function queueEntityKnowledgeRefresh(
  entityType: string,
  entityId: string,
  generationMode?: 'auto' | 'signal_gated' | 'manual' | 'curated'
): Promise<KnowledgeJobRow> {
  const response = await requestJson<{ job: KnowledgeJobRow }>(
    `/api/knowledge/entity/${entityType}/${entityId}/refresh`,
    {
      method: 'POST',
      body: JSON.stringify({ mode: 'async', generation_mode: generationMode }),
    }
  )
  return response.job
}

export async function generateEntityDetailEmbeddings(
  entityType: string,
  entityId: string
): Promise<{ ok: boolean; record_count: number; embedded_record_count: number; tier: 'detail' }> {
  return requestJson(`/api/knowledge/entity/${entityType}/${entityId}/detail-embeddings`, {
    method: 'POST',
  })
}

export async function listKnowledgeJobs(params?: {
  entityType?: string
  entityId?: string
  limit?: number
}): Promise<KnowledgeJobRow[]> {
  const search = new URLSearchParams()
  if (params?.entityType) search.set('entity_type', params.entityType)
  if (params?.entityId) search.set('entity_id', params.entityId)
  if (params?.limit) search.set('limit', String(params.limit))
  const suffix = search.toString() ? `?${search.toString()}` : ''
  const response = await requestJson<{ jobs: KnowledgeJobRow[] }>(`/api/knowledge/jobs${suffix}`)
  return response.jobs || []
}

export async function enqueueKnowledgeBackfill(
  scope: 'all' | 'knowledge_fragment' | 'legacy_ai_summaries' | 'semantic_memory_seed' = 'all',
  processingMode: 'batch' | 'single' = 'batch'
): Promise<KnowledgeJobRow> {
  const response = await requestJson<{ job: KnowledgeJobRow }>(`/api/knowledge/backfill`, {
    method: 'POST',
    body: JSON.stringify({ scope, processing_mode: processingMode }),
  })
  return response.job
}

export async function listKnowledgeEmbeddingBatches(
  limit = 20
): Promise<KnowledgeEmbeddingBatchRow[]> {
  const suffix = `?limit=${encodeURIComponent(String(limit))}`
  const response = await requestJson<{ batches: KnowledgeEmbeddingBatchRow[] }>(
    `/api/knowledge/embedding-batches${suffix}`
  )
  return response.batches || []
}

export async function cancelKnowledgeJob(id: string): Promise<KnowledgeJobRow> {
  const response = await requestJson<{ job: KnowledgeJobRow }>(`/api/knowledge/jobs/${id}/cancel`, {
    method: 'POST',
  })
  return response.job
}
export interface KnowledgeLabContactSearchResult {
  id: string
  label: string
  primary_email: string | null
  extra_emails: string[]
  company_names: string[]
  has_general: boolean
  has_latest_status: boolean
}

export interface KnowledgeLabInventoryGroup {
  key: string
  title: string
  description: string
  directness: 'direct' | 'indirect'
  count: number
  default_tier: 'primary' | 'supporting' | 'weak' | 'off'
  items: Array<Record<string, unknown>>
}

export interface KnowledgeLabGraphNode {
  id: string
  node_type: string
  label: string
  subtitle: string | null
  directness: 'direct' | 'supporting' | 'indirect'
  signal_band: 'high' | 'medium' | 'low'
  signal_strength: number
  why_included: string
}

export interface KnowledgeLabGraphEdge {
  id: string
  source: string
  target: string
  edge_type: string
  directness: 'direct' | 'supporting' | 'indirect'
  signal_strength: number
  why_included: string
  time_window: string | null
}

export type KnowledgeLabTier = 'primary' | 'supporting' | 'weak' | 'off'

export interface KnowledgeLabItemOverride {
  include?: boolean
  tier?: KnowledgeLabTier
}

export interface KnowledgeLabSourceRules {
  recencyDays?: number | null
  minSignalStrength?: number | null
  includeIndirect?: boolean
  includeLowSignalOneOffEmails?: boolean
  minConversationMessages?: number | null
  oneOffHighSignalThreshold?: number | null
  workstreamMergeStrictness?: 'strict' | 'balanced' | 'aggressive'
  cohortMinSharedThreads?: number | null
  graphMinStrength?: number | null
}

export interface KnowledgeLabSourceConfig {
  source_groups?: Record<string, KnowledgeLabTier>
  context_caps?: Record<string, number>
  item_overrides?: Record<string, KnowledgeLabItemOverride>
  rules?: KnowledgeLabSourceRules
}

export interface KnowledgeRecipeRow {
  id: string
  entity_type: string
  recipe_type: 'general' | 'latest_status'
  name: string
  description: string | null
  is_personal: boolean
  is_active_default: boolean
  base_prompt_version: string
  custom_prompt: string | null
  selected_model: string | null
  source_groups_json: Record<string, unknown>
  context_caps_json: Record<string, unknown>
  item_overrides_json: Record<string, unknown>
  notes: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

export interface KnowledgeSourceRecipeRow {
  id: string
  entity_type: string
  name: string
  description: string | null
  is_personal: boolean
  is_active_default: boolean
  source_groups_json: Record<string, unknown>
  context_caps_json: Record<string, unknown>
  item_overrides_json: Record<string, unknown>
  rules_json: Record<string, unknown>
  notes: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

export interface KnowledgeLabPromptCatalogEntry {
  recipe_type: 'general' | 'latest_status'
  version: string
  text: string
}

export interface KnowledgeLabInventoryPayload {
  contact: {
    id: string
    label: string
    primary_email: string | null
    known_emails: string[]
    company_names: string[]
    inferred_company_names: string[]
    high_confidence_affiliations: string[]
  }
  communication_stats: Record<string, unknown> | null
  groups: KnowledgeLabInventoryGroup[]
  current_records: KnowledgeRecordRow[]
}

export interface KnowledgeLabInventoryResponse {
  inventory: KnowledgeLabInventoryPayload
  default_recipe: {
    recipeType: 'general' | 'latest_status'
    sourceGroups?: Record<string, string>
    contextCaps?: Record<string, number>
    itemOverrides?: Record<string, { include?: boolean; tier?: string }>
    selectedModel?: string | null
    promptOverride?: { version: string; systemPrompt: string } | null
  }
  prompt_catalog: KnowledgeLabPromptCatalogEntry[]
}

export interface KnowledgeLabSourceInventoryResponse {
  inventory: KnowledgeLabInventoryPayload
  default_source_recipe: KnowledgeSourceRecipeRow | null
}

export interface KnowledgeLabGraphResponse {
  graph: {
    nodes: KnowledgeLabGraphNode[]
    edges: KnowledgeLabGraphEdge[]
  }
}

export interface KnowledgeLabSourcePreviewResponse {
  live_inventory: KnowledgeLabInventoryPayload
  simulated_inventory: KnowledgeLabInventoryPayload
  live_graph: {
    nodes: KnowledgeLabGraphNode[]
    edges: KnowledgeLabGraphEdge[]
  }
  simulated_graph: {
    nodes: KnowledgeLabGraphNode[]
    edges: KnowledgeLabGraphEdge[]
  }
  effective_source_config: {
    sourceGroups?: Record<string, string>
    contextCaps?: Record<string, number>
    itemOverrides?: Record<string, { include?: boolean; tier?: string }>
    rules?: KnowledgeLabSourceRules
  }
}

export interface KnowledgeLabPreviewResponse {
  inventory: KnowledgeLabInventoryPayload
  preview: {
    context: {
      recordType: string
      generationMode: string
      title: string | null
      statusText: string | null
      rawText: string
      language: string | null
      metadata?: Record<string, unknown>
    }
    artifact: {
      title?: string | null
      summaryShort: string
      summaryLong: string
      statusText?: string | null
      facts: unknown[]
      decisions: unknown[]
      actionItems: unknown[]
      risks: unknown[]
      opportunities: unknown[]
      confidenceScore?: number | null
    }
    sourceHash: string
    generationModelProvider: string | null
    generationModelName: string | null
    generationModelVersion: string | null
    generationPromptVersion: string
  }
  prompt_input_sections: Record<
    string,
    { included: boolean; items: Array<Record<string, unknown>> }
  >
  attribution: Array<{
    key: string
    title: string
    directness: 'direct' | 'indirect'
    tier: string
    count: number
  }>
  source_mode: 'live' | 'simulated'
}

export interface KnowledgeLabSourceState {
  loaded_source_recipe_id?: string | null
  source_state?: KnowledgeLabSourceConfig | null
}

export interface KnowledgeLabRollupRecipeState {
  selectedModel?: string
  basePromptVersion?: string
  customPromptEnabled?: boolean
  customPrompt?: string
  sourceGroups?: Record<string, string>
  contextCaps?: Record<string, number>
  itemOverrides?: Record<string, { include?: boolean; tier?: string }>
}

export interface KnowledgeLabRollupState {
  recipe_type?: 'general' | 'latest_status'
  source_mode?: 'live' | 'simulated'
  loaded_recipe_ids?: Record<'general' | 'latest_status', string | null>
  recipe_state?: Record<'general' | 'latest_status', KnowledgeLabRollupRecipeState>
}

export interface KnowledgeLabSessionState {
  selected_contact_id?: string | null
  active_mode?: 'sources' | 'rollups'
  source_lab?: KnowledgeLabSourceState
  rollup_lab?: KnowledgeLabRollupState
}

function sessionRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const KNOWLEDGE_LAB_TIERS = new Set<KnowledgeLabTier>(['primary', 'supporting', 'weak', 'off'])

function sanitizeTierMap(value: unknown): Record<string, KnowledgeLabTier> | undefined {
  const row = sessionRecord(value)
  if (!row) return undefined
  return Object.fromEntries(
    Object.entries(row).filter(
      (entry): entry is [string, KnowledgeLabTier] =>
        typeof entry[1] === 'string' && KNOWLEDGE_LAB_TIERS.has(entry[1] as KnowledgeLabTier)
    )
  )
}

function sanitizeNumberMap(value: unknown): Record<string, number> | undefined {
  const row = sessionRecord(value)
  if (!row) return undefined
  return Object.fromEntries(
    Object.entries(row).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1])
    )
  )
}

function sanitizeItemOverrides(
  value: unknown
): Record<string, KnowledgeLabItemOverride> | undefined {
  const row = sessionRecord(value)
  if (!row) return undefined
  return Object.fromEntries(
    Object.entries(row).flatMap(([key, raw]) => {
      const item = sessionRecord(raw)
      if (!item) return []
      const include = typeof item.include === 'boolean' ? item.include : undefined
      const tier =
        typeof item.tier === 'string' && KNOWLEDGE_LAB_TIERS.has(item.tier as KnowledgeLabTier)
          ? (item.tier as KnowledgeLabTier)
          : undefined
      return [[key, { ...(include === undefined ? {} : { include }), ...(tier ? { tier } : {}) }]]
    })
  )
}

function sanitizeSourceConfig(value: unknown): KnowledgeLabSourceConfig | null {
  const row = sessionRecord(value)
  if (!row) return null
  const rules = sessionRecord(row.rules)
  const sourceRules: KnowledgeLabSourceRules = {}
  if (rules) {
    for (const key of [
      'recencyDays',
      'minSignalStrength',
      'minConversationMessages',
      'oneOffHighSignalThreshold',
      'cohortMinSharedThreads',
      'graphMinStrength',
    ] as const) {
      const raw = rules[key]
      if (raw === null || (typeof raw === 'number' && Number.isFinite(raw))) sourceRules[key] = raw
    }
    for (const key of ['includeIndirect', 'includeLowSignalOneOffEmails'] as const) {
      if (typeof rules[key] === 'boolean') sourceRules[key] = rules[key]
    }
    if (['strict', 'balanced', 'aggressive'].includes(String(rules.workstreamMergeStrictness))) {
      sourceRules.workstreamMergeStrictness = rules.workstreamMergeStrictness as
        | 'strict'
        | 'balanced'
        | 'aggressive'
    }
  }
  return {
    ...(sanitizeTierMap(row.source_groups)
      ? { source_groups: sanitizeTierMap(row.source_groups) }
      : {}),
    ...(sanitizeNumberMap(row.context_caps)
      ? { context_caps: sanitizeNumberMap(row.context_caps) }
      : {}),
    ...(sanitizeItemOverrides(row.item_overrides)
      ? { item_overrides: sanitizeItemOverrides(row.item_overrides) }
      : {}),
    ...(Object.keys(sourceRules).length > 0 ? { rules: sourceRules } : {}),
  }
}

/** Drops all preview payloads before any legacy browser session is hydrated or persisted again. */
export function sanitizeKnowledgeLabSessionState(value: unknown): KnowledgeLabSessionState | null {
  const row = sessionRecord(value)
  if (!row) return null
  const sourceLab = sessionRecord(row.source_lab)
  const rollupLab = sessionRecord(row.rollup_lab)
  const recipeState = sessionRecord(rollupLab?.recipe_state)
  const sanitizeRecipe = (raw: unknown): KnowledgeLabRollupRecipeState | undefined => {
    const recipe = sessionRecord(raw)
    if (!recipe) return undefined
    return {
      ...(typeof recipe.selectedModel === 'string' ? { selectedModel: recipe.selectedModel } : {}),
      ...(typeof recipe.basePromptVersion === 'string'
        ? { basePromptVersion: recipe.basePromptVersion }
        : {}),
      ...(typeof recipe.customPromptEnabled === 'boolean'
        ? { customPromptEnabled: recipe.customPromptEnabled }
        : {}),
      ...(typeof recipe.customPrompt === 'string' ? { customPrompt: recipe.customPrompt } : {}),
      ...(sanitizeTierMap(recipe.sourceGroups)
        ? { sourceGroups: sanitizeTierMap(recipe.sourceGroups) }
        : {}),
      ...(sanitizeNumberMap(recipe.contextCaps)
        ? { contextCaps: sanitizeNumberMap(recipe.contextCaps) }
        : {}),
      ...(sanitizeItemOverrides(recipe.itemOverrides)
        ? { itemOverrides: sanitizeItemOverrides(recipe.itemOverrides) }
        : {}),
    }
  }
  const general = sanitizeRecipe(recipeState?.general)
  const latestStatus = sanitizeRecipe(recipeState?.latest_status)
  const loadedIds = sessionRecord(rollupLab?.loaded_recipe_ids)
  const sourceState = sanitizeSourceConfig(sourceLab?.source_state)

  return {
    ...(typeof row.selected_contact_id === 'string' || row.selected_contact_id === null
      ? { selected_contact_id: row.selected_contact_id }
      : {}),
    ...(row.active_mode === 'sources' || row.active_mode === 'rollups'
      ? { active_mode: row.active_mode }
      : {}),
    ...(sourceLab
      ? {
          source_lab: {
            ...(typeof sourceLab.loaded_source_recipe_id === 'string' ||
            sourceLab.loaded_source_recipe_id === null
              ? { loaded_source_recipe_id: sourceLab.loaded_source_recipe_id }
              : {}),
            ...(sourceState ? { source_state: sourceState } : {}),
          },
        }
      : {}),
    ...(rollupLab
      ? {
          rollup_lab: {
            ...(rollupLab.recipe_type === 'general' || rollupLab.recipe_type === 'latest_status'
              ? { recipe_type: rollupLab.recipe_type }
              : {}),
            ...(rollupLab.source_mode === 'live' || rollupLab.source_mode === 'simulated'
              ? { source_mode: rollupLab.source_mode }
              : {}),
            ...(loadedIds
              ? {
                  loaded_recipe_ids: {
                    general:
                      typeof loadedIds.general === 'string' || loadedIds.general === null
                        ? loadedIds.general
                        : null,
                    latest_status:
                      typeof loadedIds.latest_status === 'string' ||
                      loadedIds.latest_status === null
                        ? loadedIds.latest_status
                        : null,
                  },
                }
              : {}),
            ...(general || latestStatus
              ? {
                  recipe_state: {
                    general: general || {},
                    latest_status: latestStatus || {},
                  },
                }
              : {}),
          },
        }
      : {}),
  }
}

export function readAndScrubKnowledgeLabSessionStorage(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  key: string
): KnowledgeLabSessionState | null {
  const raw = storage.getItem(key)
  if (!raw) return null
  try {
    const session = sanitizeKnowledgeLabSessionState(JSON.parse(raw))
    if (!session) {
      storage.removeItem(key)
      return null
    }
    storage.setItem(key, JSON.stringify(session))
    return session
  } catch {
    storage.removeItem(key)
    return null
  }
}

export async function searchKnowledgeLabContacts(
  q: string,
  limit = 20
): Promise<KnowledgeLabContactSearchResult[]> {
  const search = new URLSearchParams({ q, limit: String(limit) })
  const response = await requestJson<{ results: KnowledgeLabContactSearchResult[] }>(
    `/api/knowledge-lab/contacts/search?${search.toString()}`
  )
  return response.results || []
}

export async function getKnowledgeLabInventory(
  contactId: string,
  recipeType: 'general' | 'latest_status'
): Promise<KnowledgeLabInventoryResponse> {
  return requestJson<KnowledgeLabInventoryResponse>(
    `/api/knowledge-lab/contact/${contactId}/inventory?recipe_type=${encodeURIComponent(recipeType)}`
  )
}

export async function getKnowledgeLabSourceInventory(
  contactId: string
): Promise<KnowledgeLabSourceInventoryResponse> {
  return requestJson<KnowledgeLabSourceInventoryResponse>(
    `/api/knowledge-lab/contact/${contactId}/source-inventory`
  )
}

export async function getKnowledgeLabGraph(
  contactId: string,
  recipeType: 'general' | 'latest_status'
): Promise<KnowledgeLabGraphResponse> {
  return requestJson<KnowledgeLabGraphResponse>(
    `/api/knowledge-lab/contact/${contactId}/graph?recipe_type=${encodeURIComponent(recipeType)}`
  )
}

export async function getKnowledgeLabSourceGraph(
  contactId: string
): Promise<KnowledgeLabGraphResponse> {
  return requestJson<KnowledgeLabGraphResponse>(
    `/api/knowledge-lab/contact/${contactId}/source-graph`
  )
}

export async function previewKnowledgeLabSources(
  contactId: string,
  body: KnowledgeLabSourceConfig
): Promise<KnowledgeLabSourcePreviewResponse> {
  return requestJson<KnowledgeLabSourcePreviewResponse>(
    `/api/knowledge-lab/contact/${contactId}/source-preview`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  )
}

export async function previewKnowledgeLabContact(
  contactId: string,
  body: {
    recipe_type: 'general' | 'latest_status'
    source_mode?: 'live' | 'simulated'
    selected_model?: string | null
    base_prompt_version?: string
    custom_prompt?: string | null
    source_groups?: Record<string, string>
    context_caps?: Record<string, number>
    item_overrides?: Record<string, { include?: boolean; tier?: string }>
    source_config?: KnowledgeLabSourceConfig
  }
): Promise<KnowledgeLabPreviewResponse> {
  return requestJson<KnowledgeLabPreviewResponse>(
    `/api/knowledge-lab/contact/${contactId}/preview`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  )
}

export async function listKnowledgeRecipes(
  recipeType: 'general' | 'latest_status'
): Promise<KnowledgeRecipeRow[]> {
  const search = new URLSearchParams({ entity_type: 'contact', recipe_type: recipeType })
  const response = await requestJson<{ recipes: KnowledgeRecipeRow[] }>(
    `/api/knowledge-lab/recipes?${search.toString()}`
  )
  return response.recipes || []
}

export async function listKnowledgeSourceRecipes(): Promise<KnowledgeSourceRecipeRow[]> {
  const search = new URLSearchParams({ entity_type: 'contact' })
  const response = await requestJson<{ recipes: KnowledgeSourceRecipeRow[] }>(
    `/api/knowledge-lab/source-recipes?${search.toString()}`
  )
  return response.recipes || []
}

export async function createKnowledgeRecipe(body: {
  entity_type: 'contact'
  recipe_type: 'general' | 'latest_status'
  name: string
  description?: string | null
  is_personal?: boolean
  base_prompt_version: string
  custom_prompt?: string | null
  selected_model?: string | null
  source_groups: Record<string, string>
  context_caps?: Record<string, number>
  item_overrides?: Record<string, { include?: boolean; tier?: string }>
  notes?: string | null
}): Promise<KnowledgeRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeRecipeRow }>(`/api/knowledge-lab/recipes`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  return response.recipe
}

export async function createKnowledgeSourceRecipe(body: {
  entity_type: 'contact'
  name: string
  description?: string | null
  is_personal?: boolean
  source_groups?: Record<string, string>
  context_caps?: Record<string, number>
  item_overrides?: Record<string, { include?: boolean; tier?: string }>
  rules?: KnowledgeLabSourceRules
  notes?: string | null
}): Promise<KnowledgeSourceRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeSourceRecipeRow }>(
    `/api/knowledge-lab/source-recipes`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  )
  return response.recipe
}

export async function updateKnowledgeRecipe(
  id: string,
  body: Partial<{
    name: string
    description: string | null
    base_prompt_version: string
    custom_prompt: string | null
    selected_model: string | null
    source_groups: Record<string, string>
    context_caps: Record<string, number>
    item_overrides: Record<string, { include?: boolean; tier?: string }>
    notes: string | null
  }>
): Promise<KnowledgeRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeRecipeRow }>(
    `/api/knowledge-lab/recipes/${id}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    }
  )
  return response.recipe
}

export async function updateKnowledgeSourceRecipe(
  id: string,
  body: Partial<{
    name: string
    description: string | null
    source_groups: Record<string, string>
    context_caps: Record<string, number>
    item_overrides: Record<string, { include?: boolean; tier?: string }>
    rules: KnowledgeLabSourceRules
    notes: string | null
  }>
): Promise<KnowledgeSourceRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeSourceRecipeRow }>(
    `/api/knowledge-lab/source-recipes/${id}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    }
  )
  return response.recipe
}

export async function promoteKnowledgeRecipe(id: string): Promise<KnowledgeRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeRecipeRow }>(
    `/api/knowledge-lab/recipes/${id}/promote`,
    {
      method: 'POST',
    }
  )
  return response.recipe
}

export async function promoteKnowledgeSourceRecipe(id: string): Promise<KnowledgeSourceRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeSourceRecipeRow }>(
    `/api/knowledge-lab/source-recipes/${id}/promote`,
    {
      method: 'POST',
    }
  )
  return response.recipe
}

export async function archiveKnowledgeRecipe(id: string): Promise<KnowledgeRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeRecipeRow }>(
    `/api/knowledge-lab/recipes/${id}/archive`,
    {
      method: 'POST',
    }
  )
  return response.recipe
}

export async function archiveKnowledgeSourceRecipe(id: string): Promise<KnowledgeSourceRecipeRow> {
  const response = await requestJson<{ recipe: KnowledgeSourceRecipeRow }>(
    `/api/knowledge-lab/source-recipes/${id}/archive`,
    {
      method: 'POST',
    }
  )
  return response.recipe
}

export async function getKnowledgeLabSession(): Promise<KnowledgeLabSessionState | null> {
  const response = await requestJson<{ session: KnowledgeLabSessionState | null }>(
    `/api/knowledge-lab/session`
  )
  return response.session || null
}

export async function saveKnowledgeLabSession(
  session: KnowledgeLabSessionState
): Promise<KnowledgeLabSessionState | null> {
  const response = await requestJson<{ session: KnowledgeLabSessionState | null }>(
    `/api/knowledge-lab/session`,
    {
      method: 'PUT',
      body: JSON.stringify(session),
    }
  )
  return response.session || null
}
