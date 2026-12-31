'use client'

/**
 * The project header (spec 4.1 and 4.2, prototype v7 markup lines 214-292).
 *
 * Left: the rail toggle when the rail is closed, the title (16/24 semibold) with the favourite star,
 * and the meta line "company · owner". Right: board settings and Add task, the segmented progress
 * bar under them. Below: SARA's summary box with the next milestone, collapsible to a slim grey row.
 *
 * Company and owner are optional. Draw the separator only when both values are present.
 *
 * On a phone the rail is not shown, so the project switcher sits above the title (`switcher`).
 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import {
  Avatar,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  PendingSlot,
  SaraIcon,
} from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import { BoardProgress } from '../toolbar/BoardProgress'
import type { BoardProgress as BoardProgressModel } from '../toolbar/contract'
import styles from './BoardHeader.module.css'

export interface BoardHeaderMilestone {
  readonly label: string
  readonly due: string
  /** Due within a day: drawn in the accent colour. */
  readonly soon: boolean
}

export interface BoardHeaderProps {
  readonly title: string
  readonly favorite: boolean
  readonly favoriteDisabled?: boolean
  readonly onToggleFavorite?: () => void
  readonly onSettings?: () => void
  /** Opens the board's field (property) editor; absent when the board type has none. */
  readonly onManageFields?: () => void
  /** Archives the board after a confirmation; absent when the board cannot be archived here. */
  readonly onArchive?: () => void
  /** The board's name, for the archive confirmation. */
  readonly boardName?: string
  readonly onAddTask: () => void
  readonly addTaskDisabled?: boolean
  readonly progress: BoardProgressModel | null
  /** Shown above the title below 768 px, where the rail is not drawn. */
  readonly switcher?: ReactNode
  readonly railClosed?: boolean
  readonly onOpenRail?: () => void
  readonly company?: string | null
  readonly owner?: string | null
  readonly summary?: string | null
  readonly nextMilestone?: BoardHeaderMilestone | null
  /** Replaces the "company, owner" line where the host has facts of its own. */
  readonly meta?: ReactNode
  readonly addLabel?: string
}

