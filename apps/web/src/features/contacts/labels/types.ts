export type LabelColor =
  | 'slate'
  | 'blue'
  | 'cyan'
  | 'green'
  | 'amber'
  | 'orange'
  | 'red'
  | 'purple'
  | 'pink'

export interface ContactLabel {
  id: string
  name: string
  color: LabelColor
  archived: boolean
  contactCount?: number | null
  companyCount?: number | null
}

export interface LabelOperationError {
  code: 'forbidden' | 'conflict' | 'unavailable' | 'invalid' | 'unknown'
  message: string
}

export interface LabelMutationHandlers {
  create?: (input: { name: string; color: LabelColor }) => Promise<void>
  rename?: (id: string, name: string) => Promise<void>
  recolor?: (id: string, color: LabelColor) => Promise<void>
  /** Name and colour in one versioned write, so an edit of both cannot conflict with itself. */
  update?: (id: string, changes: { name?: string; color?: LabelColor }) => Promise<void>
  reorder?: (ids: readonly string[]) => Promise<void>
  archive?: (id: string) => Promise<void>
  restore?: (id: string) => Promise<void>
}

export interface LabelCopy {
  title: string
  create: string
  name: string
  color: string
  save: string
  cancel: string
  rename: string
  archive: string
  restore: string
  moveUp: string
  moveDown: string
  noLabels: string
  archived: string
  loading: string
  retry: string
  error: string
  contactUsage?: string
  companyUsage?: string
}
