import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'

export type CommunicationOverview = {
  initialized?: boolean
  total_emails: number
  threads: number
  single_message_threads: number
  multi_message_threads: number
  participants: number
  unique_participant_emails: number
  graph_edges: number
  cohorts: number
  workstreams: number
  warning?: string | null
}

export type CommunicationRebuildJob = {
  id: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  limit_requested: number
  total_threads: number
  processed_threads: number
  progress_percentage: number
  current_thread_id: string | null
  current_stage: string | null
  error_message: string | null
  started_at: string | null
  finished_at: string | null
  created_at: string
  updated_at: string
  metadata_json: Record<string, unknown> | null
}

export type CommunicationThread = {
  id: string
  subject_canonical: string | null
  ai_summary: string | null
  thread_kind: 'single_message' | 'multi_message'
  waiting_on: 'us' | 'them' | 'none'
  thread_state: string
  participant_count: number
  message_count: number
  last_message_at: string | null
}

export type CommunicationThreadDetail = {
  thread: CommunicationThread & Record<string, unknown>
  participants: Array<Record<string, unknown>>
  messages: Array<Record<string, unknown>>
}

export type CommunicationCohort = {
  id: string
  cohort_type: 'person' | 'company' | 'mixed' | 'domain'
  relationship_strength: number | null
  dominant_topics: string[]
  dominant_business_stage: string | null
  thread_count: number
  message_count: number
  last_seen_at: string
}

export type CommunicationCohortDetail = {
  item: CommunicationCohort & Record<string, unknown>
  threads: CommunicationThread[]
}

export type CommunicationWorkstream = {
  id: string
  title: string | null
  purpose_label: string | null
  business_stage: string | null
  stage_confidence: number | null
  active_state: 'active' | 'paused' | 'completed' | 'dormant'
  waiting_on: 'us' | 'them' | 'none'
  thread_count: number
  message_count: number
  last_activity_at: string | null
}

export type CommunicationWorkstreamDetail = {
  item: CommunicationWorkstream & Record<string, unknown>
  threads: CommunicationThread[]
}

export type ParticipantGraphEdge = {
  id: string
  node_a_type: string
  node_a_id: string
  node_b_type: string
  node_b_id: string
  relationship_strength_score: number | null
  thread_count: number
  message_count: number
  directionality_ratio: number | null
  last_interaction_at: string
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...headers,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  })

  const text = await response.text()
  const payload = text.length > 0 ? JSON.parse(text) : null

  if (!response.ok) {
    const message =
      payload?.error?.message || payload?.error || `${response.status} ${response.statusText}`
    throw new Error(String(message))
  }

  return payload as T
}

function asNumber(value: unknown): number {
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : []
}

export async function getCommunicationOverview(): Promise<CommunicationOverview> {
  const raw = await requestJson<Record<string, unknown>>('/api/communication/overview')
  return {
    initialized: raw.initialized === false ? false : true,
    total_emails: asNumber(raw.total_emails),
    threads: asNumber(raw.threads),
    single_message_threads: asNumber(raw.single_message_threads),
    multi_message_threads: asNumber(raw.multi_message_threads),
    participants: asNumber(raw.participants),
    unique_participant_emails: asNumber(raw.unique_participant_emails),
    graph_edges: asNumber(raw.graph_edges),
    cohorts: asNumber(raw.cohorts),
    workstreams: asNumber(raw.workstreams),
    warning: asString(raw.warning),
  }
}

export async function listCommunicationThreads(
  limit = 5,
  threadKind?: 'single_message' | 'multi_message'
): Promise<CommunicationThread[]> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (threadKind) params.set('thread_kind', threadKind)
  const raw = await requestJson<{ items?: Array<Record<string, unknown>> }>(
    `/api/communication/threads?${params.toString()}`
  )
  return Array.isArray(raw.items)
    ? raw.items.map((item) => ({
        id: String(item.id),
        subject_canonical: asString(item.subject_canonical),
        ai_summary: asString(item.ai_summary),
        thread_kind: item.thread_kind === 'multi_message' ? 'multi_message' : 'single_message',
        waiting_on:
          item.waiting_on === 'us' || item.waiting_on === 'them' ? item.waiting_on : 'none',
        thread_state: asString(item.thread_state) || 'active',
        participant_count: asNumber(item.participant_count),
        message_count: asNumber(item.message_count),
        last_message_at: asString(item.last_message_at),
      }))
    : []
}

export async function listCommunicationCohorts(limit = 5): Promise<CommunicationCohort[]> {
  const raw = await requestJson<{ items?: Array<Record<string, unknown>> }>(
    `/api/communication/cohorts?limit=${limit}`
  )
  return Array.isArray(raw.items)
    ? raw.items.map((item) => ({
        id: String(item.id),
        cohort_type:
          item.cohort_type === 'person' ||
          item.cohort_type === 'company' ||
          item.cohort_type === 'mixed'
            ? item.cohort_type
            : 'domain',
        relationship_strength: Number.isFinite(Number(item.relationship_strength))
          ? Number(item.relationship_strength)
          : null,
        dominant_topics: asStringArray(item.dominant_topics),
        dominant_business_stage: asString(item.dominant_business_stage),
        thread_count: asNumber(item.thread_count),
        message_count: asNumber(item.message_count),
        last_seen_at: asString(item.last_seen_at) || new Date(0).toISOString(),
      }))
    : []
}

