'use client'

/**
 * The one toolbar row of the project screen, drawn to `SARA Tasks & Boards v7.dc.html` (lines
 * 340-662) and spec 4.3, 5 and 6 (round 2): on the left the layout switch, the Views
 * dropdown and the view options (···); on the right the filter chips, Reset / Save view while the
 * view is dirty, then Filter, Sort, Columns, Display and the search.
 *
 * The board header (title, star, meta, gear, Add task, progress bar) and the board switcher are not
 * here any more: `panes/header/BoardHeader.tsx` draws them above this row.
 *
 * It is the first sticky child of the `WorkspaceLayout` scroll owner (OD-3), pinned on both axes,
 * so the board scrolls horizontally underneath it. On a phone only the query controls are drawn, in
 * one row that scrolls inside itself; the layout switch and Views open from the phone footer's
 * "Ansicht" sheet, the filter also from its "Filter" sheet. The page never scrolls sideways.
 *
 * **The lens segments are the truthful-display rule in miniature** (only drawn where a host asks
 * for them): a `count` of `null` prints no number, and an unsupported lens renders disabled with
 * its reason, `aria-disabled` rather than `disabled` so the reason stays reachable.
 */

import { Fragment, useEffect, useId, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { Button, Dialog, DialogContent, Popover, PopoverContent, PopoverTrigger, Sheet, SheetContent, Switch } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatNumber } from '@/i18n/formats'

import { TASKS_LENS_KEYS, type TasksLensKey } from '../../model/url-state'
import type { TasksToolbarProps } from './contract'
import { TasksFilterMenu } from './TasksFilterMenu'
import { LayoutSwitch } from './LayoutSwitch'
import { isDateLayout, layoutOfView, TASKS_LAYOUTS, viewOfLayout, type TasksLayout } from './layout'
import { activeSavedView, NativeViewsMenu, ViewDirtyActions, ViewsMenu } from './ViewsMenu'
import { TasksSearchField } from './TasksSearchField'
import { TasksSortMenu } from './TasksSortMenu'
import { ToolbarControl } from './ToolbarControl'
import { TasksGroupMenu } from './popovers/TasksGroupMenu'
import { TasksDisplayMenu } from './popovers/TasksDisplayMenu'
import { setTasksPhoneSheet, useTasksPhoneSheet } from './phone-sheet-store'
import styles from './TasksToolbar.module.css'

/** Why a lens cannot be applied, one catalogue key per lens. */
const LENS_UNAVAILABLE_KEY: Readonly<Record<TasksLensKey, string>> = {
  everything: 'toolbar.lensUnavailable.everything',
  needsMe: 'toolbar.lensUnavailable.needsMe',
  agents: 'toolbar.lensUnavailable.agents',
}

/** What a host without date layouts (a record board) offers: the two URL views. */
const BASE_LAYOUTS: readonly TasksLayout[] = ['board', 'list']

/** The key that opens the shortcut list, printed in it and on the controls. */
const SHORTCUTS_KEY = '?'

/** The shortcuts this route answers to, in the order a reader meets them. Keys are not words. */
const SHORTCUT_ROWS = [
  { keys: '?', label: 'toolbar.shortcuts.open' },
  { keys: '← →', label: 'toolbar.shortcuts.columns' },
  { keys: 'M', label: 'toolbar.shortcuts.move' },
  { keys: '↑ ↓', label: 'toolbar.shortcuts.choose' },
  { keys: 'Enter', label: 'toolbar.shortcuts.confirm' },
  { keys: 'Esc', label: 'toolbar.shortcuts.close' },
] as const

