'use client'

/**
 * The teal-edged row that hands over a finished artefact — the one row in the transcript that
 * carries the accent border.
 *
 * It renders a backend result projection (`purpose: 'result'`) and nothing else. The UI never
 * assembles an artefact out of internal run storage (6C.4). The artefact's own title is stored
 * content and stays in its own language; only the action word and the accessible name are chrome.
 */

import { useTranslations } from 'next-intl'

import { ListRow, SaraIcon, type IconName } from '@/design-system'

import type { ChatArtefactView } from './view-models'
import styles from './ArtefactRow.module.css'

/** Backend kinds map to an icon; an unknown kind falls back rather than inventing a glyph. */
const ARTEFACT_ICON: Readonly<Record<string, IconName>> = {
  report: 'entity.file',
  document_text: 'entity.file',
  asset: 'entity.file',
  email_message: 'entity.email',
  email_attachment: 'entity.email',
  note: 'entity.note',
}

export interface ArtefactRowProps {
  artefact: ChatArtefactView
  /** True once the artefact has been opened, so the row offers to reopen it. */
  isOpened?: boolean
  onOpen: (artefact: ChatArtefactView) => void
}

export function ArtefactRow({ artefact, isOpened = false, onOpen }: ArtefactRowProps) {
  const t = useTranslations('chat')
  const actionLabel = isOpened ? t('artefact.reopen') : t('artefact.open')

  const icon = (
    <span className={styles.icon}>
      <SaraIcon name={ARTEFACT_ICON[artefact.kind ?? ''] ?? 'entity.file'} size="sm" decorative />
    </span>
  )
  const ordinal = <span className={styles.ordinal}>#{artefact.ordinal}</span>
  const action = (
    <span className={styles.action} aria-hidden="true">
      {actionLabel}
    </span>
  )

  return (
    <div className={styles.root}>
      <ListRow
        divider="none"
        leading={icon}
        title={artefact.title}
        meta={ordinal}
        trailing={action}
        onClick={() => onOpen(artefact)}
        aria-label={t('artefact.openLabel', { title: artefact.title })}
        data-sara-chat-artefact={artefact.id}
      />
    </div>
  )
}
