'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useRecordOpen } from '@/lib/navigation/record-open'
import {
  BOARD_QUERY_PROJECTION_MAX_FIELDS_V1,
  type BoardEntityField,
  type BoardQuery,
  type BoardQueryResultRead,
} from '@sara/contracts'
import { Button, StateNotice } from '@/design-system'
import { queryObjectType } from '@/lib/api/objects'
import { BoardTable } from '@/features/boards/BoardTable'
import { BoardOptionValue } from '@/features/boards/BoardOptionValue'
import {
  formatBoardComputedCell,
  isBoardProjectedOptionFieldType,
  isProjectedBoardQueryResult,
  projectedResultToPresentation,
} from '@/features/boards/boardQueryProjectionAdapter'
import { isBoardProjectionFieldType } from '@/features/boards/boardQueryFieldPicker'
import { ObjectLoading } from './ObjectLoading'
import styles from './objects.module.css'

/** A boardless source still uses the single Board query projection and table renderer. */
export function ObjectTypeTable({
  typeKey,
  fields,
  titleFieldId,
  custom,
  revision,
}: {
  readonly typeKey: string
  readonly fields: readonly BoardEntityField[]
  readonly titleFieldId: string | null
  readonly custom: boolean
  readonly revision: number
}) {
  const t = useTranslations('objects')
  const boards = useTranslations('boards.query')
  const locale = useLocale()
  const { open, opening } = useRecordOpen()
  const [cursor, setCursor] = useState<string | null>(null)
  const [previous, setPrevious] = useState<(string | null)[]>([])
  const [response, setResponse] = useState<BoardQueryResultRead | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  const projectionFields = useMemo(() => {
    const eligible = fields
      .filter(
        (field) =>
          field.scope === 'object' &&
          field.archived_at === null &&
          field.readable &&
          isBoardProjectionFieldType(field.field_type)
      )
      .sort(
        (left, right) =>
          Number(right.id === titleFieldId) - Number(left.id === titleFieldId) ||
          left.sort_order - right.sort_order
      )
    return eligible.slice(0, BOARD_QUERY_PROJECTION_MAX_FIELDS_V1)
  }, [fields, titleFieldId])
  const omittedCount =
    fields.filter(
      (field) =>
        field.scope === 'object' &&
        field.archived_at === null &&
        field.readable &&
        isBoardProjectionFieldType(field.field_type)
    ).length - projectionFields.length
  const projectionKey = projectionFields.map((field) => field.id).join(',')

  useEffect(() => {
    setCursor(null)
    setPrevious([])
  }, [typeKey, projectionKey])

  useEffect(() => {
    if (projectionFields.length === 0) {
      setResponse(null)
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    setError(false)
    const query: BoardQuery = {
      scope: { entity_type_key: typeKey, board_id: null },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: projectionFields.map((field) => ({ scope: 'object', field_id: field.id })),
      },
    }
    queryObjectType(typeKey, { query, limit: 50, cursor })
      .then((result) => {
        if (active) setResponse(result)
      })
      .catch(() => {
        if (active) {
          setResponse(null)
          setError(true)
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [typeKey, projectionKey, projectionFields, cursor, revision])

  const presentation = useMemo(() => {
    if (
      response?.read_state !== 'loaded' ||
      !response.data ||
      !isProjectedBoardQueryResult(response.data)
    )
      return null
    try {
      return projectedResultToPresentation(response.data, {
        locale,
        configFor: (field) => fields.find((entry) => entry.id === field.field.field_id)?.config_json,
        renderComputedCell: (cell) =>
          formatBoardComputedCell(cell, {
            unavailable: t('table.unavailable'),
            empty: t('table.emptyValue'),
            checked: t('table.checked'),
            unchecked: t('table.unchecked'),
            formatDate: (value) => value,
          }),
        optionsFor: (field) =>
          fields
            .find((candidate) => candidate.id === field.field.field_id)
            ?.options.map((option) => ({
              key: option.key,
              label: option.label,
              archived: option.archived_at !== null,
            })),
        renderCell: (fieldType, projectedField) => {
          const definition = fields.find(
            (candidate) => candidate.id === projectedField.field.field_id
          )
          if (isBoardProjectedOptionFieldType(fieldType)) {
            const options = definition?.options.map((option) => ({
              key: option.key,
              label: option.label,
              archived: option.archived_at !== null,
            }))
            return (value) => <BoardOptionValue value={value} options={options} />
          }
          if (fieldType === 'date')
            return (value) =>
              typeof value === 'string' ? (
                <time dateTime={value}>{value}</time>
              ) : (
                t('table.emptyValue')
              )
          if (fieldType === 'checkbox')
            return (value) =>
              typeof value === 'boolean'
                ? t(value ? 'table.checked' : 'table.unchecked')
                : t('table.emptyValue')
          return undefined
        },
      })
    } catch {
      return null
    }
  }, [response, fields, locale, t])

  if (projectionFields.length === 0)
    return <StateNotice kind="empty" message={t('table.noProjectableFields')} />
  if (loading && !presentation) return <ObjectLoading label={t('loading')} />
  if (error || !presentation) return <StateNotice kind="error" message={t('table.failed')} />

  return (
    <div className="grid min-w-0 gap-3 [&_tbody_tr>td:last-child>button>span>span]:whitespace-nowrap">
      {omittedCount > 0 ? (
        <p className={styles.note}>{t('table.omitted', { count: omittedCount })}</p>
      ) : null}
      <div className={styles.scroll}>
        <BoardTable
          caption={t('table.caption')}
          columns={presentation.columns}
          rows={presentation.rows}
          emptyState={{ title: t('table.noRecords'), description: t('table.noRecordsHelp') }}
          openRecord={
            custom && presentation.rows.every((row) => row.recordId !== null)
              ? {
                  text: t('table.open'),
                  label: (row) =>
                    t('table.openNamed', {
                      title: String(row.cells[projectionFields[0]!.id] ?? ''),
                    }),
                  opening,
                  onOpen: (row) => {
                    if (row.recordId)
                      open(
                        `/objects/${encodeURIComponent(typeKey)}/${encodeURIComponent(row.recordId)}`,
                        row.recordId
                      )
                  },
                }
              : undefined
          }
        />
      </div>
      <div className={styles.pager}>
        <Button
          variant="ghost"
          size="sm"
          disabled={previous.length === 0 || loading}
          onClick={() => {
            setCursor(previous.at(-1) ?? null)
            setPrevious((current) => current.slice(0, -1))
          }}
        >
          {boards('previous')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={
            !response ||
            response.read_state !== 'loaded' ||
            !response.data?.has_more ||
            !response.data.next_cursor ||
            loading
          }
          onClick={() => {
            if (response?.read_state === 'loaded' && response.data?.next_cursor) {
              setPrevious((current) => [...current, cursor])
              setCursor(response.data.next_cursor)
            }
          }}
        >
          {boards('next')}
        </Button>
      </div>
    </div>
  )
}
