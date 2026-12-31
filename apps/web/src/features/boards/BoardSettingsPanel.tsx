'use client'

import { BoardContentDialog } from './BoardContentDialog'

interface BoardSettingsPanelProps {
  readonly boardId: string
  readonly primaryTypeName: string | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onManageFields: () => void
  readonly onScopesChanged: () => void
  readonly onArchived: () => void
  readonly fieldCount?: number
}

/** Board settings are the create window in edit form; see `BoardContentDialog`. */
export function BoardSettingsPanel(props: BoardSettingsPanelProps) {
  return <BoardContentDialog mode="settings" {...props} />
}
