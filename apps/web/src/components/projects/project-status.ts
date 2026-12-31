import type { IconName } from '@/design-system'
import type { ProjectStatus } from '@/lib/api/projects'

export const PROJECT_STATUSES = [
  'planning',
  'active',
  'on_hold',
  'completed',
  'cancelled',
] as const satisfies readonly ProjectStatus[]

/** Tone and glyph of the canonical Badge per status; the word always stands beside it. */
export const PROJECT_STATUS_BADGE: Record<
  ProjectStatus,
  { tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger'; icon: IconName }
> = {
  planning: { tone: 'info', icon: 'status.info' },
  active: { tone: 'success', icon: 'status.running' },
  on_hold: { tone: 'warning', icon: 'status.paused' },
  completed: { tone: 'neutral', icon: 'status.completed' },
  cancelled: { tone: 'danger', icon: 'action.cancel' },
}

export const isProjectStatus = (value: string): value is ProjectStatus =>
  (PROJECT_STATUSES as readonly string[]).includes(value)
