'use client'

/**
 * The Work route's band: the canonical `WindowTopBar` (44 px, shared insets) in `WorkspaceLayout`'s
 * `header` slot, filled the way the design fills it.
 *
 * Left: three icon tabs. Todo adds the quiet "what belongs here" text button; Flow and Timeline add
 * the filter text button. Right: Flow's four movement chips, search, and the primary Add.
 *
 * The tabs name the panel `WORK_VIEW_PANEL_ID`; `WorkScreen` draws it and owns the active view.
 */

import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchField,
  SegmentedControl,
} from '@/design-system'
import { WindowTopBar, windowTopBarStyles as topBar } from '@/components/layout/WindowTopBar'

import ui from './WorkUi.module.css'
import styles from './WorkHeader.module.css'

export type WorkView = 'box' | 'flow' | 'timeline'

export const WORK_VIEWS: readonly WorkView[] = ['box', 'flow', 'timeline']

/** The panel the view tabs control. */
export const WORK_VIEW_PANEL_ID = 'work-view-panel'
export const workViewTabId = (view: WorkView) => `work-view-tab-${view}`

const VIEW_ICON = { box: 'navigation.inbox', flow: 'navigation.list', timeline: 'navigation.gantt' } as const
const FLOW_SIGNALS = ['onYou', 'notMoving', 'onSomeoneElse', 'moving'] as const
const BACKEND_GAPS = [
  'triage',
  'handoverMedia',
  'overallProgress',
  'history',
] as const

/** A count the page does not know is "?", zero is no badge at all, and a dash is never a value. */
export type KnownCount = number | null

interface WorkHeaderProps {
  view: WorkView
  onViewChange: (view: WorkView) => void
  searchValue: string
  onSearchChange: (value: string) => void
  inboxCount: KnownCount
  onAdd?: () => void
  /** Filters, grouping, sort and reset for the active view. */
  filterControls?: ReactNode
  /** Number of filters that differ from their default; shown on the filter button. */
  filterCount?: number
  /**
   * Movement counts over the loaded Flow page; `lowerBound` when further pages exist. `null` when
   * Core sent no projection — the chips then show "?".
   */
  signalCounts?: {
    counts: Record<(typeof FLOW_SIGNALS)[number] | 'unknownWait', number>
    lowerBound: boolean
  } | null
}

function InboxCount({ value }: { value: string }) {
  return (
    <span className={styles.count} aria-hidden="true" data-work-el="inbox-badge">
      {value}
    </span>
  )
}