export async function listCommunicationWorkstreams(limit = 5): Promise<CommunicationWorkstream[]> {
  const raw = await requestJson<{ items?: Array<Record<string, unknown>> }>(
    `/api/communication/workstreams?limit=${limit}`
  )
  return Array.isArray(raw.items)
    ? raw.items.map((item) => ({
        id: String(item.id),
        title: asString(item.title),
        purpose_label: asString(item.purpose_label),
        business_stage: asString(item.business_stage),
        stage_confidence: Number.isFinite(Number(item.stage_confidence))
          ? Number(item.stage_confidence)
          : null,
        active_state:
          item.active_state === 'paused' ||
          item.active_state === 'completed' ||
          item.active_state === 'dormant'
            ? item.active_state
            : 'active',
        waiting_on:
          item.waiting_on === 'us' || item.waiting_on === 'them' ? item.waiting_on : 'none',
        thread_count: asNumber(item.thread_count),
        message_count: asNumber(item.message_count),
        last_activity_at: asString(item.last_activity_at),
      }))
    : []
}

export async function listParticipantGraphEdges(limit = 5): Promise<ParticipantGraphEdge[]> {
  const raw = await requestJson<{ items?: Array<Record<string, unknown>> }>(
    `/api/communication/graph?limit=${limit}`
  )
  return Array.isArray(raw.items)
    ? raw.items.map((item) => ({
        id: String(item.id),
        node_a_type: asString(item.node_a_type) || 'unknown',
        node_a_id: asString(item.node_a_id) || '',
        node_b_type: asString(item.node_b_type) || 'unknown',
        node_b_id: asString(item.node_b_id) || '',
        relationship_strength_score: Number.isFinite(Number(item.relationship_strength_score))
          ? Number(item.relationship_strength_score)
          : null,
        thread_count: asNumber(item.thread_count),
        message_count: asNumber(item.message_count),
        directionality_ratio: Number.isFinite(Number(item.directionality_ratio))
          ? Number(item.directionality_ratio)
          : null,
        last_interaction_at: asString(item.last_interaction_at) || new Date(0).toISOString(),
      }))
    : []
}

export async function rebuildCommunicationData(limit = 300): Promise<{
  success: boolean
  tenant_id: string
  job: CommunicationRebuildJob
}> {
  return requestJson('/api/communication/rebuild', {
    method: 'POST',
    body: JSON.stringify({ limit }),
  })
}

export async function resumeCommunicationRebuildJob(id: string): Promise<{
  success: boolean
  tenant_id: string
  job: CommunicationRebuildJob
}> {
  const headers = await getAuthHeaders()
  if (typeof headers === 'object' && headers && 'Content-Type' in headers) {
    delete (headers as Record<string, string>)['Content-Type']
  }

  const response = await fetch(`${getApiBaseUrl()}/api/communication/rebuild/jobs/${id}/resume`, {
    method: 'POST',
    headers,
  })

  const text = await response.text()
  const payload = text.length > 0 ? JSON.parse(text) : null

  if (!response.ok) {
    const message =
      payload?.error?.message || payload?.error || `${response.status} ${response.statusText}`
    throw new Error(String(message))
  }

  return {
    success: payload.success,
    tenant_id: payload.tenant_id,
    job: mapRebuildJob(payload.job),
  }
}

function mapRebuildJob(item: Record<string, unknown>): CommunicationRebuildJob {
  return {
    id: String(item.id),
    status:
      item.status === 'running' ||
      item.status === 'completed' ||
      item.status === 'failed' ||
      item.status === 'cancelled'
        ? item.status
        : 'pending',
    limit_requested: asNumber(item.limit_requested),
    total_threads: asNumber(item.total_threads),
    processed_threads: asNumber(item.processed_threads),
    progress_percentage: asNumber(item.progress_percentage),
    current_thread_id: asString(item.current_thread_id),
    current_stage: asString(item.current_stage),
    error_message: asString(item.error_message),
    started_at: asString(item.started_at),
    finished_at: asString(item.finished_at),
    created_at: asString(item.created_at) || new Date(0).toISOString(),
    updated_at: asString(item.updated_at) || new Date(0).toISOString(),
    metadata_json:
      item.metadata_json && typeof item.metadata_json === 'object'
        ? (item.metadata_json as Record<string, unknown>)
        : null,
  }
}

export async function listCommunicationRebuildJobs(limit = 10): Promise<CommunicationRebuildJob[]> {
  const raw = await requestJson<{ items?: Array<Record<string, unknown>> }>(
    `/api/communication/rebuild/jobs?limit=${limit}`
  )
  return Array.isArray(raw.items) ? raw.items.map(mapRebuildJob) : []
}

export async function getCommunicationRebuildJob(id: string): Promise<CommunicationRebuildJob> {
  const raw = await requestJson<{ item: Record<string, unknown> }>(
    `/api/communication/rebuild/jobs/${id}`
  )
  return mapRebuildJob(raw.item)
}

export async function getCommunicationThreadDetail(id: string): Promise<CommunicationThreadDetail> {
  return requestJson(`/api/communication/threads/${id}`)
}

export async function getCommunicationCohortDetail(id: string): Promise<CommunicationCohortDetail> {
  return requestJson(`/api/communication/cohorts/${id}`)
}

export async function getCommunicationWorkstreamDetail(
  id: string
): Promise<CommunicationWorkstreamDetail> {
  return requestJson(`/api/communication/workstreams/${id}`)
}
