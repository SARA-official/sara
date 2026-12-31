'use client'

/**
 * The filter menu.
 *
 * A popover of real form controls rather than a list of menu items, for one reason: a filter is a
 * selection with a current value, and `menuitem` has no current value. A radio group announces
 * "Status, In progress, 4 of 7" the moment it is entered; a menu of buttons announces seven labels
 * and leaves the reader to remember which one is on.
 *
 * Two rules the menu carries rather than the screen:
 *
 * - **`cancelled` is a filter, not a lane** (OD-4). The board draws five columns and cancelled work
 *   is reachable from exactly here. Dropping it from this list would make cancelled tasks
 *   unreachable in the product while remaining present in the data.
 * - **A board with no name is not rendered as its id** (UI-004). `boardOptions` carries labels the
 *   backend resolved; an entry without one is dropped rather than printed as a UUID.
 *
 * The four relation filters — project, initiative, assignee, agent — are counted and cleared by
 * `filter-state.ts` even when nothing here sets them, so an arriving narrowing is always visible in
 * the badge and always removable.
 *
 * Boards v7 (spec 6, prototype lines 434-505): condition rows (field, condition, value), quick
 * filters, facets, and a sticky footer with the result count and "Reset filters". Everything Core's
 * list query can express works: status is / is not (`status_not`), priority is, assignee is, and
 * the single-value facets for status, assignee and priority. Everything the design draws beyond that
 * (more fields and operators, quick filters other than "Assigned to me", status groups, area,
 * milestone, category, multi-value facets and facet counts) is drawn in place and marked as pending
 * data with `PendingSlot`. A condition without a value is ignored because it has not written
 * anything. The board is chosen in the header, never here.
 */

import { useId, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import {
  STATUS_TRANSLATION_KEY,
  type TaskPriorityKey,
  type TaskWorkflowStatusKey,
} from '@sara/contracts'

import {
  Button,
  Checkbox,
  PendingSlot,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
} from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatNumber } from '@/i18n/formats'

import type { TasksFilterOption, TasksFilterSelection } from './contract'
import {
  CLEARED_TASK_FILTERS,
  TASK_FILTER_CONDITION_FIELDS,
  activeConditionFields,
  activeTaskFilterCount,
  assigneeValueToChange,
  clearConditionField,
  currentAssigneeValue,
  toAssigneeValue,
  toPriorityFilter,
  toStatusFilter,
  type TaskFilterConditionField,
  type TaskFilterOperator,
  type TasksAssigneeOption,
} from './filter-state'
import { ToolbarControl } from './ToolbarControl'
import styles from './TasksMenuPanel.module.css'

export interface TasksFilterMenuProps {
  /** Reuse the filter trigger for a record query without task-filter semantics. */
  content?: ReactNode
  activeCount?: number
  disabled?: boolean
  filters: TasksFilterSelection
  onFiltersChange: (change: Partial<TasksFilterSelection>) => void
  /** Kept for hosts that still pass it; the board is not a filter here (the header chooses it). */
  boardOptions?: readonly TasksFilterOption[]
  statusOptions: readonly TaskWorkflowStatusKey[]
  priorityOptions: readonly TaskPriorityKey[]
  /** True while a command is in flight. Reported on the trigger, never used to hide it. */
  busy?: boolean

  /* Optional additions (boards v7). Absent: the matching control is not drawn. */
  /** People and AI employees the assignee condition can pick. Absent or empty: no assignee condition. */
  assigneeOptions?: readonly TasksAssigneeOption[]
  /** The excluded status (`status_not`). Offered together with `onStatusNotChange`. */
  statusNot?: TaskWorkflowStatusKey | null
  onStatusNotChange?: (status: TaskWorkflowStatusKey | null) => void
  /** The signed-in profile. Present: the "Assigned to me" quick filter is drawn. */
  viewerUserProfileId?: string | null
  /** Tasks the current query returns (the published total). Null or absent: no count is printed. */
  resultCount?: number | null
  /** Tasks on the board without filters, when known. Printed as "of N" only when a number. */
  resultTotal?: number | null
  /** `sheet`: no trigger; the panel is a phone bottom sheet driven by `sheetOpen`. Default: the toolbar popover. */
  presentation?: 'popover' | 'sheet'
  sheetOpen?: boolean
  onSheetOpenChange?: (open: boolean) => void
}