export function BoardHeader({
  title,
  favorite,
  favoriteDisabled = false,
  onToggleFavorite,
  onSettings,
  onManageFields,
  onArchive,
  boardName = '',
  onAddTask,
  addTaskDisabled = false,
  progress,
  switcher,
  railClosed = false,
  onOpenRail,
  company = null,
  owner = null,
  summary = null,
  nextMilestone = null,
  meta,
  addLabel,
}: BoardHeaderProps) {
  const t = useTranslations('tasks')
  /* `auto`: the breakpoint decides (open on desktop, the slim row on a phone, where the board needs
     the height), drawn by CSS so nothing flashes. A click pins it open or collapsed. Spec 4.2: it
     returns to `auto`, and so opens again on desktop, when SARA's text changes. */
  const [summaryState, setSummaryState] = useState<'auto' | 'open' | 'collapsed'>('auto')
  useEffect(() => setSummaryState('auto'), [summary])

  /* Phone (round 3, owner item 9): the header scrolls with the content and the toolbar sticks, as the
     prototype implies, but it never rests half hidden under the app bar. When a scroll settles inside
     the header, it finishes the move to the nearer edge: header fully shown or fully gone. */
  const rootRef = useRef<HTMLDivElement>(null)
  /* A dialog opened from a menu item must wait until the menu has closed and returned focus,
     otherwise the menu's focus return closes the new dialog at once (the gear did nothing). */
  const afterMenuClose = useRef<(() => void) | null>(null)
  useEffect(() => {
    const root = rootRef.current
    const owner = root?.closest<HTMLElement>('[data-sara-scroll-owner]')
    if (!root || !owner || typeof window.matchMedia !== 'function') return
    const phone = window.matchMedia('(width < 768px)')
    let timer: number | undefined
    let touching = false
    const settle = () => {
      if (!phone.matches || touching) return
      const top = owner.scrollTop
      const height = root.offsetHeight
      if (top <= 0 || top >= height) return
      owner.scrollTo({ top: top < height / 2 ? 0 : height, behavior: 'smooth' })
    }
    const onScroll = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(settle, 140)
    }
    const onTouchStart = () => {
      touching = true
    }
    const onTouchEnd = () => {
      touching = false
      onScroll()
    }
    owner.addEventListener('scroll', onScroll, { passive: true })
    owner.addEventListener('touchstart', onTouchStart, { passive: true })
    owner.addEventListener('touchend', onTouchEnd, { passive: true })
    owner.addEventListener('touchcancel', onTouchEnd, { passive: true })
    return () => {
      window.clearTimeout(timer)
      owner.removeEventListener('scroll', onScroll)
      owner.removeEventListener('touchstart', onTouchStart)
      owner.removeEventListener('touchend', onTouchEnd)
      owner.removeEventListener('touchcancel', onTouchEnd)
    }
  }, [])

  const [archiveOpen, setArchiveOpen] = useState(false)
  const favoriteLabel = favorite ? t('header.favoriteRemove') : t('header.favoriteAdd')
  const milestone = (
    <>
      <span className={styles.milestoneIcon}>
        <SaraIcon decorative name="navigation.calendar" size="xs" />
      </span>
      <span className={styles.milestoneLabel}>{t('header.nextMilestone')}</span>
      <PendingSlot inline variant="quiet" label={t('pending.milestone')}>
        {nextMilestone ? (
          <span className={styles.milestoneValue} data-soon={nextMilestone.soon || undefined}>
            {nextMilestone.label}
          </span>
        ) : null}
      </PendingSlot>
      <span className={styles.dot}>·</span>
      <PendingSlot inline variant="quiet" label={t('pending.due')}>
        {nextMilestone ? (
          <span className={styles.milestoneValue} data-soon={nextMilestone.soon || undefined}>
            {nextMilestone.due}
          </span>
        ) : null}
      </PendingSlot>
    </>
  )

  return (
    <div className={styles.header} data-sara-tasks-board-header ref={rootRef}>
      {switcher ? <div className={styles.phoneSwitcher}>{switcher}</div> : null}
      <div className={styles.top}>
        {railClosed && onOpenRail ? (
          <span className={styles.railToggle}>
            <Button
              aria-label={t('rail.open')}
              icon="action.openLeftPanel"
              iconOnly
              onClick={onOpenRail}
              appearance="toolbar"
              title={t('rail.open')}
              variant="ghost"
            />
          </span>
        ) : null}
        <div className={styles.main}>
          <div className={styles.titleRow}>
            <h2 className={styles.title}>{title}</h2>
            {onToggleFavorite ? (
              <Button
                aria-label={favoriteLabel}
                aria-pressed={favorite}
                disabled={favoriteDisabled}
                icon="action.favourite"
                iconOnly
                onClick={onToggleFavorite}
                appearance="toolbar"
                title={favoriteLabel}
                variant="ghost"
              />
            ) : null}
          </div>
          {meta != null || company || owner ? (
            <div className={styles.meta}>
              {meta ?? (
                <>
                  {company ? <span>{company}</span> : null}
                  {company && owner ? <span className={styles.metaDot}>·</span> : null}
                  {owner ? <span>{t('header.owner', { name: owner })}</span> : null}
                </>
              )}
            </div>
          ) : null}
        </div>
        <div className={styles.actions}>
          <span className={styles.buttons}>
            {/* The gear is the board's one menu on every board type and width (round 3, item 12):
                settings (name, description, contents), fields, archive. Everything the old board
                menu offered stays reachable here. */}
            {onSettings || onManageFields || onArchive ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label={t('header.settings')}
                    icon="navigation.settings"
                    iconOnly
                    appearance="toolbar"
                    title={t('header.settings')}
                    variant="neutral"
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  density="compact"
                  onCloseAutoFocus={(event) => {
                    const next = afterMenuClose.current
                    if (!next) return
                    event.preventDefault()
                    afterMenuClose.current = null
                    next()
                  }}
                >
                  {onSettings ? (
                    <DropdownMenuItem icon="navigation.settings" onSelect={() => { afterMenuClose.current = onSettings }}>
                      {t('header.settings')}
                    </DropdownMenuItem>
                  ) : null}
                  {onManageFields ? (
                    <DropdownMenuItem icon="action.columns" onSelect={() => { afterMenuClose.current = onManageFields }}>
                      {t('toolbar.board.manageFields')}
                    </DropdownMenuItem>
                  ) : null}
                  {onArchive ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem icon="action.archive" onSelect={() => { afterMenuClose.current = () => setArchiveOpen(true) }} variant="danger">
                        {t('toolbar.board.archive')}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <span className={styles.addFull}>
              <Button
                disabled={addTaskDisabled}
                leadingIcon="action.create"
                onClick={onAddTask}
                size="compact"
                title={addLabel ?? t('header.addTaskTitle')}
                variant="primary"
              >
                {addLabel ?? t('header.addTask')}
              </Button>
            </span>
          </span>
          <span className={styles.progress}>{progress ? <BoardProgress progress={progress} /> : null}</span>
        </div>
      </div>

      {/* Owner: no summary, nothing shown (box, slim row and the milestone line with them). */}
      {summary && summaryState !== 'open' ? (
        <button
          aria-expanded="false"
          className={styles.summaryRow}
          data-summary-auto={summaryState === 'auto' || undefined}
          aria-label={t('header.summaryExpand')}
          onClick={() => setSummaryState('open')}
          title={t('header.summaryExpand')}
          type="button"
        >
          {/* Phone only: SARA's portrait leads the slim row. */}
          <span className={styles.rowAvatar}>
            <Avatar decorative size="2xs" src={SARA_PORTRAIT_SRC ?? undefined} variant="primary" />
          </span>
          <span className={styles.summaryRowLabel}>{t('header.summary')}</span>
          {/* Desktop: "· Next milestone M1 · Tomorrow". Phone: only the values, each shown whole or not at all. */}
          <span className={styles.rowMilestone}>
            <span className={styles.metaDot}>·</span>
            {milestone}
          </span>
          <span className={styles.spacer} />
          <span className={styles.chevron}>
            <SaraIcon decorative name="action.expand" size="sm" />
          </span>
        </button>
      ) : null}
      {summary && summaryState !== 'collapsed' ? (
        <section
          aria-label={t('header.summary')}
          className={styles.summary}
          data-summary-auto={summaryState === 'auto' || undefined}
        >
          <span className={styles.avatar}>
            <Avatar decorative size="chat" src={SARA_PORTRAIT_SRC ?? undefined} variant="primary" />
          </span>
          <div className={styles.summaryBody}>
            <p className={styles.summaryText}>{summary}</p>
            <div className={styles.summaryFoot}>{milestone}</div>
          </div>
          <span className={styles.collapse}>
            <Button
              aria-label={t('header.summaryCollapse')}
              icon="navigation.chevronUp"
              iconOnly
              onClick={() => setSummaryState('collapsed')}
              appearance="toolbar"
              title={t('header.summaryCollapse')}
              variant="ghost"
            />
          </span>
        </section>
      ) : null}
      {onArchive ? (
        <Dialog onOpenChange={setArchiveOpen} open={archiveOpen}>
          <DialogContent
            closeLabel={t('actions.close')}
            description={t('toolbar.board.archiveBody')}
            title={t('toolbar.board.archiveTitle', { name: boardName })}
          >
            <DialogFooter>
              <Button onClick={() => setArchiveOpen(false)} variant="secondary">
                {t('toolbar.board.archiveCancel')}
              </Button>
              <Button
                onClick={() => {
                  setArchiveOpen(false)
                  onArchive()
                }}
                variant="danger"
              >
                {t('toolbar.board.archiveConfirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  )
}
