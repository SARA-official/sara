'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/design-system'

export interface ContactLifecycleState {
  state: 'active' | 'trash'
  canRestore?: boolean
  capability: {
    write: boolean
    action_types: readonly string[]
  }
}

interface Props {
  lifecycle: ContactLifecycleState
  onDelete?: () => void
  onRestore?: () => void
  labels?: { delete?: string; restore?: string; locked?: string; group?: string }
  /** The caller may render its own trashed status (e.g. a banner) instead of the short line. */
  showStatus?: boolean
  /** Blocks both actions while a caller-owned lifecycle request is in flight. */
  pending?: boolean
}

/** All lifecycle actions are gated by server-provided capability, never by local deadline math. */
export function ContactLifecycleActions({
  lifecycle,
  onDelete,
  onRestore,
  labels,
  showStatus = true,
  pending = false,
}: Props) {
  const t = useTranslations('crm.contactsV2.lifecycleActions')
  const deleteLabel = labels?.delete ?? t('delete')
  const restoreLabel = labels?.restore ?? t('restore')
  const lockedLabel = labels?.locked ?? t('locked')
  const isTrash = lifecycle.state === 'trash'
  const canDelete =
    !isTrash && lifecycle.capability.write && lifecycle.capability.action_types.includes('delete')
  const canRestore =
    isTrash &&
    lifecycle.canRestore !== false &&
    lifecycle.capability.action_types.includes('restore')

  if (!isTrash && !canDelete) return null

  return (
    <div role="group" aria-label={labels?.group ?? t('group')}>
      {isTrash && showStatus ? <p role="status">{lockedLabel}</p> : null}
      {canDelete ? (
        <Button
          type="button"
          variant="ghost"
          leadingIcon="action.delete"
          disabled={pending}
          onClick={onDelete}
        >
          {deleteLabel}
        </Button>
      ) : null}
      {isTrash ? (
        <Button
          type="button"
          disabled={!canRestore}
          loading={pending}
          title={canRestore ? undefined : lockedLabel}
          onClick={onRestore}
        >
          {restoreLabel}
        </Button>
      ) : null}
    </div>
  )
}
