'use client'

import { renderBoardFormattedValue } from '@/features/boards/BoardFormattedFieldValue'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { boardNumericUnitFromConfig, type BoardEntityField } from '@sara/contracts'

import { Alert, Button, PageHeader, Skeleton, StateNotice } from '@/design-system'
import {
  archiveBoardRecord,
  BoardRecordApiRequestError,
  readBoardRecord,
  restoreBoardRecord,
  updateBoardRecord,
  type BoardRecordDetail,
  type BoardRecordReadFailureKind,
} from '@/lib/api/board-records'

import { boardFieldOptionCatalog } from '@/features/boards/boardFieldOptions'
import { BoardOptionValue } from '@/features/boards/BoardOptionValue'
import type { BoardPresentationColumn, BoardPresentationRow } from '@/features/boards/boardPresentation'
import {
  extractProjectedCellValue,
  isBoardProjectedOptionFieldType,
  type BoardProjectedFieldType,
} from '@/features/boards/boardQueryProjectionAdapter'
import {
  RecordDetailPanel,
  type RecordDetailActions,
  type RecordDetailEditing,
} from '@/features/boards/RecordDetailPanel'
import { useBoardCellEdits, type BoardCellFailureAnnouncementKind } from '@/features/boards/useBoardCellEdits'
import { useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'

import styles from './BoardRecordDetailScreen.module.css'

type DetailRead =
  | { readonly status: 'read'; readonly detail: BoardRecordDetail }
  | { readonly status: 'failed'; readonly kind: BoardRecordReadFailureKind }
type RecordWriteOperation = 'title' | 'archive' | 'restore'
type WriteProblem = RecordDetailActions['problem']

/** The editor supports exactly the value types decoded by the existing Board cell controller. */
function editableFieldType(
  value: BoardEntityField['field_type']
): value is BoardProjectedFieldType {
  return (
    value === 'text' ||
    value === 'url' ||
    value === 'email' ||
    value === 'number' ||
    value === 'checkbox' ||
    value === 'date' ||
    value === 'datetime' ||
    value === 'select' ||
    value === 'status' ||
    value === 'multi_select'
  )
}

function failureMessage(
  kind: BoardRecordReadFailureKind
): 'recordNotFound' | 'recordUnavailable' | 'recordInvalid' | 'recordFailed' {
  if (
    kind === 'not_found' ||
    kind === 'forbidden' ||
    kind === 'unauthorized' ||
    kind === 'invalid_request'
  )
    return 'recordNotFound'
  if (kind === 'unavailable') return 'recordUnavailable'
  if (kind === 'contract_invalid') return 'recordInvalid'
  return 'recordFailed'
}

/** A stable Board-scoped URL; record title/lifecycle CAS is separate from field-cell CAS. */
export function BoardRecordDetailScreen({
  boardId,
  recordId,
}: {
  readonly boardId: string
  readonly recordId: string
}) {
  const locale = useLocale()
  const t = useTranslations('boards.detail')
  const tEdit = useTranslations('boards.cellEdit')
  const router = useRouter()
  const boardHref = `/boards/${encodeURIComponent(boardId)}`
  const schema = useBoardEntitySchema(boardId)
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{
    readonly key: string
    readonly value: DetailRead
  } | null>(null)
  const [draft, setDraft] = useState<{
    readonly key: string
    readonly title: string
    readonly dirty: boolean
  } | null>(null)
  const [busy, setBusy] = useState<RecordWriteOperation | null>(null)
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [conflict, setConflict] = useState<{
    readonly operation: RecordWriteOperation
    readonly currentVersion: string | null
  } | null>(null)
  const [writeProblem, setWriteProblem] = useState<WriteProblem>(null)
  const recordKey = `${boardId}|${recordId}`
  const key = `${recordKey}|${retry}`

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        let detail: BoardRecordDetail
        try {
          detail = await readBoardRecord(boardId, recordId, { signal: controller.signal })
        } catch (error) {
          if (!(error instanceof BoardRecordApiRequestError) || error.kind !== 'not_found') {
            throw error
          }
          // Core repeats Board/type/ref/membership authority checks for the explicit recovery read.
          detail = await readBoardRecord(boardId, recordId, {
            includeArchived: true,
            signal: controller.signal,
          })
        }
        if (controller.signal.aborted) return
        setResult({ key, value: { status: 'read', detail } })
        setDraft((previous) =>
          previous?.key === recordKey && previous.dirty
            ? previous
            : { key: recordKey, title: detail.record.title, dirty: false }
        )
        setConflict(null)
        setWriteProblem(null)
      } catch (error) {
        if (controller.signal.aborted) return
        const kind = error instanceof BoardRecordApiRequestError ? error.kind : 'network'
        setResult({ key, value: { status: 'failed', kind } })
      }
    }
    void load()
    return () => controller.abort()
  }, [boardId, recordId, recordKey, retry, key])

  const read = result?.key === key ? result.value : null
  const detail = read?.status === 'read' ? read.detail : null
  const archived = detail !== null && detail.record.archived_at !== null
  const schemaData =
    schema.state.status === 'read' &&
    schema.state.read.read_state === 'loaded' &&
    schema.state.read.data.storage_present
      ? schema.state.read.data
      : null
  const type = schemaData?.entity_types.find(
    (entry) =>
      entry.entity_type.id === detail?.record.entity_type_id &&
      entry.entity_type.entity_kind === 'custom' &&
      entry.entity_type.status === 'active' &&
      entry.entity_type.archived_at === null
  )
  const optionCatalog = useMemo(
    () => (schemaData ? boardFieldOptionCatalog(schemaData) : null),
    [schemaData]
  )
  const describeCellFailure = useCallback(
    (kind: BoardCellFailureAnnouncementKind, column: BoardPresentationColumn) =>
      tEdit(`failure.${kind}`, { column: column.header }),
    [tEdit]
  )
  // Title and lifecycle writes replace `result` locally, but only a record GET replaces the
  // editable-cell value/token snapshot. Keep settled cell edits until that snapshot changes.
  const cellReadKey = useMemo(
    () => ({ key, cells: detail?.editable_cells ?? null }),
    [key, detail?.editable_cells]
  )
  const cellEdits = useBoardCellEdits({
    boardId,
    customRecords: true,
    readKey: cellReadKey,
    describeFailure: describeCellFailure,
  })
  const cellPresentation = useMemo<{
    readonly row: BoardPresentationRow
    readonly columns: readonly BoardPresentationColumn[]
  } | null>(() => {
    if (!detail || !type || !optionCatalog || detail.mode !== 'schema' || !detail.editable_cells)
      return null
    const fields = new Map(type.fields.map((field) => [field.id, field]))
    const cells: Record<string, unknown> = {}
    const cellTokens: Record<string, NonNullable<BoardPresentationRow['cellTokens']>[string]> = {}
    const columns: BoardPresentationColumn[] = []
    const seen = new Set<string>()
    for (const cell of detail.editable_cells) {
      const field = fields.get(cell.field_id)
      if (
        !field ||
        seen.has(field.id) ||
        !field.readable ||
        field.archived_at !== null ||
        field.retired_in_schema_version !== null ||
        field.scope !== cell.scope ||
        field.field_type !== cell.field_type
      )
        return null
      // A value-row type without a matching Board cell editor stays visible in the panel's
      // normal field read; it does not disable editors for other supported fields.
      if (!field.writable || !editableFieldType(field.field_type)) continue
      let value: unknown
      try {
        value = extractProjectedCellValue(field.field_type, cell.value, field.id)
      } catch {
        return null
      }
      seen.add(field.id)
      cells[field.id] = value
      cellTokens[field.id] = cell.token
      const options = optionCatalog.options.get(field.id)
      const numericUnit =
        field.field_type === 'number' ? boardNumericUnitFromConfig(field.config_json) : null
      columns.push({
        key: field.id,
        header: field.name,
        field: { scope: field.scope, field_id: field.id },
        fieldType: field.field_type,
        fieldConfig: field.config_json,
        writable: true,
        sortable: false,
        ...(field.is_required ? { required: true as const } : {}),
        ...(numericUnit?.kind === 'minor_units' ? { numericUnit } : {}),
        ...(isBoardProjectedOptionFieldType(field.field_type)
          ? {
              options,
              renderCell: (display) => <BoardOptionValue value={display} options={options} />,
            }
          : {}),
        ...((field.field_type === 'number' || (field.field_type === 'text' && field.config_json.format === 'phone'))
          ? { renderCell: (value: unknown) => renderBoardFormattedValue(value, field.config_json, locale) } : {}),
      })
    }
    return {
      row: {
        object_ref_id: detail.object_ref_id,
        recordId: detail.record.id,
        membershipId: detail.board_membership_id,
        cells,
        cellTokens,
      },
      columns,
    }
  }, [detail, optionCatalog, type, locale])
  const detailEditing = useMemo<RecordDetailEditing | undefined>(() => {
    if (!cellPresentation || cellPresentation.columns.length === 0) return undefined
    return {
      row: cellEdits.applyTo([cellPresentation.row])[0] ?? null,
      columns: cellPresentation.columns,
      statusOf: cellEdits.statusOf,
      conflictDraftOf: cellEdits.conflictDraftOf,
      commit: cellEdits.commit,
      resolveConflict: cellEdits.resolveConflict,
      announcement: cellEdits.announcement,
    }
  }, [cellEdits, cellPresentation])
  const pending =
    read === null || (detail !== null && !archived && schema.state.status === 'loading')
  const problem =
    read?.status === 'failed'
      ? failureMessage(read.kind)
      : detail !== null && !archived && schema.state.status === 'failed'
        ? 'recordUnavailable'
        : detail !== null && !archived && schema.state.status === 'read' && schemaData === null
          ? 'recordUnavailable'
          : detail !== null && !archived && schemaData !== null && !type
            ? 'recordInvalid'
            : null
  const draftTitle = draft?.key === recordKey ? draft.title : (detail?.record.title ?? '')

  async function write(operation: RecordWriteOperation, expectedVersion: string) {
    if (!detail || busy) return
    if (operation === 'title' && !draftTitle.trim()) {
      setWriteProblem('invalid')
      return
    }
    setBusy(operation)
    setWriteProblem(null)
    if (operation === 'archive') setConfirmArchive(false)
    try {
      const written =
        operation === 'title'
          ? await updateBoardRecord(boardId, recordId, {
              expected_record_version: expectedVersion,
              title: draftTitle.trim(),
            })
          : operation === 'archive'
            ? await archiveBoardRecord(boardId, recordId, expectedVersion)
            : await restoreBoardRecord(boardId, recordId, expectedVersion)
      if (operation === 'restore') {
        // The recovery GET intentionally has no editable cells. Read the active record again so
        // the panel receives fresh values and scoped CAS tokens from the canonical read path.
        try {
          const restored = await readBoardRecord(boardId, recordId)
          setResult({ key, value: { status: 'read', detail: restored } })
          setDraft({ key: recordKey, title: restored.record.title, dirty: false })
        } catch (error) {
          const kind = error instanceof BoardRecordApiRequestError ? error.kind : 'network'
          setResult({ key, value: { status: 'failed', kind } })
        }
        setConflict(null)
        return
      }
      setResult({
        key,
        value: {
          status: 'read',
          detail: {
            ...detail,
            record: written.record,
            ...(operation === 'archive' ? { editable_cells: undefined } : {}),
          },
        },
      })
      setConflict(null)
      if (operation === 'title') {
        setDraft({ key: recordKey, title: written.record.title, dirty: false })
      }
    } catch (error) {
      if (
        error instanceof BoardRecordApiRequestError &&
        error.code === 'BOARD_RECORD_VERSION_CONFLICT'
      ) {
        // Re-read the winner silently; never retry a title/lifecycle write with a guessed version.
        setConflict(null)
        setConfirmArchive(false)
        setDraft(null)
        setRetry(current => current + 1)
      } else if (error instanceof BoardRecordApiRequestError) {
        setWriteProblem(
          error.code === 'BOARD_RECORD_RESTORE_INVALID'
            ? 'restoreInvalid'
            : error.kind === 'unavailable'
              ? 'unavailable'
              : error.kind === 'invalid_request'
                ? 'invalid'
                : 'failed'
        )
      } else {
        setWriteProblem('failed')
      }
    } finally {
      setBusy(null)
    }
  }

  function reload() {
    if (busy) return
    setConfirmArchive(false)
    schema.reload()
    setRetry((value) => value + 1)
  }

  function retryConflict() {
    if (conflict?.currentVersion) void write(conflict.operation, conflict.currentVersion)
  }

  const recordActions: RecordDetailActions | undefined =
    detail && !archived
      ? {
          recordVersion: detail.record.record_version,
          draftTitle,
          canSaveTitle: Boolean(draftTitle.trim()) && draftTitle.trim() !== detail.record.title,
          busy: busy !== null,
          confirmArchive,
          conflict,
          problem: writeProblem,
          onTitleChange: (title) => {
            setDraft({ key: recordKey, title, dirty: true })
            setWriteProblem(null)
          },
          onSaveTitle: () => void write('title', detail.record.record_version),
          onRequestArchive: () => setConfirmArchive(true),
          onCancelArchive: () => setConfirmArchive(false),
          onConfirmArchive: () => void write('archive', detail.record.record_version),
          onReload: reload,
          onRetryConflict: retryConflict,
        }
      : undefined

  return (
    <main className={styles.page}>
      <div>
        <Button asChild variant="ghost" appearance="link" flush leadingIcon="navigation.back">
          <Link href={boardHref}>{t('backToBoard')}</Link>
        </Button>
      </div>
      {pending ? (
        <div role="status" className={styles.loading}>
          <span className="sr-only">{t('loadingRecord')}</span>
          <Skeleton size="lg" />
          <Skeleton size="md" />
          <Skeleton size="md" />
          <Skeleton size="md" />
        </div>
      ) : problem ? (
        <StateNotice
          kind="error"
          message={t(problem)}
          action={{ label: t('retryRecord'), onAction: reload }}
        />
      ) : detail && archived ? (
        <section className={styles.recovery} aria-label={t('recoveryTitle')}>
          <PageHeader
            title={detail.record.title}
            description={t('recordVersion', { version: detail.record.record_version })}
            actions={
              <Button
                type="button"
                size="sm"
                disabled={busy !== null}
                onClick={() => void write('restore', detail.record.record_version)}
              >
                {t('restoreRecord')}
              </Button>
            }
          />
          <Alert tone="neutral" icon="action.archive" description={t('archivedRecord')} />
          {conflict ? (
            <Alert
              tone="warning"
              icon="status.warning"
              title={
                conflict.currentVersion
                  ? t('versionConflict', { version: conflict.currentVersion })
                  : t('versionConflictUnknown')
              }
            >
              <div className={styles.buttons}>
                {conflict.currentVersion ? (
                  <Button type="button" size="sm" disabled={busy !== null} onClick={retryConflict}>
                    {t('retryWithCurrentVersion')}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="neutral"
                  disabled={busy !== null}
                  onClick={reload}
                >
                  {t('reloadRecord')}
                </Button>
              </div>
            </Alert>
          ) : null}
          {writeProblem ? (
            <Alert
              tone="danger"
              icon="status.danger"
              description={t(`writeError.${writeProblem}`)}
            />
          ) : null}
        </section>
      ) : detail && type ? (
        <RecordDetailPanel
          boardId={boardId}
          subject={{
            objectRefId: detail.object_ref_id,
            membershipId: detail.board_membership_id,
            recordId: detail.record.id,
            title: detail.record.title,
          }}
          onClose={() => router.push(boardHref)}
          schema={schema.state}
          entityTypeKey={type.entity_type.key}
          optionCatalog={optionCatalog!}
          initialMode="full"
          readOnly={!detailEditing}
          editing={detailEditing}
          showDeepLink={false}
          recordActions={recordActions}
          relationTargets={detail.relation_targets}
          mailInquirySources={detail.mail_inquiry_sources}
        />
      ) : null}
    </main>
  )
}
