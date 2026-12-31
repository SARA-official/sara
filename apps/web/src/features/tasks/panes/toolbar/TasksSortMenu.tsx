'use client'

/**
 * The sort menu.
 *
 * The key list is `TASK_TABLE_SORTABLE_KEYS` — the same closed array the table's headers iterate,
 * imported rather than restated. Two lists would be two things to keep in step, and the failure
 * mode is quiet: a menu offering a sort the headers cannot show, or a header sorting by a key the
 * menu never mentions.
 *
 * The values are machine keys throughout. `due_date` is the same link in both locales, and a
 * display label is never a sort key (6B.2).
 *
 * The direction group appears only when the surface can change the direction. A control that
 * showed "Descending" and could not make it ascending would be describing state as if it were a
 * choice.
 */

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import type { TaskSortDirection, TaskSortKey } from '@sara/contracts'

import { ChoiceList, type ChoiceListOption, PendingSlot, Popover, PopoverContent, PopoverTrigger, SegmentedControl } from '@/design-system'

import { ToolbarControl } from './ToolbarControl'
import popoverStyles from './popovers/popovers.module.css'

/** Both directions, in the order the menu shows them. Machine keys. */
export const TASK_SORT_DIRECTION_KEYS: readonly TaskSortDirection[] = ['asc', 'desc']

/**
 * The sort fields the menu offers, in the order the spec lists them (boards v7, spec 6).
 *
 * Exactly the keys Core's list query sorts by AND the URL state accepts. Manual order, Effort and
 * the "Then by" levels are drawn as pending rows: Core has no parameter for them (the query takes
 * one sort key and one direction).
 */
export const TASK_SORT_MENU_KEYS: readonly TaskSortKey[] = [
  'due_date',
  'priority',
  'updated_at',
  'created_at',
  'title',
  'status',
  'assignee',
]

/** The arrow printed after a sort field in the trigger label. */
export function taskSortArrow(direction: TaskSortDirection): string {
  return direction === 'asc' ? '\u2191' : '\u2193'
}

/** The sort chain as the trigger label, e.g. "Sort: Due date \u2191". `t` is the `tasks` translator. */
export function taskSortLabel(
  t: (key: string, values?: Record<string, string>) => string,
  sort: TaskSortKey,
  direction: TaskSortDirection
): string {
  return t('toolbar.sort.chain', {
    fields: `${t(`toolbar.sort.keys.${sort}`)} ${taskSortArrow(direction)}`,
  })
}

export interface TasksSortMenuProps {
  /** Record queries supply their own sort fields inside the same popover and trigger. */
  content?: ReactNode
  disabled?: boolean
  sort: TaskSortKey
  onSortChange: (sort: TaskSortKey) => void
  direction?: TaskSortDirection
  onDirectionChange?: (direction: TaskSortDirection) => void
}

function toSortKey(value: string): TaskSortKey | null {
  return TASK_SORT_MENU_KEYS.indexOf(value as TaskSortKey) >= 0 ? (value as TaskSortKey) : null
}

function toDirection(value: string): TaskSortDirection | null {
  return TASK_SORT_DIRECTION_KEYS.indexOf(value as TaskSortDirection) >= 0
    ? (value as TaskSortDirection)
    : null
}

export function TasksSortMenu({
  content,
  disabled,
  sort,
  onSortChange,
  direction,
  onDirectionChange,
}: TasksSortMenuProps) {
  const t = useTranslations('tasks')

  return (
    <Popover>
      <PopoverTrigger asChild>
        <ToolbarControl
          disabled={disabled}
          icon="action.sortOrder"
          /* Short like the prototype ("Sort"): the visible label names the field, the full chain
             is the accessible name and the tooltip. */
          accessibleLabel={content === undefined && direction ? taskSortLabel(t, sort, direction) : undefined}
          label={content === undefined && direction ? `${t(`toolbar.sort.keys.${sort}`)} ${taskSortArrow(direction)}` : t('toolbar.sort.label')}
        />
      </PopoverTrigger>

      <PopoverContent align="end" aria-label={t('toolbar.sort.title')} collisionPadding={16} inset="compact" sideOffset={6} width="lg">
        {content === undefined ? (
          <SortMenuBody
            direction={direction ?? null}
            onDirectionChange={onDirectionChange}
            onValueChange={(value) => {
              const next = toSortKey(value)
              if (next) onSortChange(next)
            }}
            options={[
              /* Drawn as designed; Core has no manual order and no effort field to sort by. */
              { key: 'manual', label: t('toolbar.sort.manual'), pending: true },
              ...TASK_SORT_MENU_KEYS.map((key) => ({ key, label: t(`toolbar.sort.keys.${key}`) })),
              { key: 'effort', label: t('toolbar.sort.effort'), pending: true },
            ]}
            thenBy
            value={sort}
          />
        ) : (
          content
        )}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The Sort popover body (prototype v7 lines 516-531): "Sort by" rows with the check on the right,
 * then a divider and the Direction row with an ascending / descending toggle. One layer, no select
 * inside the popover. Record boards pass their own sortable fields.
 */
export function SortMenuBody({
  options,
  value,
  onValueChange,
  direction,
  onDirectionChange,
  thenBy = false,
}: {
  options: readonly ChoiceListOption[]
  value: string | null
  onValueChange: (key: string) => void
  direction: TaskSortDirection | null
  onDirectionChange?: (direction: TaskSortDirection) => void
  /** Draw the "Then by" section (task boards). Core takes one sort key, so its rows are pending. */
  thenBy?: boolean
}) {
  const t = useTranslations('tasks')
  return (
    <div className={popoverStyles.menuBody}>
      <ChoiceList label={t('toolbar.sort.by')} onValueChange={onValueChange} options={options} value={value} />
      {direction && onDirectionChange ? (
        <div className={`${popoverStyles.row} ${popoverStyles.switchRow}`}>
          <span className={popoverStyles.rowLabel}>{t('toolbar.sort.direction')}</span>
          <SegmentedControl
            label={t('toolbar.sort.direction')}
            onValueChange={(next) => {
              const key = toDirection(next)
              if (key) onDirectionChange(key)
            }}
            options={TASK_SORT_DIRECTION_KEYS.map((key) => ({
              label: t(`toolbar.sort.${key}`),
              value: key,
            }))}
            size="compact"
            value={direction}
          />
        </div>
      ) : null}
      {thenBy ? (
        <>
          <p aria-hidden="true" className={`${popoverStyles.sectionTitle} ${popoverStyles.dividedTitle}`}>
            {t('toolbar.sort.thenBy')}
          </p>
          <div className={popoverStyles.pendingAction}>
            <PendingSlot variant="quiet" inline label={t('toolbar.sort.addLevel')} />
          </div>
        </>
      ) : null}
    </div>
  )
}
