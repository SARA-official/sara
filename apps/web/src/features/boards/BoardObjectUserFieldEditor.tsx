'use client'

import { useTranslations } from 'next-intl'
import type { BoardEntityField } from '@sara/contracts'
import { useTaskAssigneeOptions } from '@/features/tasks/data/use-task-assignee-options'
import { BoardUserFieldEditor } from './BoardUserFieldEditor'
import type { BoardPresentationColumn, BoardPresentationRow } from './boardPresentation'
import type {
  BoardCellCommit,
  BoardCellConflictDraft,
  BoardCellEditStatus,
} from './useBoardCellEdits'
import styles from './BoardForm.module.css'

/** Read-only User fields still resolve through the roster; a UUID is never a display label. */
export function BoardObjectUserFieldValue({ userId }: { readonly userId: string | null }) {
  const t = useTranslations('tasks.detail.boardProperties.userPicker')
  const roster = useTaskAssigneeOptions()
  const user = roster.data?.find((option) => option.kind === 'user' && option.id === userId)
  return <span>{userId ? (user?.label ?? t('unknown')) : t('placeholder')}</span>
}

/** The existing roster picker submits through the caller's canonical object-cell CAS writer. */
export function BoardObjectUserFieldEditor({
  field,
  row,
  column,
  status,
  conflict,
  onCommit,
  onResolveConflict,
}: {
  readonly field: BoardEntityField
  readonly row: BoardPresentationRow
  readonly column: BoardPresentationColumn
  readonly status: BoardCellEditStatus | null
  readonly conflict: BoardCellConflictDraft | null
  readonly onCommit: (change: BoardCellCommit) => void
  readonly onResolveConflict: (choice: 'retry' | 'discard') => void
}) {
  const t = useTranslations('tasks.detail.boardProperties.userPicker')
  const roster = useTaskAssigneeOptions()
  const currentId =
    typeof row.cells[column.key] === 'string' ? (row.cells[column.key] as string) : null
  const user = roster.data?.find((option) => option.kind === 'user' && option.id === currentId)
  return (
    <div className={styles.field}>
      <span>
        {currentId ? (user?.label ?? t('unknown')) : t('placeholder')}
      </span>
      <BoardUserFieldEditor
        field={field}
        currentUserId={currentId}
        users={roster.data ?? []}
        loading={roster.isLoading}
        unavailable={roster.isError}
        status={status}
        conflicted={conflict !== null}
        onSelect={(userId) => onCommit({ input: { text: userId }, display: userId })}
        onClear={() => onCommit({ input: null, display: null })}
        onResolveConflict={onResolveConflict}
      />
    </div>
  )
}
