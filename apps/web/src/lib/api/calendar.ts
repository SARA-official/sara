/**
 * Calendar API Client
 *
 * Frontend API client for calendar operations:
 * - List events
 * - Create, update, delete events
 * - Manage attendees
 * - Error handling with toast notifications
 *
 * Created: 2025-02-10
 */

import { getAuthenticatedAuthHeaders, getAuthenticatedSession, getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import type { PersistedQueryScope } from '../persisted-query-cache'
import { getTenantId } from '../supabase/auth-context'

// ============================================================
// Type Definitions
// ============================================================

export interface CalendarEvent {
  occurrences?: import('@sara/contracts').TodayBriefDayEvent['occurrences']
  approvals?: import('@sara/contracts').PreparedApproval[]
  is_test?: boolean
  test_marker_reason?: string
  id: string
  tenant_id: string
  user_id: string
  provider_id: string
  provider_event_id: string
  imported_series?: boolean
  title: string
  description?: string | null
  start_time: string // ISO string
  end_time: string // ISO string
  start_date?: string | null // yyyy-MM-dd for all-day events
  end_date?: string | null // yyyy-MM-dd for all-day events
  all_day: boolean
  location?: string | null
  meeting_url?: string | null
  status: 'confirmed' | 'tentative' | 'cancelled'
  recurrence_rule?: string | null
  category?: string
  color?: string | null
  bg_color?: string | null
  border_color?: string | null
  state?: 'busy' | 'free' | 'tentative'
  visibility?: 'default' | 'public' | 'private'
  calendar_id?: string
  contact_id?: string | null
  project_id?: string | null
  created_at: string
  updated_at: string
  attendees?: CalendarAttendee[]
}

export interface CalendarDefinition {
  id: string
  provider: 'sara' | 'google' | 'microsoft' | 'imap' | 'caldav'
  provider_calendar_id: string
  dav?: { edit: boolean; remove: boolean; scheduling: boolean }
  name: string
  account_label: string | null
  account_email: string | null
  color: string | null
  foreground_color: string | null
  is_default: boolean
  is_primary: boolean
  writable: boolean
  visible_by_default: boolean
  enabled?: boolean
  display_name?: string
  description?: string
  weight?: 1 | 2 | 3
  provider_name?: string | null
  hidden_series?: Array<{ id: string; scope: 'series' | 'from' | 'occurrence'; original: string; title: string | null; event_id: string | null }>
  settings_version?: string
  event_count_30d?: number
}

export type CalendarOwnerSettings = Partial<{
  enabled: boolean
  display_name: string
  description: string
  weight: 1 | 2 | 3
}>

export class CalendarOwnerSettingsError extends Error {
  constructor(public readonly status: number) {
    super(`Calendar settings request failed (${status})`)
  }
}

export interface CalendarAttendee {
  id: string
  calendar_event_id: string
  contact_id?: string | null
  email: string
  name?: string | null
  response_status: 'accepted' | 'declined' | 'tentative' | 'needs_action'
  is_organizer: boolean
  comment?: string | null
}

export type CalendarPage = { events: CalendarEvent[]; next_cursor: string | null }
type PageFilters = (EventFilters | { series_event_id: string }) & { page_size: number; cursor?: string }

export interface EventFilters {
  summary_timezone?: string
  start_date: string // ISO string
  end_date: string // ISO string
  category?: string
  calendar_id?: string
  state?: 'busy' | 'free' | 'tentative'
  include_hidden?: boolean
  search?: string
  /** 'today' asks Core for the Today projection (declined events removed/tagged by Core); omit for the plain calendar listing. */
  view?: 'calendar' | 'today'
}

export type CalendarDefaultView = 'month' | 'week' | 'day'
export type CalendarTimeFormat = 'auto' | '12h' | '24h'

export interface CalendarSettings {
  default_view: CalendarDefaultView
  week_start_day: number
  start_hour: number
  end_hour: number
  time_format: CalendarTimeFormat
  show_week_numbers: boolean
}

export type CalendarSettingsPatch = Partial<CalendarSettings>

export interface CalendarPreparedSemanticsStatus {
  prepared_count: number
  detail_required_count: number
  safe_overview_count: number
  stale_count: number
  latest_prepared_at: string | null
  active_vocabulary_count: number
  entity_link_count: number
  topic_link_count: number
}

export type CalendarPreparedRefreshScope =
  | 'all_future'
  | 'recurring_series'
  | 'stale'
  | 'subscription_noise'

export interface CalendarTriageStatus {
  coverage: {
    active_events: number
    future_events: number
    future_enriched_events: number
    future_missing_events: number
    stale_events: number
    expired_events: number
  }
  recurrence: {
    future_series: number
    future_recurring_occurrences: number
    series_briefs: number
    inherited_occurrences: number
    stale_series: number
    missing_series: number
    largest_series_occurrence_count: number
  }
  noise: {
    subscription_noise_rows: number
    holiday_calendar_rows: number
    week_number_rows: number
  }
  quality: {
    detail_required_rows: number
    safe_overview_rows: number
    low_confidence_rows: number
    rows_with_inferred_persons: number
    rows_with_inferred_companies: number
    rows_with_inferred_topics: number
    rows_with_semantic_matches: number
    average_confidence_score: number
  }
  runtime: {
    enrichment_method: string
    model_backed_enabled: boolean
    default_model: string | null
    recurring_series_refresh_policy: string
    subscription_noise_shallow_enabled: boolean
    last_run_at: string | null
    last_run_status: string | null
  }
  recent_runs: CalendarEnrichmentRunSummary[]
}

export interface CalendarEnrichmentRunSummary {
  id: string
  scope: CalendarPreparedRefreshScope
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  processed_events: number
  processed_series: number
  inherited_occurrences: number
  shallow_noise_rows: number
  failed_count: number
  duration_ms: number | null
  started_at: string | null
  finished_at: string | null
}

export interface CalendarPreparedRefreshResult {
  run_id: string
  status: 'completed' | 'failed'
  processed_events: number
  processed_series: number
  inherited_occurrences: number
  shallow_noise_rows: number
  detail_required: number
  failed_count: number
}

export interface CalendarSemanticVocabularyItem {
  id: string
  term: string
  normalized_meaning: string
  semantic_type: string
  applies_to: string[]
  confidence: number
  is_active: boolean
}

export interface CreateCalendarSemanticVocabularyData {
  term: string
  normalized_meaning: string
  semantic_type: string
  applies_to?: string[]
  confidence?: number
}

export interface CreateEventData {
  title: string
  description?: string
  start_time: string // ISO string
  end_time: string // ISO string
  all_day?: boolean
  location?: string
  category?: string
  color?: string
  bg_color?: string
  border_color?: string
  state?: 'busy' | 'free' | 'tentative'
  visibility?: 'default' | 'public' | 'private'
  calendar_id?: string
  contact_id?: string
  project_id?: string
  recurrence_rule?: string
}

export interface UpdateEventData extends Partial<
  Omit<CreateEventData, 'description' | 'location' | 'contact_id' | 'project_id'>
> {
  description?: string | null | undefined
  location?: string | null | undefined
  contact_id?: string | null | undefined
  project_id?: string | null | undefined
}

// ============================================================
// API Client
// ============================================================

class CalendarAPIClient {
  /**
   * Resolve the API base URL at request time so the same instance
   * works for both IP/http (dev) and domain/https (prod) accesses.
   */
  private resolveBaseUrl(): string {
    return getApiBaseUrl()
  }

  /**
   * Get auth headers with Supabase JWT token
   */
  private async getAuthHeaders(scope?: PersistedQueryScope): Promise<HeadersInit> {
    if (!scope) return getAuthHeaders()
    const session = await getAuthenticatedSession()
    if (!session || session.user.id !== scope.userId || getTenantId(session.user) !== scope.tenantId) {
      throw new Error('Calendar identity changed')
    }
    const headers = await getAuthenticatedAuthHeaders({ session: async () => session })
    if (!headers || (headers['X-SARA-Tenant-ID'] ?? scope.tenantId) !== scope.workspaceId) {
      throw new Error('Calendar workspace changed')
    }
    return headers
  }

  /**
   * Handle API errors
   */
  private async handleResponse(response: Response): Promise<any> {
    if (!response.ok) {
      const error = await response.json().catch(() => ({
        error: { message: 'Unknown error' },
      }))
      throw new Error(error.error?.message || error.message || 'API request failed')
    }
    return response.json()
  }

  /**
   * List events
   */
  async listEvents(filters: PageFilters, scope?: PersistedQueryScope): Promise<CalendarPage>
  async listEvents(filters: EventFilters, scope?: PersistedQueryScope): Promise<CalendarEvent[]>
  async listEvents(filters: EventFilters | PageFilters, scope?: PersistedQueryScope): Promise<CalendarEvent[] | CalendarPage> {
    const queryParams = new URLSearchParams('series_event_id' in filters ? { series_event_id: filters.series_event_id } : {
      ...(filters.summary_timezone && { summary_timezone: filters.summary_timezone }),
      start_date: filters.start_date,
      end_date: filters.end_date,
      ...(filters.category && { category: filters.category }),
      ...(filters.calendar_id && { calendar_id: filters.calendar_id }),
      ...(filters.state && { state: filters.state }),
      ...(filters.search && { search: filters.search }),
      ...(filters.include_hidden && { include_hidden: 'true' }),
      ...(filters.view && { view: filters.view }),
    })

    if ('page_size' in filters) {
      queryParams.set('page_size', String(filters.page_size))
      if (filters.cursor) queryParams.set('cursor', filters.cursor)
    }
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/events?${queryParams}`, {
      method: 'GET',
      headers: await this.getAuthHeaders(scope),
    })

    return this.handleResponse(response)
  }

  /**
   * List available calendars
   */
  async listCalendars(signal?: AbortSignal, scope?: PersistedQueryScope): Promise<CalendarDefinition[]> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/calendars`, {
      signal,
      method: 'GET',
      headers: await this.getAuthHeaders(scope),
    })

    if (!response.ok) throw new CalendarOwnerSettingsError(response.status)
    return response.json()
  }

  async updateCalendarOwnerSettings(
    id: string,
    expected_version: string,
    patch: CalendarOwnerSettings | { restore: string },
    signal?: AbortSignal
  ): Promise<{
    settings: Required<CalendarOwnerSettings>
    settings_version: string
    changed: boolean
  }> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/calendars/${encodeURIComponent(id)}/settings`,
      {
        method: 'PATCH',
        headers: await this.getAuthHeaders(),
        signal,
        body: JSON.stringify({ expected_version, patch }),
      }
    )
    if (!response.ok) throw new CalendarOwnerSettingsError(response.status)
    return response.json()
  }

  /**
   * Get user calendar display settings
   */
  async getSettings(scope?: PersistedQueryScope): Promise<CalendarSettings> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/settings`, {
      method: 'GET',
      headers: await this.getAuthHeaders(scope),
    })

    return this.handleResponse(response)
  }

  /**
   * Update user calendar display settings
   */
  async updateSettings(settings: CalendarSettingsPatch, scope?: PersistedQueryScope): Promise<CalendarSettings> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/settings`, {
      method: 'PATCH',
      headers: await this.getAuthHeaders(scope),
      body: JSON.stringify(settings),
    })

    return this.handleResponse(response)
  }

  async getPreparedSemanticsStatus(): Promise<CalendarPreparedSemanticsStatus> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/status`,
      {
        method: 'GET',
        headers: await this.getAuthHeaders(),
      }
    )

    return this.handleResponse(response)
  }

  async getCalendarTriageStatus(): Promise<CalendarTriageStatus> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/triage-status`,
      {
        method: 'GET',
        headers: await this.getAuthHeaders(),
      }
    )

    return this.handleResponse(response)
  }

  async refreshCalendarPreparedSemantics(
    scope: CalendarPreparedRefreshScope
  ): Promise<CalendarPreparedRefreshResult> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/refresh`,
      {
        method: 'POST',
        headers: await this.getAuthHeaders(),
        body: JSON.stringify({ scope }),
      }
    )

    return this.handleResponse(response)
  }

  async listSemanticVocabulary(): Promise<CalendarSemanticVocabularyItem[]> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/vocabulary`,
      {
        method: 'GET',
        headers: await this.getAuthHeaders(),
      }
    )

    return this.handleResponse(response)
  }

  async createSemanticVocabulary(
    data: CreateCalendarSemanticVocabularyData
  ): Promise<CalendarSemanticVocabularyItem> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/vocabulary`,
      {
        method: 'POST',
        headers: await this.getAuthHeaders(),
        body: JSON.stringify(data),
      }
    )

    return this.handleResponse(response)
  }

  async updateSemanticVocabulary(
    id: string,
    data: { is_active?: boolean; confidence?: number }
  ): Promise<CalendarSemanticVocabularyItem> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/vocabulary/${id}`,
      {
        method: 'PATCH',
        headers: await this.getAuthHeaders(),
        body: JSON.stringify(data),
      }
    )

    return this.handleResponse(response)
  }

  async runPreparedSemanticsBackfill(limit = 200): Promise<{
    processed: number
    detail_required: number
  }> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/prepared-semantics/backfill`,
      {
        method: 'POST',
        headers: await this.getAuthHeaders(),
        body: JSON.stringify({ limit }),
      }
    )

    return this.handleResponse(response)
  }

  /**
   * Get event by ID
   */
  async getEvent(eventId: string): Promise<CalendarEvent> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/events/${eventId}`, {
      method: 'GET',
      headers: await this.getAuthHeaders(),
    })

    return this.handleResponse(response)
  }

  /**
   * Create event
   */
  async createEvent(data: CreateEventData): Promise<CalendarEvent> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/events`, {
      method: 'POST',
      headers: await this.getAuthHeaders(),
      body: JSON.stringify(data),
    })

    return this.handleResponse(response)
  }

  /**
   * Update event
   */
  async updateEvent(eventId: string, changes: UpdateEventData): Promise<CalendarEvent> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/events/${eventId}`, {
      method: 'PUT',
      headers: await this.getAuthHeaders(),
      body: JSON.stringify(changes),
    })

    return this.handleResponse(response)
  }

  /**
   * Delete event
   */
  async deleteEvent(eventId: string): Promise<void> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/events/${eventId}`, {
      method: 'DELETE',
      headers: await this.getAuthHeaders(),
    })

    if (!response.ok) {
      const error = await response.json().catch(() => ({
        error: { message: 'Unknown error' },
      }))
      throw new Error(error.error?.message || 'Failed to delete event')
    }
  }

  /**
   * List attendees for event
   */
  async listAttendees(eventId: string): Promise<CalendarAttendee[]> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/events/${eventId}/attendees`,
      {
        method: 'GET',
        headers: await this.getAuthHeaders(),
      }
    )

    return this.handleResponse(response)
  }

  /**
   * Add attendee to event
   */
  async addAttendee(
    eventId: string,
    attendee: {
      contact_id?: string
      email: string
      name?: string
      response_status?: 'accepted' | 'declined' | 'tentative' | 'needs_action'
      is_organizer?: boolean
      comment?: string
    }
  ): Promise<CalendarAttendee> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/events/${eventId}/attendees`,
      {
        method: 'POST',
        headers: await this.getAuthHeaders(),
        body: JSON.stringify(attendee),
      }
    )

    return this.handleResponse(response)
  }

  /**
   * Update attendee
   */
  async updateAttendee(
    eventId: string,
    attendeeId: string,
    changes: {
      response_status?: 'accepted' | 'declined' | 'tentative' | 'needs_action'
      comment?: string
    }
  ): Promise<CalendarAttendee> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/events/${eventId}/attendees/${attendeeId}`,
      {
        method: 'PUT',
        headers: await this.getAuthHeaders(),
        body: JSON.stringify(changes),
      }
    )

    return this.handleResponse(response)
  }

  /**
   * Remove attendee from event
   */
  async removeAttendee(eventId: string, attendeeId: string): Promise<void> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/calendar/events/${eventId}/attendees/${attendeeId}`,
      {
        method: 'DELETE',
        headers: await this.getAuthHeaders(),
      }
    )

    if (!response.ok) {
      const error = await response.json().catch(() => ({
        error: { message: 'Unknown error' },
      }))
      throw new Error(error.error?.message || 'Failed to remove attendee')
    }
  }

  /**
   * Get Google sync status
   */
  async getGoogleSyncStatus(): Promise<{
    connected: boolean
    calendar_sync_enabled: boolean
    last_calendar_sync?: string
  }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/integrations/google/status`, {
      headers: await this.getAuthHeaders(),
    })

    return this.handleResponse(response)
  }

  /**
   * Sync with Google Calendar
   */
  async syncGoogle(): Promise<{
    success: boolean
    results: {
      calendar?: {
        success: boolean
        events_created: number
        events_updated: number
        events_deleted: number
        errors: string[]
      }
    }
  }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/integrations/google/sync`, {
      method: 'POST',
      headers: await this.getAuthHeaders(),
      body: JSON.stringify({ type: 'calendar' }),
    })

    return this.handleResponse(response)
  }

  /**
   * Update Google sync settings
   */
  async updateGoogleSyncSettings(settings: {
    calendar_sync_enabled?: boolean
  }): Promise<{ success: boolean; message: string }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/integrations/google/settings`, {
      method: 'PATCH',
      headers: await this.getAuthHeaders(),
      body: JSON.stringify(settings),
    })

    return this.handleResponse(response)
  }

  /**
   * Get Google OAuth URL
   */
  async getGoogleAuthUrl(): Promise<{ url: string }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/integrations/google/auth`, {
      headers: await this.getAuthHeaders(),
    })

    return this.handleResponse(response)
  }

  /**
   * Disconnect Google Calendar
   */
  async disconnectGoogle(): Promise<{ success: boolean; message: string }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/integrations/google`, {
      method: 'DELETE',
      headers: await this.getAuthHeaders(),
    })

    return this.handleResponse(response)
  }

  /**
   * Export calendar events
   */
  async exportCalendar(
    format: 'ics' | 'json' | 'csv' = 'ics',
    startDate?: string,
    endDate?: string,
    seriesEventId?: string
  ): Promise<void> {
    const params = new URLSearchParams({ format })
    if (seriesEventId) params.append('series_event_id', seriesEventId)
    if (startDate) params.append('start_date', startDate)
    if (endDate) params.append('end_date', endDate)

    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/export?${params}`, {
      headers: await this.getAuthHeaders(),
    })

    if (!response.ok) {
      const error = await response.json().catch(() => ({
        error: { message: 'Unknown error' },
      }))
      throw new Error(error.error?.message || 'Failed to export calendar')
    }

    // Get filename from Content-Disposition header
    const contentDisposition = response.headers.get('Content-Disposition')
    let filename = 'calendar-export'
    if (contentDisposition) {
      const match = contentDisposition.match(/filename="(.+)"/)
      if (match) filename = match[1]
    }

    // Download file
    const blob = await response.blob()
    const url = window.URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.URL.revokeObjectURL(url)
  }

  /**
   * Import calendar events from ICS file
   */
  async importCalendar(file: File): Promise<{
    success: boolean
    results: {
      total: number
      imported: number
      failed: number
      errors: string[]
    }
  }> {
    const formData = new FormData()
    formData.append('file', file)

    const response = await fetch(`${this.resolveBaseUrl()}/api/calendar/import`, {
      method: 'POST',
      headers: await this.getAuthHeaders(),
      body: formData,
    })

    return this.handleResponse(response)
  }
}

// Export singleton instance
export const calendarAPI = new CalendarAPIClient()
