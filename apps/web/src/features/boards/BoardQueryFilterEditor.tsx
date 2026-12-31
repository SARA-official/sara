'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { BOARD_QUERY_SORT_FIELD_TYPES_V1, BoardQueryFilterConditionSchema, type BoardEntityField, type BoardQueryFilter, type BoardQueryFilterCondition } from '@sara/contracts'
import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/design-system'
import queryToolbarStyles from '@/features/boards/TaskQueryToolbar.module.css'

/** Scalar fields and single option choices use the existing BoardQuery filter contract. */
export type FilterEditorFieldType = (typeof BOARD_QUERY_SORT_FIELD_TYPES_V1)[number] | 'select' | 'status'

const FILTER_OPERATORS_BY_FIELD_TYPE: Readonly<Record<FilterEditorFieldType, readonly string[]>> = {
  text: ['eq', 'contains', 'is_empty', 'is_not_empty'],
  url: ['eq', 'contains', 'is_empty', 'is_not_empty'],
  email: ['eq', 'contains', 'is_empty', 'is_not_empty'],
  number: ['eq', 'gt', 'lt', 'is_empty', 'is_not_empty'],
  date: ['eq', 'before', 'after', 'is_empty', 'is_not_empty'],
  datetime: ['eq', 'before', 'after', 'is_empty', 'is_not_empty'],
  checkbox: ['eq', 'is_empty', 'is_not_empty'],
  select: ['in', 'not_in', 'is_empty'],
  status: ['in', 'not_in', 'is_empty'],
}

interface FilterEditorDraft {
  readonly key: string
  readonly fieldKey: string
  readonly operator: string
  readonly value: string
}

export function isFilterEditorFieldType(value: string): value is FilterEditorFieldType {
  return value === 'select' || value === 'status' || BOARD_QUERY_SORT_FIELD_TYPES_V1.some((fieldType) => fieldType === value)
}

function filterEditorDraftFromCondition(
  key: string,
  condition: BoardQueryFilterCondition | null,
  defaultField: { readonly key: string; readonly field_type: FilterEditorFieldType } | undefined
): FilterEditorDraft {
  if (!condition)
    return {
      key,
      fieldKey: defaultField?.key ?? '',
      operator: defaultField && (defaultField.field_type === 'select' || defaultField.field_type === 'status') ? 'in' : 'eq',
      value: defaultField?.field_type === 'checkbox' ? 'true' : '',
    }
  const value = 'value' in condition ? condition.value : 'values' in condition ? condition.values[0] : ''
  return {
    key,
    fieldKey: condition.field_key,
    operator: condition.operator,
    value:
      condition.field_type === 'datetime' && typeof value === 'string'
        ? new Date(value).toISOString().slice(0, 16)
        : String(value),
  }
}

function queryFilterConditionFromEditor(
  field: { readonly key: string; readonly field_type: FilterEditorFieldType },
  operator: string,
  rawValue: string
): BoardQueryFilterCondition | null {
  const noValue = operator === 'is_empty' || operator === 'is_not_empty'
  let value: unknown = rawValue
  if (field.field_type === 'number' && !noValue)
    value = rawValue.trim() === '' ? Number.NaN : Number(rawValue)
  if (field.field_type === 'checkbox' && !noValue) value = rawValue === 'true'
  if (field.field_type === 'datetime' && !noValue) {
    const date = new Date(rawValue)
    value = Number.isNaN(date.valueOf()) ? rawValue : date.toISOString()
  }
  const parsed = BoardQueryFilterConditionSchema.safeParse({
    kind: 'condition',
    field_key: field.key,
    field_type: field.field_type,
    operator,
    ...(!noValue
      ? field.field_type === 'select' || field.field_type === 'status'
        ? { values: [rawValue] }
        : { value }
      : {}),
  })
  return parsed.success ? parsed.data : null
}

function conditionCanBeEdited(
  filter: BoardQueryFilter | null,
  fields: readonly { readonly key: string; readonly field_type: string }[]
): filter is BoardQueryFilterCondition {
  if (!filter) return true
  if (filter.kind !== 'condition' || ('values' in filter && filter.values.length !== 1)) return false
  const field = fields.find(
    (candidate) => candidate.key === filter.field_key && candidate.field_type === filter.field_type
  )
  return Boolean(
    field &&
    isFilterEditorFieldType(field.field_type) &&
    FILTER_OPERATORS_BY_FIELD_TYPE[field.field_type].includes(filter.operator)
  )
}