export function WorkHeader({
  view,
  onViewChange,
  searchValue,
  onSearchChange,
  inboxCount,
  onAdd,
  filterControls,
  filterCount = 0,
  signalCounts = null,
}: WorkHeaderProps) {
  const t = useTranslations('work')
  // The four designed chips always; "Unklar" joins them only when such rows are loaded, so an
  // open wait with an unknown recipient is never folded into another state.
  const shownSignals: readonly ((typeof FLOW_SIGNALS)[number] | 'unknownWait')[] =
    signalCounts && signalCounts.counts.unknownWait > 0
      ? [...FLOW_SIGNALS, 'unknownWait']
      : FLOW_SIGNALS
  const signalValue = (signal: (typeof FLOW_SIGNALS)[number] | 'unknownWait') =>
    signalCounts ? `${signalCounts.counts[signal]}${signalCounts.lowerBound ? '+' : ''}` : '?'
  const signalNote = signalCounts
    ? signalCounts.lowerBound
      ? t('flow.countLowerBound')
      : t('flow.historyPartial')
    : t('flow.countUnavailable')
  const [searchOpen, setSearchOpen] = useState(searchValue.length > 0)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (searchValue) setSearchOpen(true)
  }, [searchValue])

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    if (!onAdd) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        !(event.metaKey || event.ctrlKey) ||
        !event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== 'd'
      ) {
        return
      }

      event.preventDefault()
      onAdd()
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onAdd])

  const inboxLabel =
    inboxCount === null
      ? t('command.inboxCountUnavailable')
      : t('command.inboxCount', { count: inboxCount })

  return (
    <WindowTopBar>
      <SegmentedControl
        semantics="tablist"
        size="compact"
        label={t('accessibility.views')}
        value={view}
        onValueChange={(next) => onViewChange(next as WorkView)}
        options={WORK_VIEWS.map((id) => {
          const badge =
            id !== 'box' || view === 'box'
              ? null
              : inboxCount === null
                ? '?'
                : inboxCount > 0
                  ? String(inboxCount)
                  : null
          const name = id === 'box' ? `${t(`views.${id}`)} · ${inboxLabel}` : t(`views.${id}`)
          return {
            value: id,
            id: workViewTabId(id),
            controls: WORK_VIEW_PANEL_ID,
            icon: VIEW_ICON[id],
            ariaLabel: name,
            title: name,
            label: badge ? <InboxCount value={badge} /> : '',
          }
        })}
      />

      {view === 'box' ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              appearance="toolbar"
              foldLabel
              leadingIcon="status.info"
              data-work-el="what-belongs-here"
              title={t('command.whatBelongsHereTitle')}
            >
              {t('command.whatBelongsHere')}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} width="2xl">
            <div className={ui.popoverBody}>
            <h2 className={ui.popoverTitle}>{t('command.whatBelongsHere')}</h2>
            {(['box', 'note', 'todo', 'work'] as const).map((key) => (
              <p className={ui.popoverText} key={key}>
                {t(`command.belongs.${key}`)}
              </p>
            ))}
            <p className={ui.popoverText} data-quiet="true">
              {t('command.belongs.difference')}
            </p>
            <h3 className={ui.popoverTitle}>{t('status.contextsTitle')}</h3>
            <ul className={ui.popoverList}>
              {BACKEND_GAPS.map((key) => (
                <li key={key}>{t(`reads.gaps.${key}`)}</li>
              ))}
            </ul>
            </div>
          </PopoverContent>
        </Popover>
      ) : filterControls ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              appearance="toolbar"
              foldLabel
              leadingIcon="action.filterList"
              data-work-el="filter"
              aria-pressed={filterCount > 0 || undefined}
              title={t('flow.controls')}
            >
              {filterCount > 0
                ? t('flow.filterCount', { count: filterCount })
                : t('actions.filter')}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} width="2xl">
            {filterControls}
            {view === 'flow' ? (
              <ul className={styles.signalsPanel} aria-label={t('flow.signalsLabel')}>
                {shownSignals.map((signal) => (
                  <li
                    key={signal}
                    className={styles.signal}
                    data-signal={signal}
                    title={`${t(`flow.signalHints.${signal}`)} ${signalNote}`}
                  >
                    <span className={styles.signalDot} aria-hidden="true" />
                    <span className={styles.signalPanelLabel}>{t(`flow.signals.${signal}`)}</span>
                    <span className={styles.signalCount}>{signalValue(signal)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </PopoverContent>
        </Popover>
      ) : null}

      <span className={styles.spacer} aria-hidden="true" />

      {view === 'flow' ? (
        <>
          <ul
            className={styles.signals}
            aria-label={t('flow.signalsLabel')}
            data-work-el="flow-chips"
          >
            {shownSignals.map((signal) => (
              <li
                key={signal}
                className={styles.signal}
                data-signal={signal}
                tabIndex={0}
                title={`${t(`flow.signalHints.${signal}`)} ${signalNote}`}
                aria-label={`${t(`flow.signals.${signal}`)}: ${signalCounts ? signalValue(signal) : t('flow.countUnknown')}. ${signalNote}`}
              >
                <span className={styles.signalDot} aria-hidden="true" />
                <span className={styles.signalLabel}>{t(`flow.signals.${signal}`)}</span>
                <span
                  className={styles.signalCount}
                  data-known={signalCounts ? 'true' : undefined}
                  aria-hidden="true"
                >
                  {signalValue(signal)}
                </span>
              </li>
            ))}
          </ul>
          <span className={`${topBar.divider} ${styles.divider}`} aria-hidden="true" />
        </>
      ) : null}

      {searchOpen ? (
        <div className={styles.search} data-work-el="search-field">
          <SearchField
            ref={searchRef}
            value={searchValue}
            aria-label={t('tasks.searchLabel')}
            placeholder={t('tasks.searchPlaceholderShort')}
            clearLabel={t('actions.clearSearch')}
            onChange={onSearchChange}
            onBlur={() => {
              if (!searchValue) setSearchOpen(false)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                onSearchChange('')
                setSearchOpen(false)
              }
            }}
          />
        </div>
      ) : (
        <Button
          variant="ghost"
          appearance="toolbar"
          iconOnly
          icon="action.search"
          data-work-el="search"
          aria-label={t('tasks.searchLabel')}
          title={t('tasks.searchLabel')}
          onClick={() => setSearchOpen(true)}
        />
      )}

      {onAdd ? (
        <Button
          size="sm"
          foldLabel
          leadingIcon="action.create"
          data-work-el="add"
          title={t('actions.addTitle')}
          onClick={onAdd}
        >
          {t('actions.add')}
        </Button>
      ) : null}
    </WindowTopBar>
  )
}
