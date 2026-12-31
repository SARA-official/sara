'use client'

import { useTranslations } from 'next-intl'
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Multiselect,
  MultiselectList,
  type MultiselectOption,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchField,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  type IconName,
} from '@/design-system'

import styles from './EmailsToolbar.module.css'

export type EmailsToolbarChipKey = 'important' | 'urgent' | 'prepared' | 'needsYou' | 'unread' | 'attachment'

export interface EmailsToolbarChip {
  key: EmailsToolbarChipKey
  label: string
  /** Count within the other active filters; null shows nothing while the answer is pending (a disabled chip shows the quiet placeholder). */
  count: number | null
  active: boolean
  disabled?: boolean
  /** Shown as tooltip when the chip is disabled (why it is not wired yet). */
  disabledReason?: string
  /** Tooltip of an enabled chip: what the number or filter means (never a guarantee). */
  hint?: string
  onToggle: () => void
}

export interface EmailsToolbarSortOption {
  value: string
  label: string
}

export interface EmailsToolbarMailbox {
  /** Mailboxes the user can pick: label (name) and address. Empty while the list is loading or failed. */
  options: readonly { id: string; label: string; email: string }[]
  /** Selected ids; an empty selection means all mailboxes. */
  selected: readonly string[]
  onChange: (ids: string[]) => void
}

export interface EmailsToolbarProps {
  searchValue: string
  searchBusy?: boolean
  onSearchChange: (value: string) => void
  /** Result count text, long ("6 Mails" / "50 von 131") and short ("6" / "50") for narrow widths. */
  countLong: string
  countShort: string
  /** What the count covers and what the list does not show, in real numbers. Null while unknown. */
  countHint?: string | null
  chips: readonly EmailsToolbarChip[]
  /** Content of the filter popover (see EmailsFilterPopover). */
  filterContent: ReactNode
  activeFilterCount: number
  sortOptions: readonly EmailsToolbarSortOption[]
  sortValue: string
  onSortChange: (value: string) => void
  onNewMail: () => void
  mailbox: EmailsToolbarMailbox
  /** The folder column is collapsed: its re-open button floats over the bar's start edge, so the bar makes room. */
  reserveToggle?: boolean
  /** The drafts folder has no search, quick filters, filter or sort in Core: only the count and "Neue E-Mail" remain. */
  draftsOnly?: boolean
}

/**
 * The canonical `Multiselect` for the mailbox filter. "Alle Postfächer" is the leading row and stands for no
 * filter: picking it clears the rest, picking a mailbox unpicks it, and a selection covering every mailbox
 * collapses to it. The shell keeps `selected = []` for all.
 */
export function EmailsMailboxCombobox({
  mailbox,
  variant,
}: {
  mailbox: EmailsToolbarMailbox
  variant: 'toolbar' | 'field'
}) {
  const t = useTranslations('email.listV2.toolbar')
  const filtered = mailbox.selected.length > 0 && mailbox.selected.length < mailbox.options.length
  const options: MultiselectOption[] = mailbox.options.map((option) => ({
    value: option.id,
    label: option.label,
    description: option.label !== option.email ? option.email : undefined,
    searchText: option.email,
  }))
  const common = {
    options,
    value: mailbox.selected,
    onValueChange: (next: string[]) => mailbox.onChange(next.length >= mailbox.options.length ? [] : next),
    label: t('mailbox'),
    allLabel: t('mailboxAll'),
    searchLabel: t('mailboxSearch'),
    searchPlaceholder: t('mailboxSearch'),
    emptyMessage: t('mailboxEmpty'),
  }
  if (variant === 'field') return <MultiselectList {...common} />
  return (
    <Tooltip>
      <Multiselect
        {...common}
        trigger={
          <TooltipTrigger asChild appearance="bare">
            <Button
              // Neutral outlined when all; when filtered the canonical amber toggle look of the active chips
              // (warning tint + border + text), open or closed. Never the teal secondary.
              variant="neutral"
              tone={filtered ? 'amber' : undefined}
              aria-pressed={filtered || undefined}
              size="sm"
              iconOnly
              icon="entity.mailbox"
              aria-label={filtered ? t('mailboxActive', { count: mailbox.selected.length }) : t('mailbox')}
            />
          </TooltipTrigger>
        }
      />
      <TooltipContent>{t('mailbox')}</TooltipContent>
    </Tooltip>
  )
}

