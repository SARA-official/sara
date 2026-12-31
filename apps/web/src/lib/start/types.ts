export const START_PRESET_KEYS = ['founder-v1', 'operator-v1', 'sales-v1'] as const
export type StartPresetKey = (typeof START_PRESET_KEYS)[number]

export const START_BLOCK_KEYS = [
  'attention_queue',
  'now',
  'workforce_updates',
  'recent_emails',
  'upcoming_calendar',
  'recent_learnings',
  'recent_context',
] as const

export type StartBlockKey = (typeof START_BLOCK_KEYS)[number]
export type StartLayoutScope = 'system' | 'tenant' | 'personal'
export type StartLayoutBlockWidth = 'compact' | 'standard' | 'wide'

export interface StartLayoutBlock {
  key: StartBlockKey
  enabled: boolean
  order: number
  width: StartLayoutBlockWidth
  collapsed: boolean
}

export interface StartLayoutDefinition {
  version: 'v1'
  id: string
  name: string
  description: string | null
  scope: StartLayoutScope
  preset_key: StartPresetKey | null
  blocks: StartLayoutBlock[]
  created_at: string | null
  updated_at: string | null
}

export interface StartLayoutCatalogItem extends StartLayoutDefinition {
  is_builtin: boolean
  is_active: boolean
  is_default: boolean
}

export interface StartResumeState {
  route: string | null
  entity_type: string | null
  entity_id: string | null
  action_state: string | null
  timestamp: string | null
  metadata: Record<string, unknown>
}

export interface StartLayoutsResponse {
  version: 'v1'
  system_presets: StartLayoutCatalogItem[]
  tenant_templates: StartLayoutCatalogItem[]
  personal_layouts: StartLayoutCatalogItem[]
  active_layout_id: string | null
  tenant_default_layout_id: string | null
  resume_state: StartResumeState | null
}

export interface StartQuickCommandShortcut {
  label: string
  href: string
  description: string
}

export interface StartContinueItem {
  id: string
  kind: 'resume' | 'run' | 'task' | 'approval' | 'note' | 'email' | 'calendar'
  title: string
  subtitle: string | null
  href: string
  reason: string
  updated_at: string
  metadata: Record<string, unknown>
}

export interface StartAttentionItem {
  id: string
  kind: 'approval' | 'run' | 'task' | 'info'
  title: string
  subtitle: string | null
  href: string
  reason: string
  priority: number
  due_at: string | null
  status: string
  metadata: Record<string, unknown>
}

export interface StartNowTile {
  id: string
  label: string
  value: string
  description: string | null
  href: string | null
  metadata: Record<string, unknown>
}

export interface StartWorkforceUpdate {
  id: string
  status: 'running' | 'paused' | 'needs_input' | 'completed' | 'failed'
  title: string
  summary: string
  href: string | null
  updated_at: string
  metadata: Record<string, unknown>
  /**
   * Backend-computed away split. Optional because a Core that predates the field emits payloads
   * without it, in which case the page falls back to its own boundary math.
   */
  is_since_last_visit?: boolean
  /** Backend-measured run start, null when the run has produced no first step yet. */
  run_started_at?: string | null
}

export interface StartWorkforceUpdateGroup {
  agent_id: string | null
  agent_label: string
  avatar_url: string | null
  updates: StartWorkforceUpdate[]
}

export interface StartEmailItem {
  id: string
  thread_id: string | null
  subject: string
  from_label: string
  preview: string | null
  href: string
  direction: string | null
  received_at: string
  metadata: Record<string, unknown>
}

export interface StartCalendarItem {
  id: string
  title: string
  subtitle: string | null
  start_at: string
  end_at: string | null
  is_all_day: boolean
  status: string
  href: string
  metadata: Record<string, unknown>
}

export interface StartLearningItem {
  id: string
  title: string
  summary: string
  href: string
  created_at: string
  metadata: Record<string, unknown>
}

export interface StartContextItem {
  id: string
  kind: 'task' | 'note' | 'person' | 'company' | 'initiative'
  title: string
  subtitle: string | null
  href: string
  updated_at: string
  metadata: Record<string, unknown>
}

export interface StartSourceStatusDetail {
  status: 'pending' | 'ready' | 'empty' | 'unavailable'
  reason: string | null
}

export interface StartOverviewResponse {
  version: 'v1'
  generated_at: string
  last_visit_at: string | null
  resolved_layout: StartLayoutCatalogItem
  quick_command: {
    placeholder: string
    shortcuts: StartQuickCommandShortcut[]
  }
  continue: {
    dominant: StartContinueItem | null
    secondary: StartContinueItem[]
    resume_state: StartResumeState | null
  }
  blocks: {
    weekly_priorities?: { items: Array<{ unit_id: string; sentence: string; valid_until: string | null }> }
    attention_queue: { items: StartAttentionItem[] }
    now: { items: StartNowTile[] }
    workforce_updates: { groups: StartWorkforceUpdateGroup[] }
    recent_emails: { items: StartEmailItem[] }
    upcoming_calendar: { items: StartCalendarItem[] }
    recent_learnings: { items: StartLearningItem[] }
    recent_context: { items: StartContextItem[] }
  }
  source_status: Record<string, StartSourceStatusDetail>
}
