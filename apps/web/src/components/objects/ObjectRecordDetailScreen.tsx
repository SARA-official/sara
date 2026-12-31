'use client'

import { renderBoardFormattedValue } from '@/features/boards/BoardFormattedFieldValue'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  BOARD_NUMERIC_UNIT_CONFIG_KEY,
  BoardNumericUnitSchema,
  type BoardEntitySchemaRead,
} from '@sara/contracts'
import { Alert, Button, Card, PageHeader, StateNotice } from '@/design-system'
import {
  archiveObjectRecord,
  ObjectApiRequestError,
  readObjectRecord,
  readObjectTypes,
  restoreObjectRecord,
  updateObjectRecord,
  type ObjectRecordDetail,
} from '@/lib/api/objects'
import {
  RecordDetailPanel,
  type RecordDetailActions,
  type RecordDetailEditing,
} from '@/features/boards/RecordDetailPanel'
import { boardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import { BoardOptionValue } from '@/features/boards/BoardOptionValue'
import {
  extractProjectedCellValue,
  isBoardProjectedOptionFieldType,
  type BoardProjectedFieldType,
} from '@/features/boards/boardQueryProjectionAdapter'
import {
  useBoardCellEdits,
  type BoardCellFailureAnnouncementKind,
} from '@/features/boards/useBoardCellEdits'
import type {
  BoardPresentationColumn,
  BoardPresentationRow,
} from '@/features/boards/boardPresentation'
import type { BoardEntitySchemaState } from '@/features/boards/useBoardEntitySchema'
import { ObjectLoading } from './ObjectLoading'
import { ObjectRecordBoardInclusion } from './ObjectRecordBoardInclusion'
import styles from './objects.module.css'

type ReadState =
  | { readonly state: 'loading' }
  | { readonly state: 'failed' }
  | {
      readonly state: 'loaded'
      readonly schema: BoardEntitySchemaRead
      readonly detail: ObjectRecordDetail
    }

function editableType(type: string): type is BoardProjectedFieldType {
  return [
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
  ].includes(type)
}

/** The same RecordDetailPanel is used with an object source, never with a fabricated Board. */
export function ObjectRecordDetailScreen({
  typeKey,
  recordId,
}: {
  readonly typeKey: string
  readonly recordId: string
}) {
  const t = useTranslations('objects')
  const board = useTranslations('boards')
  const locale = useLocale()
  const router = useRouter()
  const [retry, setRetry] = useState(0)
  const [read, setRead] = useState<ReadState>({ state: 'loading' })
  const [draftTitle, setDraftTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [problem, setProblem] = useState<RecordDetailActions['problem']>(null)
  const [conflict, setConflict] = useState<{
    currentVersion: string | null
    operation: 'title' | 'archive' | 'restore'
  } | null>(null)
  const backHref = `/objects/${encodeURIComponent(typeKey)}`

  useEffect(() => {
    const controller = new AbortController()
    setRead({ state: 'loading' })
    async function load() {
      try {
        const [schema, detail] = await Promise.all([
          readObjectTypes(controller.signal),
          readObjectRecord(recordId, { signal: controller.signal }).catch((error: unknown) =>
            error instanceof ObjectApiRequestError && error.status === 404
              ? readObjectRecord(recordId, { includeArchived: true, signal: controller.signal })
              : Promise.reject(error)
          ),
        ])
        if (controller.signal.aborted) return
        if (
          schema.read_state !== 'loaded' ||
          schema.storage_state !== 'present' ||
          !schema.data.entity_types.some(
            (entry) =>
              entry.entity_type.key === typeKey &&
              entry.entity_type.id === detail.record.entity_type_id
          )
        ) {
          setRead({ state: 'failed' })
          return
        }
        setRead({ state: 'loaded', schema, detail })
        setDraftTitle(detail.record.title)
        setConflict(null)
        setProblem(null)
      } catch {
        if (!controller.signal.aborted) setRead({ state: 'failed' })
      }
    }
    void load()
    return () => controller.abort()
  }, [typeKey, recordId, retry])

  const detail = read.state === 'loaded' ? read.detail : null
  const schema = read.state === 'loaded' ? read.schema : null
  const type =
    schema?.read_state === 'loaded'
      ? schema.data.entity_types.find(
          (entry) =>
            entry.entity_type.key === typeKey &&
            entry.entity_type.id === detail?.record.entity_type_id
        )
      : null
  const optionCatalog = useMemo(
    () => (schema?.read_state === 'loaded' ? boardFieldOptionCatalog(schema.data) : null),
    [schema]
  )
  const describeFailure = useCallback(
    (kind: BoardCellFailureAnnouncementKind, column: BoardPresentationColumn) =>
      board(`cellEdit.failure.${kind}`, { column: column.header }),
    [board]
  )
  const readKey = useMemo(
    () => ({ recordId, cells: detail?.editable_cells ?? null }),
    [recordId, detail?.editable_cells]
  )
  const objectSource = useMemo(
    () =>
      detail && type ? { recordId, schemaVersion: type.entity_type.schema_version } : undefined,
    [detail, type, recordId]
  )
  const cellEdits = useBoardCellEdits({ objectSource, readKey, describeFailure })
  const presentation = useMemo(() => {
    if (
      !detail ||
      !type ||
      !optionCatalog ||
      detail.mode !== 'schema' ||
      !detail.editable_cells ||
      detail.record.archived_at
    )
      return null
    const fieldById = new Map(type.fields.map((field) => [field.id, field]))
    const cells: Record<string, unknown> = {}
    const cellTokens: Record<string, { value_id: string; value_revision: string } | null> = {}
    const columns: BoardPresentationColumn[] = []
    for (const cell of detail.editable_cells) {
      const field = fieldById.get(cell.field_id)
      if (
        !field ||
        field.scope !== 'object' ||
        cell.scope !== 'object' ||
        !field.readable ||
        !field.writable ||
        field.archived_at !== null ||
        field.retired_in_schema_version !== null ||
        field.field_type !== cell.field_type ||
        !editableType(field.field_type)
      )
        continue
      try {
        cells[field.id] = extractProjectedCellValue(field.field_type, cell.value, field.id)
      } catch {
        continue
      }
      cellTokens[field.id] = cell.token
      const options = optionCatalog.options.get(field.id)
      const unit = BoardNumericUnitSchema.safeParse(
        field.config_json[BOARD_NUMERIC_UNIT_CONFIG_KEY]
      )
      const numericUnit = unit.success && unit.data.kind === 'minor_units' ? unit.data : undefined
      columns.push({
        key: field.id,
        header: field.name,
        field: { scope: 'object', field_id: field.id },
        fieldType: field.field_type,
        fieldConfig: field.config_json,
        writable: true,
        sortable: false,
        ...(field.is_required ? { required: true as const } : {}),
        ...(numericUnit ? { numericUnit } : {}),
        ...(isBoardProjectedOptionFieldType(field.field_type)
          ? { options, renderCell: (value) => <BoardOptionValue value={value} options={options} /> }
          : {}),
        ...(field.field_type === 'number' ||
        (field.field_type === 'text' && field.config_json.format === 'phone')
          ? {
              renderCell: (value: unknown) =>
                renderBoardFormattedValue(value, field.config_json, locale, t('table.emptyValue')),
            }
          : {}),
      })
    }
    const row: BoardPresentationRow = {
      object_ref_id: detail.object_ref_id,
      recordId: detail.record.id,
      cells,
      cellTokens,
    }
    return { row, columns }
  }, [detail, type, optionCatalog, locale, t])
  const editing: RecordDetailEditing | undefined = presentation
    ? {
        source: 'object',
        row: cellEdits.applyTo([presentation.row])[0] ?? null,
        columns: presentation.columns,
        statusOf: cellEdits.statusOf,
        conflictDraftOf: cellEdits.conflictDraftOf,
        commit: cellEdits.commit,
        resolveConflict: cellEdits.resolveConflict,
        announcement: cellEdits.announcement,
      }
    : undefined

  async function write(operation: 'title' | 'archive' | 'restore', expected: string) {
    if (!detail || busy) return
    setBusy(true)
    setProblem(null)
    try {
      if (operation === 'title' && !draftTitle.trim()) {
        setProblem('invalid')
        return
      }
      const result =
        operation === 'title'
          ? await updateObjectRecord(recordId, draftTitle.trim(), expected)
          : operation === 'archive'
            ? await archiveObjectRecord(recordId, expected)
            : await restoreObjectRecord(recordId, expected)
      setConflict(null)
      setConfirmArchive(false)
      setDraftTitle(result.record.title)
      setRetry((current) => current + 1)
    } catch (error) {
      if (error instanceof ObjectApiRequestError && error.status === 409) {
        // Keep the record CAS refusal; replace the stale read instead of offering an overwrite.
        setConflict(null)
        setConfirmArchive(false)
        setRetry((current) => current + 1)
      } else {
        setProblem(
          error instanceof ObjectApiRequestError && error.status === 400 ? 'invalid' : 'failed'
        )
      }
    } finally {
      setBusy(false)
    }
  }

  const actions: RecordDetailActions | undefined =
    detail && detail.record.archived_at === null
      ? {
          recordVersion: detail.record.record_version,
          draftTitle,
          canSaveTitle: Boolean(draftTitle.trim()) && draftTitle.trim() !== detail.record.title,
          busy,
          confirmArchive,
          conflict: conflict ? { currentVersion: conflict.currentVersion } : null,
          problem,
          onTitleChange: (title) => {
            setDraftTitle(title)
            setProblem(null)
          },
          onSaveTitle: () => void write('title', detail.record.record_version),
          onRequestArchive: () => setConfirmArchive(true),
          onCancelArchive: () => setConfirmArchive(false),
          onConfirmArchive: () => void write('archive', detail.record.record_version),
          onReload: () => setRetry((current) => current + 1),
          onRetryConflict: () => {
            if (conflict?.currentVersion) void write(conflict.operation, conflict.currentVersion)
          },
        }
      : undefined
  const panelSchema: BoardEntitySchemaState = schema
    ? { status: 'read', read: schema }
    : { status: 'loading' }

  return (
    <main className={`${styles.page} ${styles.recordPage}`}>
      <div className={styles.head}>
        <Button
          asChild
          variant="ghost"
          appearance="link"
          flush
          size="sm"
          leadingIcon="navigation.back"
        >
          <Link href={backHref}>{t('type.back')}</Link>
        </Button>
      </div>
      {read.state === 'loading' ? <ObjectLoading label={t('loading')} rows={6} /> : null}
      {read.state === 'failed' ? (
        <StateNotice
          kind="error"
          message={t('table.failed')}
          action={{ label: t('retry'), onAction: () => setRetry((current) => current + 1) }}
        />
      ) : null}
      {detail?.record.archived_at ? (
        <Card>
          <div className={styles.stack}>
            <PageHeader
              title={detail.record.title}
              description={t('record.archived')}
              actions={
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void write('restore', detail.record.record_version)}
                >
                  {t('record.restore')}
                </Button>
              }
            />
            {problem ? <Alert tone="danger" description={t('record.failed')} /> : null}
            {conflict ? (
              <StateNotice
                kind="error"
                message={t('record.conflict')}
                action={{ label: t('retry'), onAction: () => setRetry((current) => current + 1) }}
              />
            ) : null}
          </div>
        </Card>
      ) : null}
      {detail && !detail.record.archived_at && type && optionCatalog ? (
        <RecordDetailPanel
          boardId={null}
          subject={{
            objectRefId: detail.object_ref_id,
            membershipId: null,
            recordId: detail.record.id,
            title: detail.record.title,
          }}
          onClose={() => router.push(backHref)}
          schema={panelSchema}
          entityTypeKey={typeKey}
          optionCatalog={optionCatalog}
          initialMode="full"
          readOnly={!editing}
          editing={editing}
          showDeepLink={false}
          recordActions={actions}
          boardInclusion={
            <ObjectRecordBoardInclusion recordId={detail.record.id} typeId={type.entity_type.id} />
          }
          relationTargets={detail.relation_targets}
          mailInquirySources={detail.mail_inquiry_sources}
        />
      ) : null}
    </main>
  )
}
