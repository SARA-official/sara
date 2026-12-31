'use client'

import { useLayoutEffect, useRef, useState, type Ref } from 'react'
import { useTranslations } from 'next-intl'
import type { ChatOwnerFeedbackRequest, ChatOwnerFeedbackState } from '@sara/contracts'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/design-system'

import type { ChatMessageActionsView } from './view-models'
import styles from './MessageActions.module.css'

export interface MessageActionsProps {
  messageId: string
  actions: ChatMessageActionsView
  onReferToAnswer?: (messageId: string) => void
  onCopyMessage: ((messageId: string) => void) | null
  onCopyTranscript: (() => void) | null
  onFork: ((messageId: string) => void) | null
  onToggleContext: ((messageId: string, nextInContext: boolean) => void) | null
  onDelete: ((messageId: string) => void) | null
  onToggleDetails?: () => void
  detailsExpanded?: boolean
  detailsId?: string
  /** Given only for a message that has thoughts the reader may see. */
  onToggleThoughts?: () => void
  thoughtsOpen?: boolean
  thoughtsId?: string
  /** The menu has closed after that choice: the caller puts the focus back and places the view. */
  onThoughtsMenuClosed?: () => void
  menuButtonRef?: Ref<HTMLButtonElement>
}

export function MessageActions({
  messageId,
  actions,
  onReferToAnswer,
  onCopyMessage,
  onCopyTranscript,
  onFork,
  onToggleContext,
  onDelete,
  onToggleDetails,
  detailsExpanded = false,
  detailsId,
  onToggleThoughts,
  thoughtsOpen = false,
  thoughtsId,
  onThoughtsMenuClosed,
  menuButtonRef,
}: MessageActionsProps) {
  const t = useTranslations('chat')
  const thoughtsChosen = useRef(false)
  const canCopy = onCopyMessage && actions.canCopy
  const hasMenu = onReferToAnswer || onFork || onToggleContext || onDelete || onToggleDetails ||
    onToggleThoughts
  if (!canCopy && !onCopyTranscript && !hasMenu) return null

  return (
    <TooltipProvider delayDuration={200} skipDelayDuration={300}>
      <div className={styles.root}>
        {canCopy ? (
          <div className={styles.control}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  iconOnly
                  icon="action.copy"
                  data-action="copy"
                  aria-label={t('actions.copyMessage')}
                  onClick={() => onCopyMessage(messageId)}
                />
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>{t('actions.copyMessage')}</TooltipContent>
            </Tooltip>
          </div>
        ) : null}

        {onCopyTranscript ? (
          <div className={styles.control}>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              icon="entity.note"
              aria-label={t('actions.copyTranscript')}
              onClick={onCopyTranscript}
            />
          </div>
        ) : null}

        {hasMenu ? (
          <div className={styles.control}>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  ref={menuButtonRef}
                  variant="ghost"
                  size="xs"
                  iconOnly
                  icon="action.more"
                  data-action="more"
                  aria-label={t('actions.groupLabel')}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                width="md"
                align="start"
                sideOffset={4}
                onCloseAutoFocus={(event) => {
                  if (!thoughtsChosen.current || !onThoughtsMenuClosed) return
                  thoughtsChosen.current = false
                  event.preventDefault()
                  onThoughtsMenuClosed()
                }}
              >
                {onToggleThoughts ? (
                  <DropdownMenuItem
                    icon={thoughtsOpen ? 'action.hide' : 'action.show'}
                    data-action="thoughts"
                    aria-expanded={thoughtsOpen}
                    aria-controls={thoughtsOpen ? thoughtsId : undefined}
                    onSelect={() => {
                      thoughtsChosen.current = true
                      onToggleThoughts()
                    }}
                  >
                    {t(thoughtsOpen ? 'actions.hideThoughts' : 'actions.showThoughts')}
                  </DropdownMenuItem>
                ) : null}
                {onReferToAnswer ? (
                  <DropdownMenuItem icon="entity.thread" data-action="refer-to-answer"
                    onSelect={() => onReferToAnswer(messageId)}>
                    {t('actions.referToAnswer')}
                  </DropdownMenuItem>
                ) : null}
                {onFork ? (
                  <DropdownMenuItem
                    icon="entity.thread"
                    data-action="fork"
                    description={t('actions.forkDescription')}
                    onSelect={() => onFork(messageId)}
                  >
                    {t('actions.fork')}
                  </DropdownMenuItem>
                ) : null}

                {onToggleContext ? (
                  <DropdownMenuItem
                    icon={actions.isInContext ? 'action.hideContext' : 'action.showContext'}
                    data-action="context"
                    data-target-state={actions.contextTarget}
                    description={t(actions.isInContext
                      ? 'actions.excludeFromContextDescription'
                      : 'actions.includeInContextDescription')}
                    onSelect={() => onToggleContext(messageId, actions.contextTarget === 'included')}
                  >
                    {t(actions.isInContext ? 'actions.excludeFromContext' : 'actions.includeInContext')}
                  </DropdownMenuItem>
                ) : null}

                {onDelete ? (
                  <DropdownMenuItem
                    variant="danger"
                    icon="action.delete"
                    data-action="delete"
                    description={t('actions.deleteMessageDescription')}
                    onSelect={() => onDelete(messageId)}
                  >
                    {t('actions.deleteMessage')}
                  </DropdownMenuItem>
                ) : null}

                {onToggleDetails ? (
                  <DropdownMenuItem
                    icon="status.info"
                    data-action="details"
                    description={t('actions.messageDetailsDescription')}
                    aria-expanded={detailsExpanded}
                    aria-controls={detailsId}
                    onSelect={onToggleDetails}
                  >
                    {t('actions.messageDetails')}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  )
}

const feedbackChoices = ['up', 'down'] as const
const feedbackDelayMs = 3_000

type FeedbackChoice = (typeof feedbackChoices)[number]
type FeedbackClick = ChatOwnerFeedbackRequest & { choice: FeedbackChoice }

export type RateMessage = (messageId: string, request: ChatOwnerFeedbackRequest) => Promise<void>

export function MessageFeedbackActions({
  messageId,
  feedback,
  onRate,
}: {
  messageId: string
  feedback?: ChatOwnerFeedbackState
  onRate: RateMessage
}) {
  const t = useTranslations('chat.feedback')
  const [preview, setPreview] = useState<FeedbackClick | null>(null)
  const timer = useRef<number | null>(null)
  const committed = useRef<FeedbackClick | null>(null)
  const delivery = useRef(Promise.resolve())

  useLayoutEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
  }, [])

  useLayoutEffect(() => {
    if (!preview || timer.current === null) return
    const leavePage = () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = null
      setPreview(committed.current)
    }
    window.addEventListener('pagehide', leavePage)
    return () => window.removeEventListener('pagehide', leavePage)
  }, [preview])

  function choose(choice: FeedbackChoice) {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
      setPreview(committed.current)
      return
    }

    const previous = committed.current?.verdict ?? feedback?.verdict
    const click: FeedbackClick = {
      choice,
      verdict: previous === choice ? 'none' : choice,
      request_key: crypto.randomUUID(),
    }
    setPreview(click)
    timer.current = window.setTimeout(() => {
      timer.current = null
      committed.current = click
      // Preserve click order if a later deadline expires before Core acknowledges this message.
      delivery.current = delivery.current.then(async () => {
        try {
          await onRate(messageId, { verdict: click.verdict, request_key: click.request_key })
        } finally {
          if (committed.current === click) committed.current = null
          setPreview(current => current === click ? null : current)
        }
      })
    }, feedbackDelayMs)
  }

  return feedbackChoices.map(choice => {
    const state = preview?.choice === choice ? 'pending'
      : !preview && feedback?.verdict === choice ? 'chosen' : 'open'
    return (
      <div className={styles.control} key={choice}>
        <Button
          appearance="quiet"
          iconOnly
          size="xs"
          icon={choice === 'up' ? 'action.thumbsUp' : 'action.thumbsDown'}
          aria-label={t(choice)}
          aria-pressed={state !== 'open'}
          data-feedback-choice={choice}
          data-feedback-state={state}
          onClick={() => choose(choice)}
        />
      </div>
    )
  })
}