/** The existing custom-field filter editor, shared by the query workspace and task screen. */
export function BoardQueryFilterEditor({ value, fields, onChange }: {
  value: BoardQueryFilter | null
  fields: readonly BoardEntityField[]
  onChange: (filter: BoardQueryFilterCondition | null) => void
}) {
  const t = useTranslations('boards.query')
  const queryDraftKey = JSON.stringify(value)
  const savedFilter = value
  const activeFilter = value
  const queryFilterFields = fields.filter(field => field.readable && field.archived_at === null && field.retired_in_schema_version === null && isFilterEditorFieldType(field.field_type)).map(field => ({ ...field, field_type: field.field_type as FilterEditorFieldType }))
  const [filterEditorDraft, setFilterEditorDraft] = useState<FilterEditorDraft | null>(null)
  const filterEditorAvailable = conditionCanBeEdited(savedFilter, queryFilterFields)
  const savedFilterCondition =
    savedFilter?.kind === 'condition' && filterEditorAvailable ? savedFilter : null
  const defaultFilterField = queryFilterFields[0]
  const currentFilterEditor =
    filterEditorDraft?.key === queryDraftKey
      ? filterEditorDraft
      : filterEditorDraftFromCondition(queryDraftKey, savedFilterCondition, defaultFilterField)
  const currentFilterField =
    queryFilterFields.find((field) => field.key === currentFilterEditor.fieldKey) ??
    defaultFilterField
  const currentFilterOperators = currentFilterField
    ? FILTER_OPERATORS_BY_FIELD_TYPE[currentFilterField.field_type]
    : []
  const filterOperatorNeedsValue =
    currentFilterEditor.operator !== 'is_empty' && currentFilterEditor.operator !== 'is_not_empty'
  /* Prototype v7 filter popover: a condition applies as soon as it is complete, there is no
     separate apply button. An incomplete row writes nothing. */
  const update = (next: FilterEditorDraft) => {
    setFilterEditorDraft(next)
    const field = queryFilterFields.find((candidate) => candidate.key === next.fieldKey)
    const condition = field ? queryFilterConditionFromEditor(field, next.operator, next.value) : null
    if (condition) onChange(condition)
  }
  const clear = () => {
    setFilterEditorDraft(filterEditorDraftFromCondition(queryDraftKey, null, defaultFilterField))
    onChange(null)
  }
  const valueType = currentFilterField?.field_type === 'number' ? 'number' : currentFilterField?.field_type === 'date' ? 'date' : currentFilterField?.field_type === 'datetime' ? 'datetime-local' : 'text'
  return (
    <div className={queryToolbarStyles.filterEditor}>
      <p className={queryToolbarStyles.filterTitle}>{t('filterAuthoring.title')}</p>
      {!filterEditorAvailable ? (
        <p className={queryToolbarStyles.filterHint}>{t('filterAuthoring.complexPreserved')}</p>
      ) : (
        <div className={queryToolbarStyles.filterRow}>
          <span className={queryToolbarStyles.filterField}>
            <Select value={currentFilterField?.key ?? ''} onValueChange={(key) => {
              const field = queryFilterFields.find((candidate) => candidate.key === key)
              if (!field) return
              update({ key: queryDraftKey, fieldKey: field.key,
                operator: field.field_type === 'select' || field.field_type === 'status' ? 'in' : 'eq',
                value: field.field_type === 'checkbox' ? 'true' : '',
              })
            }}>
              <SelectTrigger size="xs" aria-label={t('filterAuthoring.field')}><SelectValue /></SelectTrigger>
              <SelectContent>
                {queryFilterFields.map((field) => <SelectItem key={field.key} value={field.key}>{field.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </span>
          <span className={queryToolbarStyles.filterOperator}>
            <Select value={currentFilterEditor.operator} onValueChange={(operator) => update({ ...currentFilterEditor, operator })}>
              <SelectTrigger size="xs" aria-label={t('filterAuthoring.operator')}><SelectValue /></SelectTrigger>
              <SelectContent>
                {currentFilterOperators.map((operator) => <SelectItem key={operator} value={operator}>{t(`filterAuthoring.operators.${operator}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </span>
          <span className={queryToolbarStyles.filterValue}>
            {filterOperatorNeedsValue && (currentFilterField?.field_type === 'select' || currentFilterField?.field_type === 'status') ? (
              <Select value={currentFilterEditor.value} onValueChange={(value) => update({ ...currentFilterEditor, value })}>
                <SelectTrigger size="xs" aria-label={t('filterAuthoring.value')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {currentFilterField.options.filter((option) => option.archived_at === null || option.key === currentFilterEditor.value).map((option) => <SelectItem key={option.key} value={option.key}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
            ) : filterOperatorNeedsValue && currentFilterField?.field_type === 'checkbox' ? (
              <Select value={currentFilterEditor.value} onValueChange={(value) => update({ ...currentFilterEditor, value })}>
                <SelectTrigger size="xs" aria-label={t('filterAuthoring.value')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">{t('filterAuthoring.true')}</SelectItem>
                  <SelectItem value="false">{t('filterAuthoring.false')}</SelectItem>
                </SelectContent>
              </Select>
            ) : filterOperatorNeedsValue ? (
              <Input aria-label={t('filterAuthoring.value')} size="xs" type={valueType}
                step={currentFilterField?.field_type === 'number' ? 'any' : undefined}
                value={currentFilterEditor.value} onChange={(event) => update({ ...currentFilterEditor, value: event.target.value })} />
            ) : null}
          </span>
          {activeFilter ? (
            <Button aria-label={t('filterAuthoring.clear')} icon="action.close" iconOnly onClick={clear} size="2xs" title={t('filterAuthoring.clear')} type="button" variant="ghost" />
          ) : null}
        </div>
      )}
    </div>
  )

}