interface DraftRow {
  field: TaskFilterConditionField
  operator: TaskFilterOperator
}

/** Fields the design offers that Core's task query cannot filter on yet. Drawn, not choosable. */
const PENDING_FIELDS = ['title', 'area', 'milestone', 'category', 'tags', 'dueDate', 'startDate'] as const

/** Operators every field type has in the design that Core's query cannot express yet. */
const PENDING_OPERATORS = ['isEmpty', 'isNotEmpty'] as const

/** Quick filters of the design (spec 6). Only "Assigned to me" has a Core expression. */
const PENDING_QUICK = [
  'withAgent',
  'needsMe',
  'waitsOnMe',
  'acceptanceNoEvidence',
  'notMoving',
  'overdue',
  'dueSoon',
  'notReviewed',
] as const

/** Facets with no data in Core's task read model yet: drawn as pending blocks. */
const PENDING_FACETS = ['area', 'milestone', 'category'] as const

/* The board is where the reader is (chosen in the header), never a filter this menu clears. */
const { boardId: _keepBoard, ...CLEARED_CONDITIONS } = CLEARED_TASK_FILTERS
void _keepBoard

export function TasksFilterMenu({
  content,
  activeCount: activeCountOverride,
  disabled,
  filters,
  onFiltersChange,
  statusOptions,
  priorityOptions,
  busy = false,
  assigneeOptions = [],
  statusNot = null,
  onStatusNotChange,
  viewerUserProfileId = null,
  resultCount = null,
  resultTotal = null,
  presentation = 'popover',
  sheetOpen = false,
  onSheetOpenChange,
}: TasksFilterMenuProps) {
  const t = useTranslations('tasks')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const panelId = useId()
  /* Rows the reader added but has not given a value yet. They write nothing, so they filter nothing. */
  const [drafts, setDrafts] = useState<readonly DraftRow[]>([])

  const statusNotEnabled = onStatusNotChange !== undefined
  /* The board named in the header is where the reader is, not a condition on the list. */
  const activeCount =
    content === undefined
      ? activeTaskFilterCount({ ...filters, boardId: null }) + (statusNot !== null ? 1 : 0)
      : (activeCountOverride ?? 0)
  const filterLabel = t('toolbar.filters.label')

  const offeredFields = TASK_FILTER_CONDITION_FIELDS.filter((field) =>
    field === 'board' ? false : field === 'assignee' ? assigneeOptions.length > 0 : true
  )

  const setFields = activeConditionFields(filters, statusNot).filter((field) =>
    offeredFields.includes(field)
  )
  const rows: { field: TaskFilterConditionField; operator: TaskFilterOperator; draft: boolean }[] = [
    ...setFields.map((field) => ({
      field,
      operator: (field === 'status' && statusNot !== null ? 'isNot' : 'is') as TaskFilterOperator,
      draft: false,
    })),
    ...drafts
      .filter((row) => !setFields.includes(row.field))
      .map((row) => ({ ...row, draft: true })),
  ]
  const usedFields = rows.map((row) => row.field)
  const freeField = offeredFields.find((field) => !usedFields.includes(field))

  const fieldLabel = (field: TaskFilterConditionField) => t(`toolbar.filters.fields.${field}`)

  const removeRow = (field: TaskFilterConditionField) => {
    setDrafts((current) => current.filter((row) => row.field !== field))
    onFiltersChange(clearConditionField(field))
    if (field === 'status') onStatusNotChange?.(null)
  }

  const changeField = (from: TaskFilterConditionField, to: TaskFilterConditionField) => {
    if (from === to) return
    removeRow(from)
    setDrafts((current) => [...current.filter((row) => row.field !== to), { field: to, operator: 'is' }])
  }

  const changeOperator = (row: DraftRow, operator: TaskFilterOperator) => {
    if (row.field !== 'status') return
    /* Switching the operator of a set status moves its value to the other query parameter. */
    if (operator === 'isNot' && filters.status !== null && statusNotEnabled) {
      const moved = filters.status
      onFiltersChange({ status: null })
      onStatusNotChange?.(moved)
    } else if (operator === 'is' && statusNot !== null) {
      onStatusNotChange?.(null)
      onFiltersChange({ status: statusNot })
    } else {
      setDrafts((current) => [
        ...current.filter((entry) => entry.field !== row.field),
        { field: row.field, operator },
      ])
    }
  }

  const setStatus = (status: TaskWorkflowStatusKey | null, operator: TaskFilterOperator = 'is') => {
    if (operator === 'isNot' && statusNotEnabled) {
      onFiltersChange({ status: null })
      onStatusNotChange?.(status)
    } else {
      onStatusNotChange?.(null)
      onFiltersChange({ status })
    }
  }

  const commitValue = (row: DraftRow, value: string) => {
    setDrafts((current) => current.filter((entry) => entry.field !== row.field))
    switch (row.field) {
      case 'status':
        setStatus(toStatusFilter(value, statusOptions), row.operator)
        return
      case 'priority':
        onFiltersChange({ priority: toPriorityFilter(value, priorityOptions) })
        return
      case 'assignee':
        onFiltersChange(assigneeValueToChange(value, assigneeOptions))
        return
      case 'board':
        return
    }
  }

  const statusLabel = (status: TaskWorkflowStatusKey) => root(STATUS_TRANSLATION_KEY[status])
  const namedAssignees = assigneeOptions.filter((option) => option.label.trim().length > 0)

  const valueOptions = (field: TaskFilterConditionField): { label: string; value: string }[] => {
    switch (field) {
      case 'status':
        return statusOptions.map((status) => ({ label: statusLabel(status), value: status }))
      case 'priority':
        return priorityOptions.map((priority) => ({ label: t(`priority.${priority}`), value: priority }))
      case 'assignee':
        return namedAssignees.map((option) => ({ label: option.label, value: toAssigneeValue(option) }))
      case 'board':
        return []
    }
  }

  const currentValue = (field: TaskFilterConditionField): string => {
    switch (field) {
      case 'status':
        return filters.status ?? statusNot ?? ''
      case 'priority':
        return filters.priority ?? ''
      case 'assignee':
        return currentAssigneeValue(filters) ?? ''
      case 'board':
        return ''
    }
  }

  const assignedToMe =
    viewerUserProfileId !== null &&
    filters.assigneeUserProfileId === viewerUserProfileId &&
    filters.assignedAgentId === null
  const currentAssignee = currentAssigneeValue(filters)

  const resultLabel =
    resultCount === null
      ? null
      : resultTotal === null
        ? t('toolbar.filters.resultCount', { count: resultCount })
        : t('toolbar.filters.resultOfCount', { total: resultTotal })

  /* One facet or quick-filter row: checkbox, label, count slot (counts are pending data). */
  const optionRow = (key: string, label: string, checked: boolean, onChange: (checked: boolean) => void) => (
    <label className={styles.optionRow} key={key}>
      <Checkbox checked={checked} flush size="sm" onCheckedChange={(next) => onChange(next === true)} />
      <span className={styles.optionLabel}>{label}</span>
    </label>
  )
  const pendingRow = (key: string, label: string) => (
    <div aria-disabled="true" className={styles.optionRow} key={key}>
      <Checkbox checked={false} disabled flush size="sm" />
      <span className={styles.optionLabel}>
        <PendingSlot variant="quiet" inline label={label} />
      </span>
    </div>
  )
  const sectionTitle = (title: string, pendingNote?: string) => (
    <p aria-hidden="true" className={styles.sectionTitle}>
      <span>{title}</span>
      {pendingNote ? <PendingSlot variant="quiet" inline label={pendingNote} /> : null}
    </p>
  )

  const panel = (
    <>
        {content === undefined ? (
          <div className={styles.filterBody}>
            <div className={styles.section}>
              {sectionTitle(t('toolbar.filters.conditions'))}
              {rows.length === 0 ? (
                <p className={styles.conditionHint}>{t('toolbar.filters.conditionsHint')}</p>
              ) : null}
              {rows.map((row) => {
                const operators: TaskFilterOperator[] =
                  row.field === 'status' && statusNotEnabled ? ['is', 'isNot'] : ['is']
                const options = valueOptions(row.field)
                return (
                  <div className={styles.conditionRow} key={row.field}>
                    <span className={styles.conditionCell}>
                      <Select
                        onValueChange={(value) => changeField(row.field, value as TaskFilterConditionField)}
                        value={row.field}
                      >
                        <SelectTrigger aria-label={t('toolbar.filters.field')} fill size="xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {offeredFields
                            .filter((field) => field === row.field || !usedFields.includes(field))
                            .map((field) => (
                              <SelectItem key={field} value={field}>
                                {fieldLabel(field)}
                              </SelectItem>
                            ))}
                          {PENDING_FIELDS.map((field) => (
                            <SelectItem disabled key={field} value={`pending:${field}`}>
                              <PendingSlot variant="quiet" inline label={t(`toolbar.filters.pendingFields.${field}`)} />
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </span>
                    <span className={styles.conditionCell}>
                      <Select
                        onValueChange={(value) => changeOperator(row, value as TaskFilterOperator)}
                        value={row.operator}
                      >
                        <SelectTrigger aria-label={t('toolbar.filters.operator')} fill size="xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {operators.map((operator) => (
                            <SelectItem key={operator} value={operator}>
                              {t(`toolbar.filters.operators.${operator}`)}
                            </SelectItem>
                          ))}
                          {PENDING_OPERATORS.map((operator) => (
                            <SelectItem disabled key={operator} value={`pending:${operator}`}>
                              <PendingSlot variant="quiet" inline label={t(`toolbar.filters.operators.${operator}`)} />
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </span>
                    <span className={styles.conditionCell}>
                      <Select onValueChange={(value) => commitValue(row, value)} value={currentValue(row.field)}>
                        <SelectTrigger aria-label={t('toolbar.filters.value')} fill size="xs">
                          <SelectValue placeholder={t('toolbar.filters.valuePlaceholder')} />
                        </SelectTrigger>
                        <SelectContent>
                          {options.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </span>
                    <Button
                      aria-label={t('toolbar.filters.removeCondition')}
                      icon="action.close"
                      iconOnly
                      onClick={() => removeRow(row.field)}
                      size="2xs"
                      title={t('toolbar.filters.removeCondition')}
                      variant="ghost"
                    />
                  </div>
                )
              })}
              {freeField !== undefined ? (
                <div className={styles.addRow}>
                  <Button
                    appearance="toolbar"
                    leadingIcon="action.create"
                    onClick={() => setDrafts((current) => [...current, { field: freeField, operator: 'is' }])}
                    variant="ghost"
                  >
                    {t('toolbar.filters.addCondition')}
                  </Button>
                </div>
              ) : null}
            </div>

            <div className={styles.dividedSection}>
              {sectionTitle(t('toolbar.filters.quick'), t('toolbar.filters.pendingCounts'))}
              {viewerUserProfileId !== null
                ? optionRow('me', t('toolbar.filters.assignedToMe'), assignedToMe, (checked) =>
                    onFiltersChange(
                      checked
                        ? { assigneeUserProfileId: viewerUserProfileId, assignedAgentId: null }
                        : clearConditionField('assignee')
                    )
                  )
                : pendingRow('me', t('toolbar.filters.assignedToMe'))}
              {PENDING_QUICK.map((key) => pendingRow(key, t(`toolbar.filters.quickFilters.${key}`)))}
            </div>

            <div className={styles.dividedSection}>
              {sectionTitle(t('toolbar.filters.facets.statusGroup'))}
              <div className={styles.pendingBlock}>
                <PendingSlot variant="quiet" label={t('toolbar.filters.pendingStatusGroups')} />
              </div>
            </div>

            <div className={styles.dividedSection}>
              {sectionTitle(t('toolbar.filters.facets.status'), t('toolbar.filters.pendingMulti'))}
              {statusOptions.map((status) =>
                optionRow(`status-${status}`, statusLabel(status), filters.status === status, (checked) =>
                  setStatus(checked ? status : null)
                )
              )}
            </div>

            <div className={styles.dividedSection}>
              {sectionTitle(t('toolbar.filters.facets.priority'), t('toolbar.filters.pendingMulti'))}
              {priorityOptions.map((priority) =>
                optionRow(`priority-${priority}`, t(`priority.${priority}`), filters.priority === priority, (checked) =>
                  onFiltersChange({ priority: checked ? priority : null })
                )
              )}
            </div>

            {PENDING_FACETS.map((facet) => (
              <div className={styles.dividedSection} key={facet}>
                {sectionTitle(t(`toolbar.filters.facets.${facet}`))}
                <div className={styles.pendingBlock}>
                  <PendingSlot variant="quiet" label={t(`toolbar.filters.pendingFacets.${facet}`)} />
                </div>
              </div>
            ))}

            {/* The assignee list is long (every person and AI employee), so it comes last (decided 04.12.2026). */}
            {namedAssignees.length > 0 ? (
              <div className={styles.dividedSection}>
                {sectionTitle(t('toolbar.filters.facets.assignee'), t('toolbar.filters.pendingMulti'))}
                {pendingRow('unassigned', t('toolbar.filters.unassigned'))}
                {namedAssignees.map((option) => {
                  const value = toAssigneeValue(option)
                  return optionRow(`assignee-${value}`, option.label, currentAssignee === value, (checked) =>
                    onFiltersChange(checked ? assigneeValueToChange(value, assigneeOptions) : clearConditionField('assignee'))
                  )
                })}
              </div>
            ) : null}

            <div className={styles.stickyFooter}>
              {resultLabel !== null ? (
                <span className={styles.resultCount}>
                  {t('toolbar.filters.resultPrefix')}{' '}
                  <strong className={styles.resultNumber}>{formatNumber(locale, resultCount ?? 0)}</strong>{' '}
                  {resultLabel}
                </span>
              ) : (
                <span className={styles.resultCount} />
              )}
              {activeCount > 0 ? (
                <Button
                  onClick={() => {
                    setDrafts([])
                    onFiltersChange(CLEARED_CONDITIONS)
                    onStatusNotChange?.(null)
                  }}
                  appearance="toolbar"
                  variant="ghost"
                >
                  {t('toolbar.filters.reset')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className={styles.recordBody}>{content}</div>
        )}
    </>
  )

  /* Phone (round 3, item 11): the footer's "Filter" opens the same panel as a bottom sheet. */
  if (presentation === 'sheet') {
    return (
      <Sheet onOpenChange={(next) => onSheetOpenChange?.(next)} open={sheetOpen}>
        <SheetContent closeLabel={t('header.closeSheet')} flush side="bottom" size="lg" title={t('header.filterSheetTitle')}>
          <div className={styles.sheetPanel}>{panel}</div>
        </SheetContent>
      </Sheet>
    )
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <ToolbarControl
          aria-busy={busy || undefined}
          aria-pressed={activeCount > 0}
          count={activeCount}
          disabled={disabled}
          icon="action.filterList"
          label={filterLabel}
        />
      </PopoverTrigger>

      <PopoverContent align="end" aria-label={t('toolbar.filters.title')} collisionPadding={16} id={panelId} inset="compact" sideOffset={6} width="2xl">
{panel}
      </PopoverContent>
    </Popover>
  )
}