export function TasksToolbar({
  recordControls,
  testMode,
  showLenses = true,
  layoutPending = false,
  onManageColumns,
  manageColumnsBusy = false,
  groupControls,
  displayControls,
  savedViews: savedViewsProp,
  layout: layoutProp,
  onLayoutChange,
  chips,
  filtersDirty = false,
  onResetFilters,
  lenses,
  activeLens,
  onLensChange,
  view,
  onViewChange,
  search,
  onSearchChange,
  searchExpanded,
  onSearchExpandedChange,
  filters,
  onFiltersChange,
  statusNot,
  onStatusNotChange,
  assigneeOptions,
  viewerUserProfileId,
  resultCount,
  resultTotal,
  boardOptions,
  statusOptions,
  priorityOptions,
  sort,
  onSortChange,
  direction,
  onDirectionChange,
  groupLabel,
  busy = false,
}: TasksToolbarProps) {
  const t = useTranslations('tasks')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const reasonPrefix = useId()
  const [shortcutsOpen, setShortcutsOpen] = useState(false)

  /* "?" opens the shortcut list from anywhere on the route, except while typing. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== SHORTCUTS_KEY || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      setShortcutsOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const savedViews = savedViewsProp ?? recordControls?.savedViews
  const layout = layoutProp ?? layoutOfView(view)
  const changeLayout = (next: TasksLayout) => {
    if (onLayoutChange) onLayoutChange(next)
    else if (!isDateLayout(next)) onViewChange(viewOfLayout(next))
  }
  const dirty = filtersDirty || Boolean(activeSavedView(savedViews)?.dirty)
  const lensByKey = new Map(lenses.map((lens) => [lens.key, lens]))
  const groupText = groupLabel ?? t('toolbar.groupStatus')
  /* A native task board has no saved views in Core yet: it draws the dropdown as designed, with
     the view list marked as pending data. A host with saved views draws them. */
  const nativeViews = !savedViews && onLayoutChange !== undefined

  const testModeRow = testMode ? (
    <label className={styles.switchRow} htmlFor={`${reasonPrefix}-test-mode`}>
      <span className={styles.switchLabel}>{t('toolbar.testMode')}</span>
      <Switch
          flush
        checked={testMode.checked}
        id={`${reasonPrefix}-test-mode`}
        onCheckedChange={testMode.onCheckedChange}
      />
    </label>
  ) : null

  const phoneSheet = useTasksPhoneSheet()
  const views =
    savedViews && (savedViews.tabs.length > 0 || savedViews.onAdd) ? (
      <ViewsMenu model={savedViews} />
    ) : nativeViews ? (
      <NativeViewsMenu />
    ) : null
  const filterMenuProps = {
    activeCount: recordControls?.filterCount,
    assigneeOptions,
    boardOptions,
    busy,
    content: recordControls?.filterContent,
    disabled: recordControls?.filterDisabled,
    filters,
    onFiltersChange,
    onStatusNotChange,
    priorityOptions,
    resultCount,
    resultTotal,
    statusNot,
    statusOptions,
    viewerUserProfileId,
  }

  return (
    <div
      aria-label={t('screen.toolbarLabel')}
      className={styles.toolbar}
      data-layout-pending={layoutPending || undefined}
      data-sara-tasks-pane="toolbar"
      data-status-layout-pending={Boolean(filters.boardId && manageColumnsBusy) || undefined}
      role="toolbar"
    >
      {/* First focus target for keyboard readers: invisible until focused, absent on touch-only
          devices (TasksToolbar.module.css). */}
      <span className={styles.shortcutsSkip}>
        <Button
          aria-keyshortcuts={SHORTCUTS_KEY}
          onClick={() => setShortcutsOpen(true)}
          size="sm"
          type="button"
          variant="neutral"
        >
          {t('toolbar.shortcuts.title')}
        </Button>
      </span>

      <div className={styles.row2}>
        <div className={styles.tabs}>
          <LayoutSwitch
            layout={layout}
            layouts={onLayoutChange ? TASKS_LAYOUTS : BASE_LAYOUTS}
            onLayoutChange={changeLayout}
          />
          {views}
          {showLenses ? (
            <div aria-label={t('toolbar.lensGroup')} className={styles.lenses} role="group">
              {TASKS_LENS_KEYS.map((key) => {
                const lens = lensByKey.get(key)
                const supported = lens ? lens.supported : true
                const reasonId = `${reasonPrefix}-${key}`
                return (
                  <Fragment key={key}>
                    <button
                      aria-describedby={supported ? undefined : reasonId}
                      aria-disabled={supported ? undefined : true}
                      aria-pressed={activeLens === key}
                      className={styles.segment}
                      data-active={activeLens === key || undefined}
                      data-supported={supported}
                      onClick={() => {
                        if (supported) onLensChange(key)
                      }}
                      type="button"
                    >
                      <span className={styles.segmentLabel}>{t(`lenses.${key}`)}</span>
                      {lens && lens.count !== null ? (
                        <span className={styles.segmentCount}>{formatNumber(locale, lens.count)}</span>
                      ) : null}
                    </button>
                    {supported ? null : (
                      <span className={styles.segmentReason} id={reasonId}>
                        {t(LENS_UNAVAILABLE_KEY[key])}
                      </span>
                    )}
                  </Fragment>
                )
              })}
            </div>
          ) : null}
        </div>

        <div className={styles.tools}>
          {chips && chips.length > 0 ? (
            <ul aria-label={t('toolbar.chips.group')} className={styles.chips}>
              {chips.map((chip) => (
                <li className={styles.chip} key={chip.id}>
                  <span className={styles.chipLabel}>{chip.label}</span>
                  <Button
                    aria-label={t('toolbar.chips.remove', { label: chip.label })}
                    icon="action.close"
                    iconOnly
                    onClick={chip.onRemove}
                    shape="pill"
                    size="3xs"
                    title={t('toolbar.chips.remove', { label: chip.label })}
                    variant="ghost"
                  />
                </li>
              ))}
            </ul>
          ) : null}

          <ViewDirtyActions dirty={dirty} model={savedViews} onReset={onResetFilters} />

          <span className={styles.queryControls}>
            <TasksFilterMenu {...filterMenuProps} />

            <TasksSortMenu
              content={recordControls?.sortContent}
              direction={direction}
              disabled={recordControls?.sortDisabled}
              onDirectionChange={onDirectionChange}
              onSortChange={onSortChange}
              sort={sort}
            />

            {groupControls ? (
              <TasksGroupMenu {...groupControls} disabled={groupControls.disabled ?? manageColumnsBusy} />
            ) : onManageColumns ? (
              <span className={styles.statusControl}>
                <ToolbarControl
                  disabled={manageColumnsBusy}
                  icon="action.columns"
                  label={t('toolbar.group.columns', { name: groupText })}
                  onClick={onManageColumns}
                />
              </span>
            ) : null}

            {displayControls ? (
              <TasksDisplayMenu {...displayControls} extra={testModeRow} />
            ) : (
              <Popover onOpenChange={recordControls?.onDisplayOpenChange} open={recordControls?.displayOpen}>
                <PopoverTrigger asChild>
                  <ToolbarControl icon="action.display" label={t('toolbar.display')} />
                </PopoverTrigger>
                <PopoverContent align="end" aria-label={t('toolbar.display')} collisionPadding={16} sideOffset={6}>
                  {recordControls?.displayContent}
                  {testModeRow}
                </PopoverContent>
              </Popover>
            )}

            <TasksSearchField
              expanded={searchExpanded}
              label={recordControls?.searchLabel}
              onExpandedChange={onSearchExpandedChange}
              onSearchChange={onSearchChange}
              placeholder={recordControls?.searchLabel}
              search={search}
            />
          </span>
        </div>
      </div>

      {/* Phone (round 3, item 11): the footer's "Ansicht" and "Filter" open these bottom sheets; the
          layout switch and Views row itself is not drawn on a phone. */}
      <Sheet onOpenChange={(next) => (next ? undefined : setTasksPhoneSheet(null))} open={phoneSheet === 'view'}>
        <SheetContent closeLabel={t('header.closeSheet')} side="bottom" size="sm" mobileFit="content" title={t('header.viewSheetTitle')}>
          <div className={styles.phoneViewSheet}>
            <LayoutSwitch
              layout={layout}
              layouts={onLayoutChange ? TASKS_LAYOUTS : BASE_LAYOUTS}
              onLayoutChange={(next) => {
                changeLayout(next)
                setTasksPhoneSheet(null)
              }}
            />
            {views}
          </div>
        </SheetContent>
      </Sheet>
      <TasksFilterMenu
        {...filterMenuProps}
        onSheetOpenChange={(next) => setTasksPhoneSheet(next ? 'filter' : null)}
        presentation="sheet"
        sheetOpen={phoneSheet === 'filter'}
      />

      <Dialog onOpenChange={setShortcutsOpen} open={shortcutsOpen}>
        <DialogContent
          closeLabel={t('toolbar.shortcuts.closeDialog')}
          description={t('board.keyboardHint')}
          title={t('toolbar.shortcuts.title')}
        >
          <dl className={styles.shortcuts}>
            {SHORTCUT_ROWS.map((row) => (
              <div className={styles.shortcutRow} key={row.keys}>
                <dt>
                  <kbd className={styles.key}>{row.keys}</kbd>
                </dt>
                <dd>{t(row.label)}</dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </div>
  )
}