/** Spare room the bar keeps, and the extra room needed before a richer stage comes back (no flicker on a 1 px change). */
const BAR_SAFETY_PX = 16
const BAR_HYSTERESIS_PX = 8
/** Search field floors: normal, and the last stage before the bar scrolls. Written to the bar as CSS variables so the stylesheet and the measurement share them. */
const SEARCH_FLOOR_PX = 128
const SEARCH_FLOOR_SMALL_PX = 96
/**
 * The three quick chips that are always shown (decided 2026-11-13). Everything else may collapse into the Filter popover.
 * Order of what gives way when the bar is too narrow, one stage after the other:
 *   0 everything   1 secondary chips into the popover   2 count as the short form   3 "Neue E-Mail" icon-only
 *   4 search field at its smaller floor   5 nothing fits: the bar scrolls sideways (nothing is clipped, no chip collapses)
 */
const PRIMARY_CHIP_KEYS: readonly EmailsToolbarChipKey[] = ['important', 'urgent', 'unread']
const LAST_STAGE = 5

export const CHIP_ICON: Record<EmailsToolbarChipKey, IconName | undefined> = {
  important: 'status.importance',
  urgent: 'status.urgency',
  prepared: 'status.prepared',
  needsYou: undefined,
  unread: undefined,
  attachment: 'navigation.files',
}

