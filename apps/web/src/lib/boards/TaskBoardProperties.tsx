'use client'

import {
  Children,
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type ReactNode,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  boardRelationCardinalityFromConfig,
  type BoardEntityField,
  type BoardFieldValueInput,
} from '@sara/contracts'

import {
  BoardFieldAuthoringDialog,
  canArchiveField,
  canDuplicateField,
} from '@/features/boards/BoardFieldAuthoringDialog'
import { BoardFieldValueDisplay } from './BoardFieldValueDisplay'
import { BoardEditableCell } from '@/features/boards/BoardEditableCell'
import { boardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import { isBoardCellEditable } from '@/features/boards/boardCellEditing'
import type {
  BoardPresentationColumn,
  BoardPresentationOption,
  BoardPresentationRow,
} from '@/features/boards/boardPresentation'
import {
  formatBoardComputedCell,
  projectedResultToPresentation,
  isProjectedBoardQueryResult,
  type BoardProjectedFieldType,
} from '@/features/boards/boardQueryProjectionAdapter'
import { recordDetailFields, recordDetailGroup } from '@/features/boards/recordDetailModel'
import {
  useBoardCellEdits,
  type BoardCellFailureAnnouncementKind,
} from '@/features/boards/useBoardCellEdits'
import { useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'
import { useTaskAssigneeOptions } from '@/features/tasks/data/use-task-assignee-options'
import { BoardUserFieldEditor } from '@/features/boards/BoardUserFieldEditor'
import {
  PropertyRow,
  type PropertyActionLabels,
  type PropertyRowLabelAction,
  type PropertyRowProps,
} from '@/features/tasks/panes/detail/PropertyRow'
import {
  BoardFieldPropertyIcon,
  BoardFieldPropertyValue,
} from '@/features/tasks/panes/detail/BoardFieldPropertyValue'
import { TaskMobileProperty } from '@/features/tasks/panes/detail/TaskMobileProperty'
import { useBoardPropertyVisibility } from '@/features/boards/useBoardPropertyVisibility'
import { orderedBoardPropertyIds } from '@/features/boards/boardPropertyVisibility'
import styles from '@/features/tasks/panes/detail/PropertyRow.module.css'
import valueStyles from '@/features/boards/BoardValue.module.css'
import panel from '@/features/boards/RecordDetailPanel.module.css'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import { runBoardQuery } from '@/lib/api/board-query'
import { getTaskBoardMemberships } from '@/lib/api/task-board-memberships'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Input,
} from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import {
  BoardRecordApiRequestError,
  searchBoardRelationTargets,
  setBoardRelationTargets,
  type BoardRelationTargetChoice,
} from '@/lib/api/board-records'

type ValuesState =
  | { readonly status: 'loading' }
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'read'
      readonly object: Awaited<ReturnType<typeof readBoardObjectValues>>
      readonly membership: Awaited<ReturnType<typeof readBoardMembershipValues>>
      readonly projection: {
        readonly row: BoardPresentationRow
        readonly columns: readonly BoardPresentationColumn[]
      } | null
    }

const EDITABLE_TYPES = new Set<string>([
  'text',
  'url',
  'email',
  'number',
  'checkbox',
  'date',
  'datetime',
  'select',
  'status',
  'multi_select',
  'user',
])

const RELATION_TARGET_ICONS = {
  task: 'entity.task',
  contact: 'entity.contact',
  company: 'entity.company',
} as const

type TaskRelationTarget = {
  readonly object_ref_id: string
  readonly object_type: keyof typeof RELATION_TARGET_ICONS
  readonly object_id: string
  readonly label: string | null
}

