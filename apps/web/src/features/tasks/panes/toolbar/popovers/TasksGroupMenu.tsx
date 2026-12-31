'use client'

/**
 * The Columns / Group popover (boards v7, spec 6).
 *
 * Props (all callbacks are controlled; this component keeps no state of its own):
 * - `groupBy` / `onGroupByChange`: how the board columns are formed. `groupOptions` is the list of
 *   keys to offer; it defaults to every key whose field the task list already delivers (status,
 *   assignee, priority, milestone). `area` is not a key: Core delivers no area on a task.
 * - `showEmptyGroups` / `onShowEmptyGroupsChange`: the "Show empty groups" switch.
 * - `hiddenColumns` / `onShowColumn`: hidden columns with a Show action each; the section is not
 *   drawn when the list is empty.
 * - `disabled`: disables the trigger.
 *
 * - `fieldOptions`: a record board's own grouping fields (names from its schema) instead of keys.
 *
 * Every choice the design draws is drawn. A grouping key the host does not offer (`groupOptions`)
 * and every swimlane except "None" need Core data and are marked as pending rows.
 */

import { useId } from 'react'
import { useTranslations } from 'next-intl'

import {
  Button,
  ChoiceList,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
} from '@/design-system'

import { ToolbarControl } from '../ToolbarControl'
import styles from './popovers.module.css'

export type TasksGroupKey = 'none' | 'status' | 'assignee' | 'priority' | 'area' | 'milestone'

/** Every "Columns by" choice the design draws, in its order (spec 6). */
export const TASKS_GROUP_KEYS: readonly TasksGroupKey[] = [
  'none',
  'status',
  'assignee',
  'priority',
  'area',
  'milestone',
]

/** The swimlane choices the design draws. Core has no swimlanes yet: only "None" is real. */
const SWIMLANE_KEYS = ['none', 'milestone', 'area', 'assignee'] as const

export interface TasksHiddenColumn {
  key: string
  /** Already translated or user content. */
  label: string
}

/** One "Columns by" choice of a host that groups by its own fields (a record board). */
export interface TasksGroupOption {
  key: string
  /** Already translated or user content (a field name). */
  label: string
}

export interface TasksGroupMenuProps {
  groupBy: TasksGroupKey
  onGroupByChange: (groupBy: TasksGroupKey) => void
  groupOptions?: readonly TasksGroupKey[]
  /** A host with its own grouping fields passes them here instead of `groupBy` keys. */
  fieldOptions?: {
    options: readonly TasksGroupOption[]
    value: string | null
    onValueChange: (key: string) => void
  }
  /** Absent: the host has no such setting and the row is not drawn. */
  showEmptyGroups?: boolean
  onShowEmptyGroupsChange?: (show: boolean) => void
  hiddenColumns?: readonly TasksHiddenColumn[]
  onShowColumn?: (key: string) => void
  disabled?: boolean
}

function isGroupKey(value: string): value is TasksGroupKey {
  return TASKS_GROUP_KEYS.indexOf(value as TasksGroupKey) >= 0
}

/** The trigger label helper: "Group: Status". `t` is the `tasks` translator. */
export function taskGroupLabel(
  t: (key: string, values?: Record<string, string>) => string,
  groupBy: TasksGroupKey
): string {
  return t('toolbar.group.chain', { name: t(`toolbar.group.keys.${groupBy}`) })
}

/**
 * Prototype v7 "Columns by" (owner reference 219): a small-caps section label, one plain row per
 * choice with the check on the right, a divider, then the "Show empty groups" switch row.
 */
export function TasksGroupMenu({
  groupBy,
  onGroupByChange,
  groupOptions = TASKS_GROUP_KEYS,
  fieldOptions,
  showEmptyGroups,
  onShowEmptyGroupsChange,
  hiddenColumns = [],
  onShowColumn,
  disabled,
}: TasksGroupMenuProps) {
  const t = useTranslations('tasks')
  const id = useId()
  const emptyId = `${id}-empty`
  const label = t('toolbar.columnsBy')
  const options: readonly (TasksGroupOption & { pending?: boolean })[] = fieldOptions
    ? fieldOptions.options
    : TASKS_GROUP_KEYS.map((key) => ({
        key,
        label: t(`toolbar.group.keys.${key}`),
        pending: groupOptions.indexOf(key) < 0,
      }))
  const value = fieldOptions ? fieldOptions.value : groupBy
  const selected = options.find((option) => option.key === value) ?? null
  const choose = (key: string) => {
    if (fieldOptions) fieldOptions.onValueChange(key)
    else if (isGroupKey(key)) onGroupByChange(key)
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <ToolbarControl
          disabled={disabled}
          icon="action.columns"
          label={selected ? t('toolbar.group.columns', { name: selected.label }) : label}
        />
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={label} collisionPadding={16} inset="compact" sideOffset={6} width="sm">
        <div className={styles.groupBody}>
          <ChoiceList label={label} onValueChange={choose} options={options} value={value} />

          {fieldOptions ? null : (
            <div className={styles.dividedSection}>
              <ChoiceList
                label={t('toolbar.group.swimlanes')}
                onValueChange={() => undefined}
                options={SWIMLANE_KEYS.map((key) => ({
                  key,
                  label: t(`toolbar.group.lanes.${key}`),
                  pending: key !== 'none',
                }))}
                value="none"
              />
            </div>
          )}

          {showEmptyGroups !== undefined && onShowEmptyGroupsChange ? (
            <label className={`${styles.row} ${styles.switchRow}`} htmlFor={emptyId}>
              <span className={styles.rowLabel}>{t('toolbar.group.showEmpty')}</span>
              <Switch flush checked={showEmptyGroups} id={emptyId} onCheckedChange={onShowEmptyGroupsChange} />
            </label>
          ) : null}

          {hiddenColumns.length > 0 && onShowColumn ? (
            <div className={styles.section}>
              <p className={styles.sectionTitle}>{t('toolbar.group.hiddenColumns')}</p>
              {hiddenColumns.map((column) => (
                <div className={styles.row} key={column.key}>
                  <span className={styles.rowLabel}>{column.label}</span>
                  <Button onClick={() => onShowColumn(column.key)} size="xs" variant="ghost">
                    {t('toolbar.group.show')}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
