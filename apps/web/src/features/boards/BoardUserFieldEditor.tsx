'use client'

import { useTranslations } from 'next-intl'
import type { BoardEntityField } from '@sara/contracts'
import type { TaskAssigneeOption } from '@/features/tasks/panes/detail/contract'
import { Button, Combobox } from '@/design-system'
import styles from './BoardForm.module.css'

export function BoardUserFieldEditor({
  field,
  currentUserId,
  users,
  loading,
  unavailable,
  status,
  conflicted,
  onSelect,
  onClear,
  onResolveConflict,
}: {
  readonly field: BoardEntityField
  readonly currentUserId: string | null
  readonly users: readonly TaskAssigneeOption[]
  readonly loading: boolean
  readonly unavailable: boolean
  readonly status: 'saving' | 'saved' | 'conflict' | null
  readonly conflicted: boolean
  readonly onSelect: (userId: string) => void
  readonly onClear: () => void
  readonly onResolveConflict: (choice: 'retry' | 'discard') => void
}) {
  const t = useTranslations('tasks.detail.boardProperties.userPicker')
  const userOptions = users
    .filter((user) => user.kind === 'user')
    .map((user) => ({ value: `user:${user.id}`, label: user.label }))
  const currentChoice =
    currentUserId && userOptions.some((option) => option.value === `user:${currentUserId}`)
      ? `user:${currentUserId}`
      : null
  return (
    <div className={styles.field} data-user-field-editor={field.id}>
      <div className={styles.fieldRow}>
        <Combobox
          options={userOptions}
          value={currentChoice}
          onValueChange={(value) => {
            if (!value?.startsWith('user:')) return
            onSelect(value.slice('user:'.length))
          }}
          label={t('label', { name: field.name })}
          placeholder={t('placeholder')}
          searchLabel={t('searchLabel', { name: field.name })}
          searchPlaceholder={t('searchPlaceholder')}
          emptyMessage={t('emptyMessage')}
          loading={loading}
          disabled={unavailable || status === 'saving' || status === 'conflict'}
          size="sm"
        />
        {currentUserId ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={field.is_required || status === 'saving' || status === 'conflict'}
            onClick={onClear}
          >
            {t('clear')}
          </Button>
        ) : null}
      </div>
      {unavailable ? (
        <p role="alert" className={styles.error}>
          {t('unavailable')}
        </p>
      ) : null}
      {conflicted ? (
        <div role="status" className={styles.row}>
          <span className={styles.hint}>{t('conflict')}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onResolveConflict('retry')}
          >
            {t('retry')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onResolveConflict('discard')}
          >
            {t('discard')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
