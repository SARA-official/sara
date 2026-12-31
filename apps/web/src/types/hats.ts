/**
 * Hat Types
 *
 * TypeScript types for the Hats/Context system
 */

export interface Hat {
  id: string
  tenant_id: string
  name: string
  description: string | null
  links?: Array<{ label: string; url: string }>
  icon: string
  color: string
  sort_order: number
  prompt_fragment: string | null
  is_default: boolean
  mandate_completeness?: number
  autonomy_level?: 'manual' | 'supervised' | 'semi' | 'auto'
  onboarding_memory?: Record<string, unknown> | null
  created_at: string
  updated_at: string
}

export interface NewHat {
  tenant_id: string
  name: string
  description?: string | null
  links?: Array<{ label: string; url: string }>
  icon?: string
  color?: string
  sort_order?: number
  prompt_fragment?: string
  is_default?: boolean
}

export interface HatUpdate {
  name?: string
  description?: string | null
  links?: Array<{ label: string; url: string }>
  icon?: string
  color?: string
  sort_order?: number
  prompt_fragment?: string
  is_default?: boolean
}

export interface HatContextType {
  activeHat: Hat | null
  setActiveHat: (hat: Hat | null) => void
  hats: Hat[]
  setHats: (hats: Hat[]) => void
  refetchHats: () => Promise<void>
  isLoading: boolean
  /** Actor owning the last-known selection while the fresh list is still being checked. */
  bootstrapUserId?: string | null
}

// Color options for hats
export type HatColor =
  | 'blue'
  | 'red'
  | 'green'
  | 'yellow'
  | 'purple'
  | 'pink'
  | 'gray'
  | 'orange'
  | 'cyan'
  | 'indigo'

// Icon options for hats (Lucide icon names)
export type HatIcon =
  | 'Briefcase'
  | 'User'
  | 'Building'
  | 'Star'
  | 'Zap'
  | 'Coffee'
  | 'Heart'
  | 'Rocket'
  | 'Target'
  | 'Crown'
  | 'Shield'
  | 'Sparkles'