function TaskRelationFieldEditor({
  field,
  taskId,
  boardId,
  targets,
  onRefresh,
  onFailure,
}: {
  readonly field: BoardEntityField
  readonly taskId: string
  readonly boardId: string
  readonly targets: readonly TaskRelationTarget[] | undefined
  readonly onRefresh: () => void
  readonly onFailure: (
    key: 'searchError' | 'writeError' | 'targetRefused' | 'conflict' | null
  ) => void
}) {
  const t = useTranslations('boardRelations')
  const typeLabel = useTranslations('tasks.detail.boardProperties.relationTarget')
  const [query, setQuery] = useState('')
  const [choices, setChoices] = useState<readonly BoardRelationTargetChoice[]>([])
  const [status, setStatus] = useState<'idle' | 'searching' | 'saving'>('idle')
  const [error, setError] = useState<
    'searchError' | 'writeError' | 'targetRefused' | 'conflict' | null
  >(null)
  const currentIds = (targets ?? []).map((target) => target.object_ref_id)
  const cardinality = boardRelationCardinalityFromConfig(field.config_json)
  const fail = (key: 'searchError' | 'writeError' | 'targetRefused' | 'conflict' | null) => {
    setError(key)
    onFailure(key)
  }

  const write = async (next: readonly string[]) => {
    setStatus('saving')
    fail(null)
    try {
      await setBoardRelationTargets(
        boardId,
        taskId,
        field.id,
        {
          target_object_ref_ids: next,
          expected_target_object_ref_ids: currentIds,
        },
        { idempotencyKey: crypto.randomUUID(), sourceKind: 'task' }
      )
      setChoices([])
      setQuery('')
      onRefresh()
    } catch (failure) {
      if (
        failure instanceof BoardRecordApiRequestError &&
        failure.code === 'BOARD_RELATION_CONFLICT'
      ) {
        fail('conflict')
        onRefresh()
      } else if (
        failure instanceof BoardRecordApiRequestError &&
        (failure.kind === 'not_found' ||
          failure.kind === 'forbidden' ||
          failure.code === 'BOARD_VALUE_RULE_VIOLATION')
      ) {
        fail('targetRefused')
      } else {
        fail('writeError')
      }
    } finally {
      setStatus('idle')
    }
  }
  const search = async () => {
    if (!query.trim() || targets === undefined) return
    setStatus('searching')
    fail(null)
    try {
      const found = await searchBoardRelationTargets(boardId, taskId, field.id, query, {
        sourceKind: 'task',
      })
      setChoices(found.filter((choice) => !currentIds.includes(choice.object_ref_id)))
    } catch {
      setChoices([])
      fail('searchError')
    } finally {
      setStatus('idle')
    }
  }

  return (
    <div className={panel.stack} data-task-relation-editor={field.id}>
      {targets === undefined ? (
        <p className={panel.empty} role="status">
          {t('loading')}
        </p>
      ) : targets.length > 0 ? (
        <ul className={panel.targets}>
          {targets.map((target) => (
            <li key={target.object_ref_id} className={panel.entryRow}>
              <span>
                {target.label ?? t('linkedTarget', { type: typeLabel(target.object_type) })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={status !== 'idle' || (field.is_required && targets.length === 1)}
                onClick={() => void write(currentIds.filter((id) => id !== target.object_ref_id))}
              >
                {t('unlink')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={panel.empty}>{t('none')}</p>
      )}
      <div className={panel.searchRow}>
        <Input
          size="sm"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('searchPlaceholder')}
          aria-label={t('searchLabel', { field: field.name })}
          disabled={status !== 'idle' || targets === undefined}
        />
        <Button
          type="button"
          size="sm"
          variant="neutral"
          loading={status === 'searching'}
          onClick={() => void search()}
          disabled={status !== 'idle' || targets === undefined || !query.trim()}
        >
          {t('search')}
        </Button>
      </div>
      {choices.length > 0 ? (
        <ul className={panel.choices} aria-label={t('results')}>
          {choices.map((choice) => (
            <li key={choice.object_ref_id}>
              <Button
                type="button"
                variant="ghost"
                align="start"
                size="sm"
                disabled={status !== 'idle'}
                onClick={() =>
                  void write(
                    cardinality === 'single'
                      ? [choice.object_ref_id]
                      : [...currentIds, choice.object_ref_id]
                  )
                }
              >
                {choice.label}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <Alert tone="danger" density="compact" icon="status.danger" description={t(error)} />
      ) : null}
    </div>
  )
}

function projectedDisplay(
  fieldType: BoardProjectedFieldType,
  value: unknown,
  options: readonly BoardPresentationOption[] | undefined
) {
  let input: BoardFieldValueInput | null = null
  if (typeof value === 'string') {
    if (fieldType === 'select' || fieldType === 'status') input = { option_key: value }
    else if (fieldType === 'date') input = { date: value }
    else if (fieldType === 'datetime') input = { datetime: value }
    else input = { text: value }
  } else if (typeof value === 'number') input = { number: value }
  else if (typeof value === 'boolean') input = { boolean: value }
  else if (Array.isArray(value)) input = { option_keys: value as string[] }
  return <BoardFieldValueDisplay fieldType={fieldType} value={input} options={options} />
}

/**
 * Schema-driven Task properties use the Board membership and BRD3 value reads. Editable rows use
 * the canonical exact-object Board query's value and CAS token from one snapshot.
 */
export function TaskBoardProperties({
  taskId,
  boardId,
  children,
  mobile,
  labelActionLabels,
  onEditorOpen,
  afterFields,
}: {
  taskId: string
  boardId: string | null
  children?: ReactNode
  mobile?: boolean
  labelActionLabels?: PropertyActionLabels
  onEditorOpen?: (open: boolean) => void
  /** Rendered under the board-field section (the drawer's folded "More details"). */
  afterFields?: ReactNode
}) {
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const t = useTranslations('tasks.detail.boardProperties')
  const boardDetail = useTranslations('boards.detail')
  const boardQuery = useTranslations('boards.query')
  const cellEdit = useTranslations('boards.cellEdit')
  const relationT = useTranslations('boardRelations')
  const fieldAuthoring = useTranslations('boards.query.fieldAuthoring')
  const schema = useBoardEntitySchema(boardId)
  const [fieldAuthoringOpen, setFieldAuthoringOpen] = useState(false)
  const [editingField, setEditingField] = useState<BoardEntityField | null>(null)
  const [duplicateField, setDuplicateField] = useState<BoardEntityField | null>(null)
  const [confirmArchiveOnOpen, setConfirmArchiveOnOpen] = useState(false)
  const [fieldToFocus, setFieldToFocus] = useState<string | null>(null)
  const [valueReload, setValueReload] = useState(0)
  const [relationFailure, setRelationFailure] = useState<string | null>(null)
  const propertyListRef = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState<{
    readonly taskId: string
    readonly boardId: string
    readonly fieldsKey: string
    readonly state: ValuesState
  } | null>(null)

  const schemaData =
    schema.state.status === 'read' && schema.state.read.read_state === 'loaded'
      ? schema.state.read.data
      : null
  const taskType = schemaData?.entity_types.find((entry) => entry.entity_type.key === 'task')
  const authoringType =
    boardId &&
    schemaData?.storage_present &&
    taskType?.entity_type.status === 'active' &&
    taskType.entity_type.archived_at === null &&
    taskType.disclosure.resolved &&
    taskType.disclosure.adapter_table_present !== false
      ? taskType
      : undefined
  const openFieldAuthoring = (
    field: BoardEntityField | null,
    mode: 'edit' | 'duplicate' | 'archive' = 'edit'
  ) => {
    setEditingField(mode === 'duplicate' ? null : field)
    setDuplicateField(mode === 'duplicate' ? field : null)
    setConfirmArchiveOnOpen(mode === 'archive')
    setFieldAuthoringOpen(true)
    onEditorOpen?.(true)
  }
  const changeFieldAuthoringOpen = (open: boolean) => {
    setFieldAuthoringOpen(open)
    onEditorOpen?.(open)
    if (!open) {
      setEditingField(null)
      setDuplicateField(null)
      setConfirmArchiveOnOpen(false)
    }
  }
  const schemaFields = useMemo(() => {
    if (!schemaData || !boardId) return []
    return [
      ...recordDetailFields(schemaData, 'task', 'object', boardId),
      ...recordDetailFields(schemaData, 'task', 'board_membership', boardId),
    ]
  }, [boardId, schemaData])
  const displayFields = useMemo(
    () => schemaFields.filter((field) => !field.is_system && field.readable),
    [schemaFields]
  )
  const projectedFields = useMemo(
    () =>
      displayFields.filter(
        (field) =>
          (field.writable && EDITABLE_TYPES.has(field.field_type)) ||
          field.field_type === 'formula' ||
          field.field_type === 'rollup'
      ),
    [displayFields]
  )
  const fieldsKey = projectedFields.map((field) => field.id).join('|')
  const options = useMemo(
    () => (schemaData ? boardFieldOptionCatalog(schemaData) : null),
    [schemaData]
  )

  useEffect(() => {
    if (!boardId) return
    let current = true
    const controller = new AbortController()
    getTaskBoardMemberships(taskId)
      .then(async (snapshot) => {
        const membership = snapshot.memberships.find(
          (entry) =>
            entry.board_id === boardId && entry.is_active && entry.resolved_effect === 'include'
        )
        if (!membership) return { status: 'unavailable' } as const
        const projectedPages =
          projectedFields.length === 0
            ? []
            : await Promise.all(
                Array.from({ length: Math.ceil(projectedFields.length / 50) }, (_, index) =>
                  runBoardQuery(boardId, {
                    query: {
                      scope: {
                        entity_type_key: 'task',
                        board_id: boardId,
                        object_ref_id: membership.object_ref_id,
                      },
                      filter: null,
                      sort: [],
                      projection: {
                        row_mode: 'projected',
                        include_membership: true,
                        fields: projectedFields
                          .slice(index * 50, index * 50 + 50)
                          .map((field) => ({ scope: field.scope, field_id: field.id })),
                      },
                    },
                    limit: 1,
                  })
                )
              ).catch(() => [])
        let projection: {
          readonly row: BoardPresentationRow
          readonly columns: readonly BoardPresentationColumn[]
        } | null = null
        if (projectedPages.length > 0) {
          const presentations = projectedPages.map((page) =>
            page.read_state === 'loaded' && isProjectedBoardQueryResult(page.data)
              ? projectedResultToPresentation(page.data, {
                  renderComputedCell: (cell) =>
                    formatBoardComputedCell(cell, {
                      unavailable: boardQuery('projection.computedUnavailable'),
                      empty: boardQuery('projection.computedEmpty'),
                      checked: boardQuery('projection.checked'),
                      unchecked: boardQuery('projection.unchecked'),
                      formatDate: (value) => formatDisplayDate(locale, value, 'dense', 'UTC'),
                    }),
                  locale,
                  configFor: (field) => options?.configs?.get(field.field.field_id),
                  optionsFor: (field) => options?.options.get(field.field.field_id),
                  requiredFor: (field) => options?.required.has(field.field.field_id) ?? false,
                })
              : null
          )
          const first = presentations[0]?.rows[0]
          if (
            first?.object_ref_id === membership.object_ref_id &&
            first.membershipId === membership.id &&
            presentations.every(
              (page) =>
                page?.rows.length === 1 &&
                page.rows[0]?.object_ref_id === first.object_ref_id &&
                page.rows[0]?.membershipId === first.membershipId
            )
          ) {
            projection = {
              row: {
                ...first,
                cells: Object.assign({}, ...presentations.map((page) => page!.rows[0]!.cells)),
                cellTokens: Object.assign(
                  {},
                  ...presentations.map((page) => page!.rows[0]!.cellTokens ?? {})
                ),
              },
              columns: presentations.flatMap((page) => page!.columns),
            }
          }
        }
        const [object, boardMembership] = await Promise.all([
          readBoardObjectValues(membership.object_ref_id, {
            boardId,
            signal: controller.signal,
          }),
          readBoardMembershipValues(boardId, membership.id, { signal: controller.signal }),
        ])
        return { status: 'read', object, membership: boardMembership, projection } as const
      })
      .then((state) => {
        if (current) setResult({ taskId, boardId, fieldsKey, state })
      })
      .catch(() => {
        if (current) setResult({ taskId, boardId, fieldsKey, state: { status: 'unavailable' } })
      })
    return () => {
      current = false
      controller.abort()
    }
  }, [taskId, boardId, projectedFields, fieldsKey, locale, options, boardQuery, valueReload])

  const assigneeOptions = useTaskAssigneeOptions()
  const users = useMemo(
    () => (assigneeOptions.data ?? []).filter((option) => option.kind === 'user'),
    [assigneeOptions.data]
  )

  const values: ValuesState =
    result?.taskId === taskId && result.boardId === boardId && result.fieldsKey === fieldsKey
      ? result.state
      : { status: 'loading' }
  const relationTargets =
    values.status === 'read' &&
    values.object.read_state === 'loaded' &&
    values.object.data.board_id === boardId &&
    values.object.data.disclosure.subject_present
      ? (values.object.data.relation_targets ?? [])
      : []
  const relationTargetsByField = useMemo(
    () => new Map(relationTargets.map((group) => [group.field_id, group] as const)),
    [relationTargets]
  )
  const relationDisplayByField = useMemo(() => {
    const display = new Map<string, ReactNode>()
    for (const field of schemaFields) {
      if (field.field_type !== 'relation') continue
      const group = relationTargetsByField.get(field.id)
      display.set(
        field.id,
        group && group.targets.length > 0 ? (
          <span className={valueStyles.options}>
            {group.targets.map((target) => (
              <span key={target.object_ref_id} data-property-relation-chip>
                <Badge
                  icon={
                    RELATION_TARGET_ICONS[target.object_type as keyof typeof RELATION_TARGET_ICONS]
                  }
                  size="sm"
                  tone="neutral"
                >
                  {target.label ?? t(`relationTarget.${target.object_type}`)}
                </Badge>
              </span>
            ))}
          </span>
        ) : (
          <span className={valueStyles.empty} data-property-empty>
            {t('empty')}
          </span>
        )
      )
    }
    return display
  }, [relationTargetsByField, schemaFields, t])
  useEffect(() => {
    if (!fieldToFocus || values.status !== 'read') return
    const field = displayFields.find((entry) => entry.id === fieldToFocus)
    if (!field) return
    const frame = window.requestAnimationFrame(() => {
      const row = Array.from(
        propertyListRef.current?.querySelectorAll<HTMLElement>('[data-property-id]') ?? []
      ).find((entry) => entry.dataset.propertyId === fieldToFocus)
      if (!row) return
      const valueButton = EDITABLE_TYPES.has(field.field_type)
        ? row.querySelector<HTMLButtonElement>('dd button, dd [role="combobox"]')
        : null
      const relationButton =
        field.field_type === 'relation' ? row.querySelector<HTMLButtonElement>('dd button') : null
      const labelButton = row.querySelector<HTMLButtonElement>('dt button')
      const trigger = valueButton ?? relationButton ?? labelButton
      trigger?.focus()
      if (trigger && trigger !== labelButton && !trigger.disabled) trigger.click()
      setFieldToFocus(null)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [displayFields, fieldToFocus, values])
  const cellEdits = useBoardCellEdits({
    boardId: boardId ?? '',
    readKey: values.status === 'read' ? values.projection : null,
    describeFailure: (kind: BoardCellFailureAnnouncementKind, column: BoardPresentationColumn) =>
      cellEdit(`failure.${kind}`, { column: column.header }),
  })
  const projectedRow =
    values.status === 'read' && values.projection
      ? (cellEdits.applyTo([values.projection.row])[0] ?? null)
      : null
  const projectedColumns = new Map(
    values.status === 'read' && values.projection
      ? values.projection.columns.map((column) => [column.key, column] as const)
      : []
  )
  const emptyUserLabel = t('empty')
  const emptyUserValue = useMemo(
    () => <span data-property-empty>{emptyUserLabel}</span>,
    [emptyUserLabel]
  )

  const renderValue = (entry: ReturnType<typeof recordDetailGroup>['fields'][number]) => {
    if (entry.field.field_type === 'formula' || entry.field.field_type === 'rollup') {
      const column = projectedColumns.get(entry.field.id)
      if (
        !projectedRow ||
        !Object.prototype.hasOwnProperty.call(projectedRow.cells, entry.field.id) ||
        !column?.renderCell
      ) {
        return boardQuery('projection.computedUnavailable')
      }
      return column.renderCell(projectedRow.cells[entry.field.id], projectedRow)
    }
    const relation = relationTargetsByField.get(entry.field.id)
    if (entry.state === 'loaded' && entry.field.field_type === 'relation') {
      const relationValue = relationDisplayByField.get(entry.field.id) ?? t('empty')
      const canEditRelation = Boolean(
        relation &&
        entry.field.scope === 'object' &&
        entry.field.readable &&
        entry.field.writable &&
        boardId
      )
      if (!canEditRelation || !relation) return relationValue
      return (
        <TaskMobileProperty
          mobile={mobile ?? false}
          label={relationT('searchLabel', { field: entry.field.name })}
          value={relationValue}
          onEditorOpen={(open) => onEditorOpen?.(open)}
        >
          <TaskRelationFieldEditor
            field={entry.field}
            taskId={taskId}
            boardId={boardId!}
            targets={relation.targets as readonly TaskRelationTarget[]}
            onRefresh={() => setValueReload((value) => value + 1)}
            onFailure={(key) => setRelationFailure(key ? relationT(key) : null)}
          />
        </TaskMobileProperty>
      )
    }
    const column = projectedColumns.get(entry.field.id)
    if (entry.state === 'loaded' && entry.field.field_type === 'user') {
      const projectedCell = projectedRow?.cells[entry.field.id]
      const hasProjectedValue =
        projectedRow !== null &&
        Object.prototype.hasOwnProperty.call(projectedRow.cells, entry.field.id)
      const currentUserId = hasProjectedValue
        ? typeof projectedCell === 'string'
          ? projectedCell
          : null
        : (entry.value?.text ?? null)
      const userLabel = users.find((option) => option.id === currentUserId)?.label ?? null
      const hasWritableToken =
        projectedRow !== null &&
        column?.fieldType === 'user' &&
        column.writable === true &&
        column.field?.field_id === entry.field.id &&
        typeof projectedRow.membershipId === 'string' &&
        Object.prototype.hasOwnProperty.call(projectedRow.cellTokens ?? {}, entry.field.id)
      const editor =
        entry.field.readable &&
        entry.field.writable &&
        hasWritableToken &&
        projectedRow &&
        column ? (
          <BoardUserFieldEditor
            field={entry.field}
            currentUserId={currentUserId}
            users={assigneeOptions.data ?? []}
            loading={assigneeOptions.isLoading}
            unavailable={assigneeOptions.isError}
            status={cellEdits.statusOf(projectedRow.object_ref_id, column.key)}
            conflicted={cellEdits.conflictDraftOf(projectedRow.object_ref_id, column.key) !== null}
            onSelect={(userId) =>
              void cellEdits.commit(projectedRow, column, {
                input: { text: userId },
                display: userId,
              })
            }
            onClear={() =>
              void cellEdits.commit(projectedRow, column, { input: null, display: null })
            }
            onResolveConflict={(choice) =>
              void cellEdits.resolveConflict(projectedRow, column, choice)
            }
          />
        ) : null
      const userValue = currentUserId ? (userLabel ?? t('userPicker.unknown')) : emptyUserValue
      return editor ? (
        <TaskMobileProperty
          mobile={mobile ?? false}
          label={t('userPicker.label', { name: entry.field.name })}
          value={userValue}
          onEditorOpen={(open) => onEditorOpen?.(open)}
        >
          {editor}
        </TaskMobileProperty>
      ) : (
        <BoardFieldPropertyValue
          field={entry.field}
          value={currentUserId ? { text: currentUserId } : null}
          userLabel={userLabel}
          unknownUserLabel={t('userPicker.unknown')}
        />
      )
    }
    if (
      entry.state === 'loaded' &&
      projectedRow &&
      column?.fieldType &&
      isBoardCellEditable(projectedRow, column)
    ) {
      const display = (value: unknown) =>
        value === null || value === '' ? (
          <span className={valueStyles.empty}>{t('empty')}</span>
        ) : (
          projectedDisplay(column.fieldType!, value, column.options)
        )
      return (
        <BoardEditableCell
          column={{ ...column, fieldType: column.fieldType }}
          conflictDraft={cellEdits.conflictDraftOf(projectedRow.object_ref_id, column.key)}
          display={display(projectedRow.cells[column.key])}
          onCommit={(change) => void cellEdits.commit(projectedRow, column, change)}
          onResolveConflict={(choice) =>
            void cellEdits.resolveConflict(projectedRow, column, choice)
          }
          renderValue={display}
          row={projectedRow}
          status={cellEdits.statusOf(projectedRow.object_ref_id, column.key)}
        />
      )
    }
    if (entry.state === 'loaded' && entry.value === null)
      return <span className={valueStyles.empty}>{t('empty')}</span>
    return entry.state === 'loaded' ? (
      <BoardFieldPropertyValue field={entry.field} value={entry.value} />
    ) : (
      boardDetail(`state.${entry.state}`)
    )
  }

  const groups =
    schemaData && values.status === 'read'
      ? [
          recordDetailGroup(
            'object',
            displayFields.filter((field) => field.scope === 'object'),
            { status: 'read', read: values.object }
          ),
          recordDetailGroup(
            'board_membership',
            displayFields.filter((field) => field.scope === 'board_membership'),
            { status: 'read', read: values.membership }
          ),
        ]
      : []
  const notice =
    !boardId || (schema.state.status === 'read' && schemaFields.length === 0) ? null : schema.state
        .status === 'failed' ? (
      <p role="status">{boardDetail('schemaFailed')}</p>
    ) : schema.state.status !== 'read' || values.status === 'loading' ? null : schema.state.read
        .read_state !== 'loaded' ? (
      <p role="status">{boardDetail('schemaFailed')}</p>
    ) : values.status === 'unavailable' || !taskType ? (
      <p role="status">{t('unavailable')}</p>
    ) : null
  return (
    <TaskPropertyList
      boardId={boardId}
      listRef={propertyListRef}
      mobile={mobile}
      labelActionLabels={labelActionLabels}
      afterFields={afterFields}
      fieldsAction={
        authoringType && boardId ? (
          <Button
            appearance="link"
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => openFieldAuthoring(null)}
          >
            {fieldAuthoring('addField')}
          </Button>
        ) : undefined
      }
      trailingContent={
        authoringType && boardId ? (
          <>
            <BoardFieldAuthoringDialog
              boardId={boardId}
              entityTypeId={authoringType.entity_type.id}
              schemaVersion={authoringType.entity_type.schema_version}
              titleFieldId={authoringType.entity_type.title_field_id}
              field={editingField ?? undefined}
              duplicateField={duplicateField ?? undefined}
              confirmArchiveOnOpen={confirmArchiveOnOpen}
              open={fieldAuthoringOpen}
              onOpenChange={changeFieldAuthoringOpen}
              onSaved={(_writeResult, savedField) => {
                if (!editingField && savedField) setFieldToFocus(savedField.id)
                schema.reload()
              }}
            />
          </>
        ) : null
      }
      notice={
        <>
          {notice}
          {cellEdits.announcement ? <p role="alert">{cellEdits.announcement.message}</p> : null}
          {relationFailure ? <p role="alert">{relationFailure}</p> : null}
        </>
      }
    >
      {children}
      {groups.flatMap((group) =>
        group.fields.map((entry) => {
          const canDuplicate = Boolean(
            boardId &&
            authoringType &&
            canDuplicateField(
              entry.field,
              boardId,
              authoringType.entity_type.id,
              authoringType.entity_type.title_field_id
            )
          )
          const canArchive = Boolean(
            boardId &&
            authoringType &&
            canArchiveField(
              entry.field,
              boardId,
              authoringType.entity_type.id,
              authoringType.entity_type.title_field_id
            )
          )
          const labelActions: PropertyRowLabelAction[] = ['edit', 'visibility']
          if (canDuplicate) labelActions.push('duplicate')
          if (canArchive) labelActions.push('delete')
          return (
            <PropertyRow
              key={entry.field.id}
              propertyId={entry.field.id}
              label={entry.field.name}
              icon={
                <BoardFieldPropertyIcon
                  fieldType={entry.field.field_type}
                  className={styles.rowIcon}
                />
              }
              mobile={mobile}
              labelActions={labelActions}
              labelActionLabels={labelActionLabels}
              onLabelAction={(action) => {
                if (action === 'edit' || action === 'rename') openFieldAuthoring(entry.field)
                if (action === 'duplicate' && canDuplicate) {
                  openFieldAuthoring(entry.field, 'duplicate')
                }
                if (action === 'delete' && canArchive) {
                  openFieldAuthoring(entry.field, 'archive')
                }
              }}
            >
              {renderValue(entry)}
            </PropertyRow>
          )
        })
      )}
    </TaskPropertyList>
  )
}

/** A single disclosure shares the existing per-user, per-Board preference for every row. */
export function TaskPropertyList({
  boardId,
  children,
  notice,
  trailingContent,
  mobile = false,
  labelActionLabels,
  listRef,
  afterFields,
  fieldsAction,
}: {
  boardId: string | null
  children: ReactNode
  notice?: ReactNode
  /** The drawer's folded "More details", placed under the board-field section. */
  afterFields?: ReactNode
  /** The existing field-authoring entry, placed at the end of the "Fields on this board" heading. */
  fieldsAction?: ReactNode
  trailingContent?: ReactNode
  mobile?: boolean
  labelActionLabels?: PropertyActionLabels
  listRef?: RefObject<HTMLDivElement | null>
}) {
  const visibility = useBoardPropertyVisibility(boardId)
  const t = useTranslations('tasks.detail.boardProperties')
  const rows = useMemo(
    () => Children.toArray(children).filter(isValidElement<PropertyRowProps>),
    [children]
  )
  const rowIds = useMemo(
    () => rows.filter((row) => !row.props.groupWith).map((row) => row.props.propertyId),
    [rows]
  )
  const savedOrder = useMemo(
    () => orderedBoardPropertyIds(rowIds, visibility.order),
    [rowIds, visibility.order]
  )
  const [localOrder, setLocalOrder] = useState<{ boardId: string; ids: string[] } | null>(null)
  const [reordering, setReordering] = useState(false)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const activeOrder = useMemo(
    () =>
      orderedBoardPropertyIds(
        rowIds,
        localOrder?.boardId === boardId ? localOrder.ids : savedOrder
      ),
    [boardId, localOrder, rowIds, savedOrder]
  )
  const orderedRows = useMemo(
    () =>
      [...rows].sort(
        (left, right) =>
          activeOrder.indexOf(left.props.groupWith ?? left.props.propertyId) -
          activeOrder.indexOf(right.props.groupWith ?? right.props.propertyId)
      ),
    [activeOrder, rows]
  )
  const shown = useMemo(
    () =>
      orderedRows.filter(
        (row) => !visibility.hidden.has(row.props.groupWith ?? row.props.propertyId)
      ),
    [orderedRows, visibility.hidden]
  )
  /* Native task rows first; the board's own fields get their own headed section. */
  const isNativeRow = (row: { props: PropertyRowProps }) => row.props.propertyId.startsWith('native:')
  const nativeShown = shown.filter(isNativeRow)
  const fieldShown = shown.filter((row) => !isNativeRow(row))
  const hidden = useMemo(
    () =>
      orderedRows.filter(
        (row) => !row.props.groupWith && visibility.hidden.has(row.props.propertyId)
      ),
    [orderedRows, visibility.hidden]
  )
  const activeOrderKey = JSON.stringify(activeOrder)
  const activeOrderRef = useRef(activeOrder)
  useEffect(() => {
    activeOrderRef.current = JSON.parse(activeOrderKey) as string[]
  }, [activeOrderKey])
  const dragRef = useRef<{
    readonly propertyId: string
    readonly pointerId: number
    readonly startX: number
    readonly startY: number
    readonly startOrder: readonly string[]
    timer: number | null
    active: boolean
  } | null>(null)
  const previousBoardId = useRef(boardId)
  const canReorder = Boolean(visibility.ready && boardId && labelActionLabels)

  useEffect(() => {
    if (previousBoardId.current === boardId) return
    const drag = dragRef.current
    if (drag?.timer !== null && drag?.timer !== undefined) window.clearTimeout(drag.timer)
    dragRef.current = null
    previousBoardId.current = boardId
    setDraggingId(null)
    setReordering(false)
    setLocalOrder(null)
  }, [boardId])

  useEffect(
    () => () => {
      const drag = dragRef.current
      if (drag?.timer !== null && drag?.timer !== undefined) window.clearTimeout(drag.timer)
    },
    []
  )

  const stageOrder = useCallback(
    (nextOrder: readonly string[]) => {
      if (!boardId) return
      const normalized = orderedBoardPropertyIds(rowIds, nextOrder)
      activeOrderRef.current = normalized
      setLocalOrder({ boardId, ids: normalized })
      return normalized
    },
    [boardId, rowIds]
  )
  const saveOrder = useCallback(
    (nextOrder: readonly string[]) => {
      const normalized = stageOrder(nextOrder)
      if (!normalized) return
      void visibility.setOrder(normalized)
    },
    [stageOrder, visibility.setOrder]
  )
  const moveProperty = useCallback(
    (propertyId: string, destination: number, groupIds: readonly string[], persist = true) => {
      const order = activeOrderRef.current
      const groupSet = new Set(groupIds)
      const groupOrder = order.filter((id) => groupSet.has(id))
      const current = groupOrder.indexOf(propertyId)
      if (
        current < 0 ||
        destination < 0 ||
        destination >= groupOrder.length ||
        current === destination
      )
        return
      const nextGroup = [...groupOrder]
      nextGroup.splice(current, 1)
      nextGroup.splice(destination, 0, propertyId)
      let nextGroupIndex = 0
      const nextOrder = order.map((id) => (groupSet.has(id) ? nextGroup[nextGroupIndex++]! : id))
      if (persist) saveOrder(nextOrder)
      else stageOrder(nextOrder)
    },
    [saveOrder, stageOrder]
  )
  const startReordering = useCallback(() => {
    if (!canReorder || !boardId) return
    setLocalOrder({ boardId, ids: activeOrder })
    setReordering(true)
  }, [activeOrder, boardId, canReorder])
  const clearPointer = useCallback(
    (commit: boolean) => {
      const drag = dragRef.current
      if (drag?.timer !== null && drag?.timer !== undefined) window.clearTimeout(drag.timer)
      dragRef.current = null
      setDraggingId(null)
      if (!drag?.active) return
      if (!commit) {
        stageOrder(drag.startOrder)
        return
      }
      const currentOrder = activeOrderRef.current
      if (
        drag.startOrder.length !== currentOrder.length ||
        drag.startOrder.some((id, index) => currentOrder[index] !== id)
      ) {
        void visibility.setOrder(currentOrder)
      }
    },
    [stageOrder, visibility.setOrder]
  )
  const finishPointer = useCallback(() => clearPointer(true), [clearPointer])
  const cancelPointer = useCallback(() => clearPointer(false), [clearPointer])
  const finishReordering = useCallback(() => {
    finishPointer()
    setReordering(false)
    setLocalOrder(null)
  }, [finishPointer])
  const onReorderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, propertyId: string) => {
      if (!reordering || visibility.saving || event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      const drag = {
        propertyId,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startOrder: activeOrderRef.current,
        timer: null as number | null,
        active: event.pointerType !== 'touch',
      }
      dragRef.current = drag
      if (drag.active) setDraggingId(propertyId)
      else {
        drag.timer = window.setTimeout(() => {
          if (dragRef.current !== drag) return
          drag.active = true
          setDraggingId(propertyId)
        }, 450)
      }
    },
    [reordering, visibility.saving]
  )
  const onReorderPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      if (!drag.active) {
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 8) {
          if (drag.timer !== null) window.clearTimeout(drag.timer)
          dragRef.current = null
        }
        return
      }
      const target = document.elementFromPoint(event.clientX, event.clientY)
      const targetRow =
        target instanceof Element ? target.closest<HTMLElement>('[data-property-id]') : null
      if (!targetRow || !event.currentTarget.contains(targetRow)) return
      const targetId = targetRow.dataset.groupWith ?? targetRow.dataset.propertyId
      if (!targetId || targetId === drag.propertyId) return
      const sourceRow = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>('[data-property-id]')
      ).find((row) => row.dataset.propertyId === drag.propertyId)
      const sourceList = sourceRow?.closest('dl')
      const targetList = targetRow.closest('dl')
      if (!sourceList || sourceList !== targetList) return
      const groupIds = Array.from(
        sourceList.querySelectorAll<HTMLElement>('[data-property-id]:not([data-group-with])')
      )
        .map((row) => row.dataset.propertyId)
        .filter((id): id is string => Boolean(id))
      const rect = targetRow.getBoundingClientRect()
      const targetIndex = groupIds.indexOf(targetId)
      const sourceIndex = groupIds.indexOf(drag.propertyId)
      const insertAt = targetIndex + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0)
      const destination = insertAt > sourceIndex ? insertAt - 1 : insertAt
      moveProperty(drag.propertyId, destination, groupIds, false)
    },
    [moveProperty]
  )
  const onReorderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, propertyId: string) => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
      event.preventDefault()
      const row = event.currentTarget.closest<HTMLElement>('[data-property-id]')
      const list = row?.closest('dl')
      const groupIds = list
        ? Array.from(
            list.querySelectorAll<HTMLElement>('[data-property-id]:not([data-group-with])')
          )
            .map((entry) => entry.dataset.propertyId)
            .filter((id): id is string => Boolean(id))
        : []
      const current = groupIds.indexOf(propertyId)
      moveProperty(propertyId, current + (event.key === 'ArrowUp' ? -1 : 1), groupIds)
    },
    [moveProperty]
  )
  const onListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Escape' || !reordering) return
      event.preventDefault()
      cancelPointer()
      setReordering(false)
      setLocalOrder(null)
    },
    [cancelPointer, reordering]
  )
  const renderRow = useCallback(
    (row: (typeof rows)[number], isHidden: boolean) =>
      cloneElement(row, {
        hidden: isHidden,
        saving: visibility.saving,
        mobile,
        labelActionLabels,
        labelActions: (() => {
          if (row.props.groupWith) return []
          const actions =
            row.props.labelActions ?? (visibility.ready && boardId ? (['visibility'] as const) : [])
          return canReorder && !actions.includes('reorder')
            ? [...actions, 'reorder' as const]
            : actions
        })(),
        onLabelAction: (action: PropertyRowLabelAction, propertyId: string) => {
          if (action === 'reorder') startReordering()
          if (action === 'visibility' && visibility.ready && boardId) {
            void visibility.setVisible(propertyId, visibility.hidden.has(propertyId))
          }
          row.props.onLabelAction?.(action, propertyId)
        },
        onVisibilityChange:
          visibility.ready && boardId
            ? (visible: boolean) => void visibility.setVisible(row.props.propertyId, visible)
            : undefined,
        reordering: row.props.groupWith ? false : reordering,
        dragging: !row.props.groupWith && draggingId === row.props.propertyId,
        onReorderPointerDown,
        onReorderKeyDown,
      }),
    [
      boardId,
      canReorder,
      draggingId,
      labelActionLabels,
      mobile,
      onReorderKeyDown,
      onReorderPointerDown,
      reordering,
      startReordering,
      visibility.hidden,
      visibility.ready,
      visibility.saving,
      visibility.setVisible,
    ]
  )
  return (
    <div
      className={styles.list}
      data-testid="task-property-list"
      ref={listRef}
      onPointerMove={onReorderPointerMove}
      onPointerUp={finishPointer}
      onPointerCancel={cancelPointer}
      onKeyDown={onListKeyDown}
    >
      {reordering ? (
        <div
          className={styles.reorderControls}
          role="group"
          aria-label={labelActionLabels?.reorder}
        >
          <span>{labelActionLabels?.reorder}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={visibility.saving}
            onClick={finishReordering}
          >
            {labelActionLabels?.close}
          </Button>
        </div>
      ) : null}
      <dl className={styles.rows}>{nativeShown.map((row) => renderRow(row, false))}</dl>
      {fieldShown.length > 0 || fieldsAction ? (
        <section aria-label={t('fieldsHeading')} className={styles.fieldsSection}>
          <div className={styles.fieldsHeading}>
            <h3 className={styles.fieldsTitle}>{t('fieldsHeading')}</h3>
            <span aria-hidden="true" className={styles.fieldsRule} />
            {fieldsAction}
          </div>
          <dl className={styles.rows}>{fieldShown.map((row) => renderRow(row, false))}</dl>
        </section>
      ) : null}
      {afterFields}
      {hidden.length > 0 ? (
        <Accordion type="single" collapsible variant="plain">
          <AccordionItem value="more">
            <AccordionTrigger>{t('more', { count: hidden.length })}</AccordionTrigger>
            <AccordionContent keepMounted>
              <dl className={styles.rows}>{hidden.map((row) => renderRow(row, true))}</dl>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      {visibility.error ? <p role="alert">{t('preferenceFailed')}</p> : null}
      {notice}
      {trailingContent}
    </div>
  )
}