/** Presentational: owns no data. Chips are pressed toggles (neutral pill Button, aria-pressed); Wichtig and Dringend are amber. */
export function EmailsToolbar({
  searchValue,
  searchBusy,
  onSearchChange,
  countLong,
  countShort,
  countHint,
  chips,
  filterContent,
  activeFilterCount,
  sortOptions,
  sortValue,
  onSortChange,
  onNewMail,
  mailbox,
  draftsOnly = false,
  reserveToggle = false,
}: EmailsToolbarProps) {
  const t = useTranslations('email.listV2.toolbar')
  const primaryChips = PRIMARY_CHIP_KEYS.map((key) => chips.find((chip) => chip.key === key)).filter(
    (chip): chip is EmailsToolbarChip => chip !== undefined,
  )
  const secondaryChips = chips.filter((chip) => !PRIMARY_CHIP_KEYS.includes(chip.key))
  const renderChips = (list: readonly EmailsToolbarChip[]) =>
    list.map((chip) => {
      const icon = CHIP_ICON[chip.key]
      const tone = chip.key === 'important' || chip.key === 'urgent' ? 'amber' : undefined
      const button = (
        <Button
          variant="neutral"
          shape="pill"
          size="sm"
          tone={tone}
          leadingIcon={icon}
          aria-pressed={chip.active}
          disabled={chip.disabled}
          onClick={chip.onToggle}
        >
          {chip.label}
          {chip.count !== null ? (
            <span className={styles.chipCount}>{chip.count}</span>
          ) : chip.disabled ? (
            <span className={styles.chipCount}>{t('noCount')}</span>
          ) : null}
        </Button>
      )
      const tip = chip.disabled ? chip.disabledReason : chip.hint
      if (!tip) return <span key={chip.key}>{button}</span>
      return (
        <Tooltip key={chip.key}>
          <TooltipTrigger asChild appearance="bare">
            <span
              tabIndex={0}
              className={styles.hintTarget}
              {...({ 'aria-description': tip } as Record<string, string>)}
            >
              {button}
            </span>
          </TooltipTrigger>
          <TooltipContent>{tip}</TooltipContent>
        </Tooltip>
      )
    })

  // Measured, staged layout. The BAR width (not the viewport: the folder column and the reading pane change it) decides
  // how much of the bar is shown; see LAST_STAGE for the order. Every width is the real one: the secondary chips and the
  // long count stay mounted (hidden, still measurable) when they give way, so the width needed to bring them back is
  // always known. The three quick chips are never hidden. A stage fits when
  //   pad-left + pad-right + gap * (items - 1) + search floor + count + chips + tools + button + BAR_SAFETY_PX <= bar.clientWidth
  // (the spacer is an item with no width). A richer stage than the current one needs BAR_HYSTERESIS_PX more.
  // Re-measured on every size change of the bar or of one of its parts, so a layout restored after first paint
  // (folder column closed from storage, chip counts arriving) always ends in the stage that fits the final width.
  const barRef = useRef<HTMLDivElement>(null)
  const secondaryRef = useRef<HTMLDivElement>(null)
  const naturalButtonRef = useRef(0)
  const [stage, setStage] = useState(0)
  useLayoutEffect(() => {
    const bar = barRef.current
    if (!bar) return
    const measure = () => {
      // From here on the measurement decides; until now the stylesheet's width guess kept the first frame stable.
      bar.setAttribute('data-measured', '')
      const cs = getComputedStyle(bar)
      const gap = parseFloat(cs.columnGap) || 0
      const children = Array.from(bar.children) as HTMLElement[]
      const width = (selector: string) => {
        const el = bar.querySelector<HTMLElement>(selector)
        return el ? el.getBoundingClientRect().width : 0
      }
      const part = (key: string) => bar.querySelector<HTMLElement>(`[data-bar-${key}]`)
      const fixed = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) + gap * Math.max(0, children.length - 1) + BAR_SAFETY_PX
      const countEl = part('count')
      const countLong = Math.max(width('[data-bar-probe-long]'), countEl ? (countEl.querySelector<HTMLElement>('[data-bar-count-long]')?.getBoundingClientRect().width ?? 0) : 0)
      const countShort = Math.max(width('[data-bar-probe-short]'), countEl ? (countEl.querySelector<HTMLElement>('[data-bar-count-short]')?.getBoundingClientRect().width ?? 0) : 0)
      const primaryW = width('[data-bar-primary]')
      const secondaryW = secondaryRef.current ? secondaryRef.current.getBoundingClientRect().width : 0
      const toolsW = width('[data-bar-tools]')
      const iconButtonW = bar.querySelector<HTMLElement>('[data-bar-tools] button')?.getBoundingClientRect().width ?? 0
      const newMail = bar.querySelector<HTMLElement>('[data-bar-new-mail]')
      if (newMail && !newMail.hasAttribute('data-icon-only')) naturalButtonRef.current = newMail.getBoundingClientRect().width
      const buttonFull = naturalButtonRef.current || (newMail?.getBoundingClientRect().width ?? 0)
      const hasSearch = part('search') !== null
      const hasChips = primaryW > 0
      const chipsGap = parseFloat(getComputedStyle(part('chips') ?? bar).columnGap) || 0
      const chipsAll = primaryW + (secondaryW > 0 ? chipsGap + secondaryW : 0)
      const need = (candidate: number) =>
        Math.ceil(
          fixed +
            (hasSearch ? (candidate >= 4 ? SEARCH_FLOOR_SMALL_PX : SEARCH_FLOOR_PX) : 0) +
            (candidate >= 2 ? countShort : countLong) +
            (hasChips ? (candidate >= 1 ? primaryW : chipsAll) : 0) +
            toolsW +
            (candidate >= 3 ? iconButtonW : buttonFull),
        )
      const available = bar.clientWidth
      setStage((current) => {
        for (let candidate = 0; candidate < LAST_STAGE; candidate += 1) {
          if (need(candidate) + (candidate < current ? BAR_HYSTERESIS_PX : 0) <= available) return candidate
        }
        return LAST_STAGE
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    for (const child of Array.from(bar.children)) observer.observe(child)
    if (secondaryRef.current) observer.observe(secondaryRef.current)
    return () => observer.disconnect()
  }, [draftsOnly, chips.length, countLong, Boolean(countHint), countShort, t])
  const collapsed = stage >= 1
  const activeSecondaryCount = secondaryChips.filter((chip) => chip.active && !chip.disabled).length
  // The quick chips are always visible and show their own state; only a chip hidden in the popover adds to the badge.
  const filterBadgeCount = activeFilterCount + (collapsed ? activeSecondaryCount : 0)

  return (
    <TooltipProvider delayDuration={200}>
      <div
        ref={barRef}
        className={styles.bar}
        data-stage={stage}
        data-reserve-toggle={reserveToggle || undefined}
        style={{ '--bar-search-floor': `${SEARCH_FLOOR_PX}px`, '--bar-search-floor-small': `${SEARCH_FLOOR_SMALL_PX}px` } as CSSProperties}
        role="toolbar"
        aria-label={t('label')}
      >
        {draftsOnly ? null : (
        <div className={styles.search} data-bar-search="">
          <SearchField
            value={searchValue}
            onChange={onSearchChange}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchLabel')}
            clearLabel={t('clearSearch')}
            loading={searchBusy}
            loadingLabel={t('searching')}
          />
        </div>
        )}
        {countHint ? (
          <Tooltip>
            <TooltipTrigger asChild appearance="bare">
              <span
                tabIndex={0}
                className={styles.count}
                data-bar-count=""
                {...({ 'aria-description': countHint } as Record<string, string>)}
              >
                <span className={styles.countLong} data-bar-count-long="">{countLong}</span>
                <span className={styles.countShort} data-bar-count-short="">{countShort}</span>
                <span className={styles.probeLong} data-bar-probe-long="" aria-hidden="true" />
                <span className={styles.probeShort} data-bar-probe-short="" aria-hidden="true" />
              </span>
            </TooltipTrigger>
            <TooltipContent>{countHint}</TooltipContent>
          </Tooltip>
        ) : (
          <span className={styles.count} data-bar-count="" aria-hidden="true">
            <span className={styles.countLong} data-bar-count-long="">{countLong}</span>
            <span className={styles.countShort} data-bar-count-short="">{countShort}</span>
            <span className={styles.probeLong} data-bar-probe-long="" aria-hidden="true" />
            <span className={styles.probeShort} data-bar-probe-short="" aria-hidden="true" />
          </span>
        )}

        {draftsOnly ? null : (
        <>
        <div className={styles.chips} data-bar-chips="" role="group" aria-label={t('chipsLabel')}>
          <div className={styles.chipRow} data-bar-primary="">
            {renderChips(primaryChips)}
          </div>
          {secondaryChips.length > 0 ? (
            <div ref={secondaryRef} className={styles.chipRow} data-collapsed={collapsed || undefined}>
              {renderChips(secondaryChips)}
            </div>
          ) : null}
        </div>

        <div className={styles.tools} data-bar-tools="">
          <EmailsMailboxCombobox mailbox={mailbox} variant="toolbar" />
          <span className={styles.filterWrap}>
          <Popover>
            <Tooltip>
              <TooltipTrigger asChild appearance="bare">
                <PopoverTrigger asChild appearance="bare">
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="action.filterList"
                    aria-label={filterBadgeCount > 0 ? t('filterActive', { count: filterBadgeCount }) : t('filter')}
                  />
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent>{t('filter')}</TooltipContent>
            </Tooltip>
            <PopoverContent align="end" width="2xl">
              <div>
                {collapsed && secondaryChips.length > 0 ? (
                  <div className={styles.popoverChips} role="group" aria-label={t('chipsLabel')}>
                    {renderChips(secondaryChips)}
                  </div>
                ) : null}
                {filterContent}
              </div>
            </PopoverContent>
          </Popover>
          {filterBadgeCount > 0 ? (
            <span className={styles.filterBadge} aria-hidden="true">
              {filterBadgeCount}
            </span>
          ) : null}
          </span>

          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild appearance="bare">
                <DropdownMenuTrigger asChild variant="ghost" appearance="bare">
                  <Button variant="ghost" size="sm" iconOnly icon="action.sort" aria-label={t('sort')} />
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>{t('sort')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" aria-label={t('sortLabel')}>
              {sortOptions.map((option) => (
                <DropdownMenuItem
                  key={option.value}
                  variant="ghost"
                  icon={option.value === sortValue ? 'action.approve' : undefined}
                  onSelect={() => onSortChange(option.value)}
                >
                  {option.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        </>
        )}

        <span className={styles.spacer} data-bar-spacer="" />
        {stage >= 3 ? (
          <Tooltip>
            <TooltipTrigger asChild appearance="bare">
              <Button
                variant="primary"
                size="sm"
                iconOnly
                icon="action.create"
                aria-label={t('newMail')}
                data-bar-new-mail=""
                data-icon-only=""
                onClick={onNewMail}
              />
            </TooltipTrigger>
            <TooltipContent>{t('newMail')}</TooltipContent>
          </Tooltip>
        ) : (
          <Button variant="primary" size="sm" leadingIcon="action.create" data-bar-new-mail="" onClick={onNewMail}>
            {t('newMail')}
          </Button>
        )}
      </div>
    </TooltipProvider>
  )
}

