'use client'

/**
 * A message that waits for its turn (decided 2026-12-29): the reader wrote it while SARA works, it stands
 * under her line and goes out after her answer. Until then it can be taken back into the field.
 */

import { useTranslations } from 'next-intl'

import { Avatar, Button } from '@/design-system'

import type { WaitingDraft } from '../../data/use-chat-send'
import type { ChatMessageView } from '../../model/read-model'
import { presentSemanticMessage } from '../../model/semantic-message'
import styles from './QueuedTurn.module.css'
import { SemanticMessage } from './SemanticMessage'

/** The one line under a waiting message. */
export function QueuedNote({ offline = false, fileCount = 0, underSaved = false, onWithdraw }: {
  offline?: boolean
  /** The message itself is a row of its own above this line. */
  underSaved?: boolean
  fileCount?: number
  onWithdraw?: () => void
}) {
  const t = useTranslations('chat')
  return (
    <div className={underSaved ? `${styles.note} ${styles.saved}` : styles.note} data-chat-queued-note="">
      <span role="status">
        {t(offline ? 'composer.offline.queued' : 'turn.queued')}
        {fileCount > 0 ? ` (${t('turn.queuedFiles', { count: fileCount })})` : null}
      </span>
      {onWithdraw ? (
        <Button variant="ghost" appearance="link" tone="accent" size="sm" compactPadding onClick={onWithdraw}>
          {t('turn.withdrawWaiting')}
        </Button>
      ) : null}
    </div>
  )
}

export function QueuedTurn({ draft, avatarUrl, offline, onWithdraw }: {
  draft: WaitingDraft
  avatarUrl: string | null
  offline: boolean
  onWithdraw?: (key: string) => void
}) {
  const t = useTranslations('chat')
  const name = t('turn.userLabel')
  // Read like every other message of the reader: the same renderer, only without a saved row behind it.
  const message: ChatMessageView = {
    id: `queued-${draft.key}`,
    threadId: '',
    role: 'user',
    content: draft.text,
    semanticType: 'plain',
    messageKey: null,
    messageParams: {},
    supersededByMessageId: null,
    isSuperseded: false,
    createdAt: null,
    sources: [],
  }
  return (
    <article className={`sara-chat-turn ${styles.root}`} data-chat-queued="" aria-label={name}>
      <span className={styles.avatarSlot} data-chat-avatar-slot="">
        <span className={styles.face}>
          <Avatar size="chat" variant="secondary" label={name} name={name} src={avatarUrl ?? undefined} />
        </span>
      </span>
      <div className={styles.column}>
        <SemanticMessage
          message={message}
          presentation={presentSemanticMessage(message)}
          onAnswerProposal={null}
          onOpenRun={null}
        />
        <QueuedNote
          offline={offline}
          fileCount={draft.fileCount}
          onWithdraw={onWithdraw ? () => onWithdraw(draft.key) : undefined}
        />
      </div>
    </article>
  )
}
