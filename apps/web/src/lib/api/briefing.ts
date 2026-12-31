import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface BriefingStarter {
  id: string
  text: string
  reason_kind: string
  /** Set for Core's fixed questions, which the screen says in the reader's language. */
  text_key?: string
}

export interface BriefingStartersResponse {
  starters: BriefingStarter[]
  starter_status: {
    state: 'ready' | 'pending' | 'unavailable' | 'stale'
    as_of: string | null
  }
}

/** Only produced after Core verifies the request's actor and workspace. No session tokens. */
export interface InitialBriefingStarters {
  actorId: string
  tenantId: string
  data: BriefingStartersResponse
  serverReadMs: number
}

/** Reads the saved Briefing view; opening chat never rebuilds it. */
export async function getBriefingStarters(signal?: AbortSignal): Promise<BriefingStartersResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/briefing/starters`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new Error('Briefing starters could not be loaded')
  return response.json()
}

// Transport types for the existing B-30 inspection/settings endpoints. No second read model.
export const BRIEFING_BUILD_SECTIONS = ['calendar', 'tasks', 'important_mail', 'weekly_priorities', 'completed', 'background', 'start_continue', 'start_workforce', 'start_learnings', 'start_context'] as const
export type BriefingBuildSection = typeof BRIEFING_BUILD_SECTIONS[number]
export const BRIEFING_SECTION_IDS = ['calendar', 'tasks', 'important_mail', 'weekly_priorities', 'completed', 'hints', 'starters'] as const
export type BriefingSectionId = typeof BRIEFING_SECTION_IDS[number]
export const BRIEFING_PROMPT_KEYS = ['composition', 'starters', 'appointment', 'marker', 'holiday', 'related', 'same_event', 'faithful', 'appointment_context'] as const
export type BriefingPromptKey = typeof BRIEFING_PROMPT_KEYS[number]
export const BRIEFING_HINT_TYPES = ['holiday', 'overlap', 'mail', 'calendar_change'] as const
export type BriefingHintType = typeof BRIEFING_HINT_TYPES[number]
export interface BriefingPromptHistory { version: number; text: string | null; changed_at: string }
export interface BriefingPrompt { text: string | null; version: number; history: BriefingPromptHistory[]; effective_text: string }
export interface BriefingSettings {
  version: number
  sections: Record<BriefingSectionId, boolean> & { prep?: boolean }
  order: BriefingSectionId[]
  horizon_days: number
  refresh_minutes: number
  /** Optional compatible extension owned by tasks/10.24, never sent before Core supplies it. */
  prep_lead_minutes?: number
  hint_types: Record<BriefingHintType, boolean>
  sources: { calendars: string[] | null; mailboxes: string[] | null; boards: string[] | null }
  wording_profile_id: string | null
  test_data: 'collapsed' | 'expanded' | 'hidden'
  prompts: Record<BriefingPromptKey, BriefingPrompt>
}
export interface BriefingSettingsPatch {
  sections?: Partial<BriefingSettings['sections']>
  order?: BriefingSectionId[]
  horizon_days?: number
  refresh_minutes?: number
  prep_lead_minutes?: number
  hint_types?: Partial<BriefingSettings['hint_types']>
  sources?: Partial<BriefingSettings['sources']>
  wording_profile_id?: string | null
  test_data?: BriefingSettings['test_data']
  prompts?: Partial<Record<BriefingPromptKey, string | null>>
}
export interface BriefingSettingsDocument {
  settings: BriefingSettings
  defaults: BriefingSettings
  source_options: {
    calendars: Array<{ id: string; label: string; provider: string; account_id: string }>
    mailboxes: Array<{ id: string; label: string; email: string | null; provider: string; status: string }>
    boards: Array<{ id: string; label: string }>
  }
  model_options: Array<{ id: string; label: string; provider: string; model: string; protocol: string }>
}
export interface BriefingProgress {
  state: 'queued' | 'building' | 'ready' | 'failed'
  total: number; completed: number; running: number; failed: number; queued: number
  sections: Array<{ section: BriefingBuildSection; state: string; error_code: string | null }>
}
export interface BriefingSection {
  section: BriefingBuildSection
  id: string | null
  payload: Record<string, unknown> | null
  source_refs: unknown[]
  as_of: string | null
  stale_since: string | null
  state: string
  error_code: string | null
  last_started_at: string | null
  lease_until: string | null
  build_info: Record<string, unknown> | null
  metadata_status: 'recorded' | 'not_recorded'
}
export interface BriefingInspection {
  snapshot: Record<string, unknown>
  sections: BriefingSection[]
  progress: BriefingProgress
  settings_version: number
}
export interface BriefingJudgment {
  id: string; input_hash: string; workload: string; status: string
  verdict: Record<string, unknown> | null
  reason: string | null; reason_status: 'recorded' | 'not_recorded'
  stage: string | null; scores: unknown; error_code: string | null
  created_at: string | null; updated_at: string | null
}
export interface BriefingJudgmentsPage { items: BriefingJudgment[]; has_more: boolean; next_cursor: string | null }
export interface BriefingRebuildResponse { request_id: string; progress: BriefingProgress }
export interface BriefingSettingsSaveResponse extends BriefingRebuildResponse { settings: BriefingSettings }
export interface BriefingReadScope { userId: string; workspaceId: string | null; tenantId: string }
export class BriefingRequestError extends Error {
  constructor(readonly status: number) { super(`Briefing request refused (${status})`); this.name = 'BriefingRequestError' }
}

/** Pin a request to its authenticated reader; never file a response under a changed workspace. */
async function briefingRequest<T>(path: string, scope: BriefingReadScope, options: { signal?: AbortSignal; method?: 'POST' | 'PATCH'; body?: unknown } = {}): Promise<T> {
  const { getAuthenticatedSession } = await import('../auth-utils')
  const { getActiveWorkspaceId } = await import('../active-workspace')
  const { getTenantId } = await import('../supabase/auth-context')
  const session = await getAuthenticatedSession()
  if (!session || session.user.id !== scope.userId) throw new BriefingRequestError(401)
  if ((scope.workspaceId ?? getTenantId(session.user)) !== scope.tenantId) throw new DOMException('Briefing tenant changed', 'AbortError')
  const assertScope = () => {
    options.signal?.throwIfAborted()
    if (getActiveWorkspaceId(scope.userId) !== scope.workspaceId) throw new DOMException('Briefing workspace changed', 'AbortError')
  }
  assertScope()
  const headers = new Headers(await getAuthHeaders({ session: async () => session }))
  assertScope()
  if ((headers.get('X-SARA-Tenant-ID') ?? null) !== scope.workspaceId) throw new DOMException('Briefing workspace changed', 'AbortError')
  if (!options.method) headers.delete('Content-Type')
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    headers, cache: 'no-store', signal: options.signal,
    method: options.method, body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  assertScope()
  // Auth may have changed while the request was in flight, even with the same workspace hint.
  const current = await getAuthenticatedSession()
  if (!current || current.user.id !== scope.userId) throw new BriefingRequestError(401)
  if ((scope.workspaceId ?? getTenantId(current.user)) !== scope.tenantId) throw new DOMException('Briefing tenant changed', 'AbortError')
  assertScope()
  if (!response.ok) throw new BriefingRequestError(response.status)
  return response.json() as Promise<T>
}
export const getBriefingInspection = (scope: BriefingReadScope, signal?: AbortSignal) => briefingRequest<BriefingInspection>('/api/briefing', scope, { signal })
export const getBriefingJudgments = (scope: BriefingReadScope, cursor?: string, signal?: AbortSignal) => briefingRequest<BriefingJudgmentsPage>(`/api/briefing/judgments?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, scope, { signal })
export const getBriefingSettings = (scope: BriefingReadScope, signal?: AbortSignal) => briefingRequest<BriefingSettingsDocument>('/api/settings/briefing', scope, { signal })
export const getBriefingProgress = (scope: BriefingReadScope, requestId: string, signal?: AbortSignal) => briefingRequest<BriefingProgress>(`/api/briefing/progress?request_id=${encodeURIComponent(requestId)}`, scope, { signal })
export const rebuildBriefing = (scope: BriefingReadScope, input?: { sections?: BriefingBuildSection[] }) => briefingRequest<BriefingRebuildResponse>('/api/briefing/rebuild', scope, { method: 'POST', body: input ?? {} })
export const saveBriefingSettings = (scope: BriefingReadScope, input: { expected_version: number; patch: BriefingSettingsPatch }) => briefingRequest<BriefingSettingsSaveResponse>('/api/settings/briefing', scope, { method: 'PATCH', body: input })
