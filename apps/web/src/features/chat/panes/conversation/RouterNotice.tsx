'use client'

/**
 * The notice that names an existing conversation this request resembles, and the one-line note it
 * leaves behind once it is answered.
 *
 * Both sentences are deterministic system copy addressed by catalogue key; the thread title travels
 * as a parameter so it stays in its own language (6C.5). The notice never decides anything itself —
 * it offers the two answers and reports which one was chosen.
 */

import { useTranslations } from 'next-intl'

import { Button, SaraIcon } from '@/design-system'

import { toTranslationValues } from '../../model/translation-values'
import type { ChatRouterNoticeView } from './view-models'
import styles from './RouterNotice.module.css'

export type RouterNoticeChoice = 'keep_separate' | 'continue_there'

export interface RouterNoticeProps {
  notice: ChatRouterNoticeView
  onChoose: (noticeId: string, choice: RouterNoticeChoice) => void
}

export function RouterNotice({ notice, onChoose }: RouterNoticeProps) {
  const t = useTranslations()
  const tChat = useTranslations('chat')

  if (notice.resolutionKey) {
    return <ResolvedNote messageKey={notice.resolutionKey} />
  }

  return (
    <div className={styles.root} data-sara-chat-router-notice={notice.id}>
      <span className={styles.icon}>
        <SaraIcon name="navigation.forward" size="sm" decorative />
      </span>
      <div className={styles.body}>
        <p className={styles.sentence}>
          {t(notice.messageKey, toTranslationValues(notice.params))}
        </p>
        <div className={styles.actions}>
          <Button variant="primary" size="sm" onClick={() => onChoose(notice.id, 'keep_separate')}>
            {tChat('router.keepSeparate')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onChoose(notice.id, 'continue_there')}
          >
            {tChat('router.continueThere')}
          </Button>
        </div>
      </div>
    </div>
  )
}

export interface ResolvedNoteProps {
  /** Catalogue key for the one line the answered notice leaves behind. */
  messageKey: string
}

export function ResolvedNote({ messageKey }: ResolvedNoteProps) {
  const t = useTranslations()

  return (
    <p className={styles.resolved} data-sara-chat-resolved-note="true">
      <SaraIcon name="action.approve" size="xs" decorative />
      <span>{t(messageKey)}</span>
    </p>
  )
}
