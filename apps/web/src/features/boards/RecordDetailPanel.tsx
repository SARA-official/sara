'use client'

import Link from 'next/link'
import { createContext, Fragment, type ReactNode, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { boardRelationCardinalityFromConfig } from '@sara/contracts'

import ReactMarkdown from 'react-markdown'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Button,
  DrawerHeader,
  Field,
  Input,
  MobileDrawer,
  PanelCard,
  SideDrawer,
  StateNotice,
  Textarea,
} from '@/design-system'
import { PropertyRow, type PropertyActionLabels } from '@/features/tasks/panes/detail/PropertyRow'
import { BoardFieldPropertyIcon } from '@/features/tasks/panes/detail/BoardFieldPropertyValue'
import { SectionLoading } from '@/features/tasks/panes/detail/SectionStates'
import propertyStyles from '@/features/tasks/panes/detail/PropertyRow.module.css'
import { assetsAPI, type AssetListItem } from '@/lib/api/assets'
import { readBoardMembershipValues, readBoardObjectValues } from '@/lib/api/board-entity-values'
import {
  createBoardRecordComment,
  listBoardRecordAssets,
  listBoardRecordComments,
  readBoardRecord,
  searchBoardRelationTargets,
  setBoardRelationTargets,
  setBoardRecordAssetLink,
  BoardRecordApiRequestError,
  type BoardRelationTargetChoice,
  type BoardRecordAsset,
  type BoardRecordComment,
  type BoardRecordDetail,
} from '@/lib/api/board-records'

import { BoardEditableCell } from './BoardEditableCell'
import { OptionSelect } from './OptionSelect'
import { shiftDecimal } from './boardKanbanModel'
import { BoardObjectUserFieldEditor, BoardObjectUserFieldValue } from './BoardObjectUserFieldEditor'
import { BoardFieldValueDisplay } from './BoardFieldValueDisplay'
import { isBoardCellEditable } from './boardCellEditing'
import { isBoardProjectedOptionFieldType } from './boardQueryProjectionAdapter'
import { EMPTY_BOARD_FIELD_OPTION_CATALOG, type BoardFieldOptionCatalog } from './boardFieldOptions'
import {
  type RecordDetailField,
  type RecordDetailGroup,
  type RecordValuesReadState,
  readableTaskValueFields,
  recordDetailFields,
  recordDetailGroup,
} from './recordDetailModel'
import {
  type BoardPresentationColumn,
  type BoardPresentationRow,
  formatBoardCellValue,
} from './boardPresentation'
import type {
  BoardCellCommit,
  BoardCellConflictDraft,
  BoardCellEditStatus,
} from './useBoardCellEdits'
import type { BoardEntitySchemaState } from './useBoardEntitySchema'
import {
  createObjectRecordComment,
  listObjectRecordAssets,
  listObjectRecordComments,
  readObjectRecord,
  setObjectRecordAssetLink,
  searchObjectRelationTargets,
  setObjectRelationTargets,
  ObjectApiRequestError,
} from '@/lib/api/objects'
import { useBoardPropertyVisibility } from './useBoardPropertyVisibility'
import styles from './RecordDetailPanel.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/**
 * BRD-M08 — the generic, schema-driven record detail and custom-record collaboration surface.
 *
 * Opened from a Table row, List item or Kanban card with the record's `object_ref_id` (and its
 * Board membership when the row carried one). It lists the entity type's fields from the schema,
 * object-scope and Board-local apart, and fills them from the two BRD3 value reads. Every field is
 * in exactly one state — loaded, not loaded, unavailable or inaccessible — and a read that did not
 * answer shows the server's own disclosure sentences, never an empty panel.
 *
 * Tasks keep their existing detail: for a Task this panel shows readable value-backed schema fields
 * and links to the Task detail route, which stays authoritative for execution and comments.
 * Custom-record comments and Asset links use the Board-scoped Core routes. A Sheet gives the focus
 * trap, Escape and focus return; compact and full are two widths of it.
 */

/** Whether the rows render in the phone drawer (row actions open a sheet instead of a popover). */
const RecordDetailPhoneContext = createContext(false)

export interface RecordDetailSubject {
  readonly objectRefId: string
  readonly membershipId: string | null
  /** The backing record's id (for a Task: the task id), when the row carried one. */
  readonly recordId: string | null
  readonly title: string | null
}

export type RecordDetailMode = 'compact' | 'full'

/**
 * Editing in the panel (BRD-M08 Slice C), through the same write path as the table. The value reads
 * carry no tokens, so editability comes only from the row the panel was opened from: a field is
 * editable exactly when `isBoardCellEditable(row, column)` holds for that row — the server's
 * writable hint, the row's Board membership and a token for that cell — and its read answered.
 */
export interface RecordDetailEditing {
  /** Boardless custom records use their own exact object-cell token; no membership is invented. */
  readonly source?: 'object'
  /** The opened row as the table currently shows it (optimistic values and fresh tokens applied). */
  readonly row: BoardPresentationRow | null
  /** The projected columns, keyed by field id. */
  readonly columns: readonly BoardPresentationColumn[]
  readonly statusOf: (objectRefId: string, columnKey: string) => BoardCellEditStatus | null
  readonly conflictDraftOf: (
    objectRefId: string,
    columnKey: string
  ) => BoardCellConflictDraft | null
  readonly commit: (
    row: BoardPresentationRow,
    column: BoardPresentationColumn,
    change: BoardCellCommit
  ) => Promise<void>
  readonly resolveConflict: (
    row: BoardPresentationRow,
    column: BoardPresentationColumn,
    choice: 'retry' | 'discard'
  ) => Promise<void>
  readonly announcement: { readonly id: number; readonly message: string } | null
  readonly timeZone?: string
}

/** The editable column for a field on the opened row, or `null` — never inferred. */
function editableColumnFor(
  editing: RecordDetailEditing | undefined,
  fieldId: string
): BoardPresentationColumn | null {
  if (!editing?.row) return null
  const column = editing.columns.find((candidate) => candidate.key === fieldId)
  if (!column) return null
  if (editing.source === 'object') {
    const row = editing.row
    return row.recordId &&
      column.writable === true &&
      column.field?.scope === 'object' &&
      column.fieldType !== undefined &&
      row.cellTokens !== undefined &&
      Object.prototype.hasOwnProperty.call(row.cellTokens, column.key) &&
      (!isBoardProjectedOptionFieldType(column.fieldType) || column.options !== undefined)
      ? column
      : null
  }
  return isBoardCellEditable(editing.row, column) ? column : null
}

export interface RecordDetailPanelProps {
  readonly boardId: string | null
  /** `null` closes the panel. */
  readonly subject: RecordDetailSubject | null
  readonly onClose: () => void
  readonly schema: BoardEntitySchemaState
  /** The entity type the rows belong to (the query's entity type). */
  readonly entityTypeKey: string
  readonly optionCatalog?: BoardFieldOptionCatalog
  readonly initialMode?: RecordDetailMode
  /** Editing through the table's write path; absent: read-only. */
  readonly editing?: RecordDetailEditing
  /** Force a read-only detail even if a caller has a row-editing context. */
  readonly readOnly?: boolean
  /** The canonical URL is already open on the standalone detail page. */
  readonly showDeepLink?: boolean
  /** Record title/lifecycle CAS is separate from field-cell editing tokens. */
  readonly recordActions?: RecordDetailActions
  /** Source-owned action placed inside the same canonical detail panel. */
  readonly boardInclusion?: ReactNode
  readonly relationTargets?: BoardRecordDetail['relation_targets']
  readonly mailInquirySources?: BoardRecordDetail['mail_inquiry_sources']
}

export interface RecordDetailActions {
  readonly recordVersion: string
  readonly draftTitle: string
  readonly canSaveTitle: boolean
  readonly busy: boolean
  readonly confirmArchive: boolean
  readonly conflict: { readonly currentVersion: string | null } | null
  readonly problem: 'unavailable' | 'invalid' | 'restoreInvalid' | 'failed' | null
  readonly onTitleChange: (title: string) => void
  readonly onSaveTitle: () => void
  readonly onRequestArchive: () => void
  readonly onCancelArchive: () => void
  readonly onConfirmArchive: () => void
  readonly onReload: () => void
  readonly onRetryConflict: () => void
}

/** The record-detail subject of a presentation row; its title is the first text cell. */
export function recordDetailSubjectOf(
  row: BoardPresentationRow,
  titleColumnKey: string | undefined
): RecordDetailSubject {
  const title = titleColumnKey === undefined ? null : row.cells[titleColumnKey]
  return {
    objectRefId: row.object_ref_id,
    membershipId: row.membershipId ?? null,
    recordId: row.recordId ?? null,
    title: typeof title === 'string' && title.trim() ? title : null,
  }
}

/** The existing Task detail route; the Task surface keeps the open task in the query string. */
export function taskDetailHref(taskId: string): string {
  return `/tasks?task=${encodeURIComponent(taskId)}`
}

export function boardRecordDetailHref(boardId: string, recordId: string): string {
  return `/boards/${encodeURIComponent(boardId)}/records/${encodeURIComponent(recordId)}`
}

export function nativeRelationHref(target:
  | { object_type: 'task' | 'contact' | 'company'; object_id: string }
  | { object_type: 'custom_entity_record'; object_id: string; entity_type_key: string }
): string {
  if (target.object_type === 'custom_entity_record') {
    return `/objects/${encodeURIComponent(target.entity_type_key)}/${encodeURIComponent(target.object_id)}`
  }
  if (target.object_type === 'task') return taskDetailHref(target.object_id)
  return `/${target.object_type === 'contact' ? 'contacts' : 'companies'}/${encodeURIComponent(target.object_id)}`
}

/**
 * The panel's two value reads. A new record (another object or membership) starts from `loading`;
 * a re-read of the same record after a write (a `reloadToken` bump) keeps the previous answer on
 * screen while it re-fetches and swaps the new one in when it lands (stale-while-revalidate). Going
 * back to `loading` there would unmount every field row and open editor until the re-read answered —
 * dropping focus, a second editor's draft and a 409 notice, and re-announcing "Loading values…".
 * A failed revalidation keeps the previous answer too; only a failed first read shows as failed.
 */
function useRecordValues(
  boardId: string | null,
  subject: RecordDetailSubject | null,
  reloadToken: number
): { readonly object: RecordValuesReadState; readonly membership: RecordValuesReadState } {
  const [object, setObject] = useState<RecordValuesReadState>({ status: 'loading' })
  const [membership, setMembership] = useState<RecordValuesReadState>({ status: 'loading' })
  const objectRefId = subject?.objectRefId ?? null
  const membershipId = subject?.membershipId ?? null
  const objectKey = useRef<string | null>(null)
  const membershipKey = useRef<string | null>(null)

  useEffect(() => {
    if (objectRefId === null) return
    const revalidating = objectKey.current === objectRefId
    objectKey.current = objectRefId
    const controller = new AbortController()
    if (!revalidating) setObject({ status: 'loading' })
    readBoardObjectValues(objectRefId, { signal: controller.signal })
      .then((read) => {
        if (!controller.signal.aborted) setObject({ status: 'read', read })
      })
      .catch(() => {
        if (!controller.signal.aborted && !revalidating) setObject({ status: 'failed' })
      })
    return () => controller.abort()
    // `reloadToken` re-reads after a settled write.
  }, [objectRefId, reloadToken])

  useEffect(() => {
    if (objectRefId === null) return
    if (membershipId === null || boardId === null) {
      membershipKey.current = null
      setMembership({ status: 'no_membership' })
      return
    }
    const key = `${boardId}|${membershipId}`
    const revalidating = membershipKey.current === key
    membershipKey.current = key
    const controller = new AbortController()
    if (!revalidating) setMembership({ status: 'loading' })
    readBoardMembershipValues(boardId, membershipId, { signal: controller.signal })
      .then((read) => {
        if (!controller.signal.aborted) setMembership({ status: 'read', read })
      })
      .catch(() => {
        if (!controller.signal.aborted && !revalidating) setMembership({ status: 'failed' })
      })
    return () => controller.abort()
  }, [boardId, membershipId, objectRefId, reloadToken])

  // Closing forgets the record, so reopening it starts from `loading` again.
  useEffect(() => {
    if (objectRefId === null) {
      objectKey.current = null
      membershipKey.current = null
    }
  }, [objectRefId])

  return { object, membership }
}

export function RecordDetailPanel({
  boardId,
  subject,
  onClose,
  schema,
  entityTypeKey,
  optionCatalog = EMPTY_BOARD_FIELD_OPTION_CATALOG,
  initialMode = 'compact',
  editing,
  readOnly = false,
  showDeepLink = true,
  recordActions,
  boardInclusion,
  relationTargets,
  mailInquirySources,
}: RecordDetailPanelProps) {
  const t = useTranslations('boards.detail')
  const navigation = useTranslations('navigation')
  const locale = useLocale()
  // The drawer width is one of the SideDrawer stops, kept here like the mail composer keeps its own.
  // The compact/full buttons move between the standard and the wide stop; the mode follows the stop.
  const [stop, setStop] = useState<string | undefined>(initialMode === 'full' ? 'wide' : undefined)
  const mode: RecordDetailMode = stop === undefined || stop === 'standard' ? 'compact' : 'full'
  const setMode = (next: RecordDetailMode) => setStop(next === 'full' ? 'wide' : 'standard')
  const [reloadToken, setReloadToken] = useState(0)
  const values = useRecordValues(boardId, subject, reloadToken)
  const propertyVisibility = useBoardPropertyVisibility(boardId)
  // A settled write re-reads the panel's values; the row already shows the write's answer.
  const panelEditing = useMemo<RecordDetailEditing | undefined>(
    () =>
      editing && !readOnly
        ? {
            ...editing,
            commit: async (row, column, change) => {
              await editing.commit(row, column, change)
              setReloadToken((token) => token + 1)
            },
            resolveConflict: async (row, column, choice) => {
              await editing.resolveConflict(row, column, choice)
              setReloadToken((token) => token + 1)
            },
          }
        : undefined,
    [editing, readOnly]
  )
  // The element that opened the panel (the row's or card's "Open" action). The panel is opened
  // programmatically, without a Sheet trigger, so focus is returned to it explicitly on close.
  const opener = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)
  if (subject === null) {
    // Kept until the next opening: the close handler runs after this render.
    wasOpen.current = false
  } else if (!wasOpen.current && typeof document !== 'undefined') {
    wasOpen.current = true
    opener.current =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null
  }

  const schemaData =
    schema.status === 'read' &&
    schema.read.read_state === 'loaded' &&
    schema.read.data.storage_present
      ? schema.read.data
      : null

  const groups = useMemo<readonly RecordDetailGroup[]>(() => {
    if (!schemaData) return []
    const fieldsFor = (scope: 'object' | 'board_membership') => {
      const fields = recordDetailFields(schemaData, entityTypeKey, scope, boardId)
      return entityTypeKey === 'task' ? readableTaskValueFields(fields) : fields
    }
    return [
      recordDetailGroup('object', fieldsFor('object'), values.object),
      recordDetailGroup('board_membership', fieldsFor('board_membership'), values.membership),
    ]
  }, [boardId, entityTypeKey, schemaData, values.membership, values.object])
  // The record's title lives on the record itself (the card and the drawer heading show it); the
  // object value read does not carry it. The title field therefore shows that title, never "empty".
  const titleFieldId =
    schemaData?.entity_types.find((entry) => entry.entity_type.key === entityTypeKey)?.entity_type
      .title_field_id ?? null
  const subjectTitle = subject?.title?.trim() ? subject.title : null
  const titledGroups = groups.map((group) => ({
    ...group,
    fields: group.fields.map((entry) =>
      entry.field.id === titleFieldId &&
      subjectTitle !== null &&
      entry.state === 'loaded' &&
      !entry.value?.text?.trim()
        ? { ...entry, value: { ...(entry.value ?? {}), text: subjectTitle } }
        : entry
    ),
  }))
  const shownGroups = titledGroups.map((group) => ({
    ...group,
    fields: group.fields.filter((entry) => !propertyVisibility.hidden.has(entry.field.id)),
  }))
  const hiddenGroups = titledGroups
    .map((group) => ({
      ...group,
      fields: group.fields.filter((entry) => propertyVisibility.hidden.has(entry.field.id)),
    }))
    .filter((group) => group.fields.length > 0)
  const hiddenCount = hiddenGroups.reduce((count, group) => count + group.fields.length, 0)

  const isTask = entityTypeKey === 'task'
  const isCustom = schemaData?.entity_types.some(
    (entry) => entry.entity_type.key === entityTypeKey && entry.entity_type.entity_kind === 'custom'
  )
  const relationKey = subject?.recordId ? `${boardId}|${subject.recordId}` : null
  const historyKey =
    isCustom && subject?.recordId ? `${boardId ?? 'object'}|${subject.recordId}` : null
  const historyAbort = useRef<AbortController | null>(null)
  const [history, setHistory] = useState<{
    key: string
    status: 'loading' | 'loaded' | 'failed'
    entries: NonNullable<BoardRecordDetail['history']>['entries']
    nextCursor: string | null
  } | null>(null)
  useEffect(() => () => historyAbort.current?.abort(), [historyKey])
  const visibleHistory = history?.key === historyKey ? history : null
  const loadHistory = (cursor: string | null = null) => {
    if (!historyKey || !subject?.recordId) return
    historyAbort.current?.abort()
    const controller = new AbortController()
    historyAbort.current = controller
    setHistory((previous) => ({
      key: historyKey,
      status: 'loading',
      entries: cursor && previous?.key === historyKey ? previous.entries : [],
      nextCursor: cursor && previous?.key === historyKey ? previous.nextCursor : null,
    }))
    void (
      boardId === null
        ? readObjectRecord(subject.recordId, {
            includeHistory: true,
            historyCursor: cursor ?? undefined,
            signal: controller.signal,
          })
        : readBoardRecord(boardId, subject.recordId, {
            includeHistory: true,
            historyCursor: cursor ?? undefined,
            signal: controller.signal,
          })
    )
      .then((detail) => {
        if (controller.signal.aborted) return
        const page = detail.history!
        setHistory((previous) => ({
          key: historyKey,
          status: 'loaded',
          entries:
            cursor && previous?.key === historyKey
              ? [...previous.entries, ...page.entries]
              : page.entries,
          nextCursor: page.next_cursor,
        }))
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setHistory((previous) => ({
            key: historyKey,
            status: 'failed',
            entries: cursor && previous?.key === historyKey ? previous.entries : [],
            nextCursor: cursor,
          }))
      })
  }
  const [relationRead, setRelationRead] = useState<{
    key: string
    targets: BoardRecordDetail['relation_targets']
    mailInquirySources?: BoardRecordDetail['mail_inquiry_sources']
  } | null>(null)
  useEffect(() => {
    if (!isCustom || relationKey === null || relationTargets !== undefined || !subject?.recordId)
      return
    const controller = new AbortController()
    const relationRequest =
      boardId === null
        ? readObjectRecord(subject.recordId, { signal: controller.signal })
        : readBoardRecord(boardId, subject.recordId, { signal: controller.signal })
    void relationRequest
      .then((detail) => {
        if (!controller.signal.aborted)
          setRelationRead({
            key: relationKey,
            targets: detail.relation_targets,
            mailInquirySources: detail.mail_inquiry_sources,
          })
      })
      .catch(() => {
        if (!controller.signal.aborted) setRelationRead(null)
      })
    return () => controller.abort()
  }, [boardId, isCustom, relationKey, relationTargets, subject?.recordId])
  const visibleRelationTargets =
    relationTargets ?? (relationRead?.key === relationKey ? relationRead.targets : undefined)
  const visibleMailInquirySources =
    mailInquirySources ?? (relationRead?.key === relationKey ? relationRead.mailInquirySources : undefined)
  const title = subject?.title?.trim() ? subject.title : t('untitled')

  // Escape reaches both the phone drawer's own listener and this one; the panel closes once.
  const closed = useRef(false)
  if (subject === null) closed.current = false
  // Closing returns focus to the element that opened the drawer, on desktop and phone alike.
  const closePanel = () => {
    if (closed.current) return
    closed.current = true
    onClose()
    const target = opener.current
    if (target) requestAnimationFrame(() => (target.isConnected ? target.focus() : undefined))
  }
  const closePanelRef = useRef(closePanel)
  closePanelRef.current = closePanel
  const isOpen = subject !== null
  useEffect(() => {
    if (!isOpen) return
    // The drawer is not modal, so Escape is handled here. A nested layer (menu, popover) that took the
    // key has already prevented it, and Escape inside an open field editor cancels that edit only.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('[data-board-cell-editor]')) return
      closePanelRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen])

  // The header band (v7 drawer): the one way to the full page, the view toggle and close, all quiet
  // toolbar buttons. On desktop the toggle widens the drawer (and shows field descriptions); on the
  // phone the drawer handle sets the size, so the toggle there only shows the field descriptions.
  const fullPageHref =
    subject?.recordId && isTask
      ? taskDetailHref(subject.recordId)
      : subject?.recordId && isCustom && showDeepLink
        ? boardId === null
          ? `/objects/${encodeURIComponent(entityTypeKey)}/${encodeURIComponent(subject.recordId)}`
          : boardRecordDetailHref(boardId, subject.recordId)
        : null
  const openLabel = isTask ? t('openTask') : t('openRecord')
  const viewToggle = (phone: boolean) => {
    const label = phone
      ? t(mode === 'full' ? 'hideDescriptions' : 'showDescriptions')
      : t(mode === 'full' ? 'compactMode' : 'fullMode')
    return (
      <Button
        type="button"
        variant="ghost"
        size={phone ? 'lg' : undefined}
        appearance={phone ? undefined : 'toolbar'}
        iconOnly
        icon={phone ? 'status.info' : mode === 'full' ? 'action.restoreSize' : 'action.maximize'}
        aria-label={label}
        title={label}
        aria-pressed={mode === 'full'}
        onClick={() => setMode(mode === 'full' ? 'compact' : 'full')}
      />
    )
  }
  const headerActions = subject ? (
    <div className={styles.headerActions}>
      {fullPageHref ? (
        <Button asChild variant="ghost" appearance="toolbar" leadingIcon="navigation.external">
          <Link href={fullPageHref}>{openLabel}</Link>
        </Button>
      ) : null}
      {viewToggle(false)}
      <Button
        type="button"
        variant="ghost"
        appearance="toolbar"
        iconOnly
        icon="action.close"
        aria-label={t('close')}
        title={t('close')}
        onClick={closePanel}
      />
    </div>
  ) : null

  const renderContent = (flush: boolean) => subject ? (
    <RecordDetailPhoneContext.Provider value={flush}>
    <div className={styles.root}>
          <div className={flush ? styles.bodyFlush : styles.body}>
            {!flush ? <h2 className={styles.title} data-record-detail-mode={mode}>{title}</h2> : null}
            {panelEditing ? (
              // One live region for the panel's write answers; it takes room only while it speaks.
              <p className={panelEditing.announcement ? styles.note : styles.srOnly} role="status" aria-live="polite">
                {panelEditing.announcement ? (
                  <span key={panelEditing.announcement.id}>
                    {panelEditing.announcement.message}
                  </span>
                ) : null}
              </p>
            ) : null}
            {isTask ? <p className={styles.note}>{t('taskNote')}</p> : null}
            {boardInclusion}
            {renderFields()}
            {isCustom && recordActions ? (
              <PanelCard
                as="h3"
                title={t('recordActions')}
                aside={t('recordVersion', { version: recordActions.recordVersion })}
                aria-label={t('recordActions')}
              >
                <Field label={t('recordTitle')}>
                  <Input
                    size="sm"
                    id="board-record-title"
                    value={recordActions.draftTitle}
                    maxLength={200}
                    disabled={recordActions.busy}
                    onChange={(event) => recordActions.onTitleChange(event.target.value)}
                  />
                </Field>
                <div className={styles.buttons}>
                  <Button
                    type="button"
                    size="sm"
                    disabled={recordActions.busy || !recordActions.canSaveTitle}
                    onClick={recordActions.onSaveTitle}
                  >
                    {t('saveTitle')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={recordActions.busy}
                    onClick={recordActions.onRequestArchive}
                  >
                    {t('archiveRecord')}
                  </Button>
                </div>
                {recordActions.confirmArchive ? (
                  <Alert tone="danger" role="group" icon="action.archive" title={t('archiveConfirm')}>
                    <div className={styles.buttons}>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        disabled={recordActions.busy}
                        onClick={recordActions.onConfirmArchive}
                      >
                        {t('confirmArchive')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={recordActions.busy}
                        onClick={recordActions.onCancelArchive}
                      >
                        {t('cancelArchive')}
                      </Button>
                    </div>
                  </Alert>
                ) : null}
                {recordActions.conflict ? (
                  <Alert
                    tone="warning"
                    icon="status.warning"
                    title={
                      recordActions.conflict.currentVersion
                        ? t('versionConflict', { version: recordActions.conflict.currentVersion })
                        : t('versionConflictUnknown')
                    }
                  >
                    <div className={styles.buttons}>
                      {recordActions.conflict.currentVersion ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={recordActions.busy}
                          onClick={recordActions.onRetryConflict}
                        >
                          {t('retryWithCurrentVersion')}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={recordActions.busy}
                        onClick={recordActions.onReload}
                      >
                        {t('reloadRecord')}
                      </Button>
                    </div>
                  </Alert>
                ) : null}
                {recordActions.problem ? (
                  <Alert tone="danger" density="compact" icon="status.danger" description={t(`writeError.${recordActions.problem}`)} />
                ) : null}
              </PanelCard>
            ) : null}

            {historyKey ? (
              <Accordion
                key={historyKey}
                type="single"
                collapsible
                variant="card"
                onValueChange={(open) => {
                  if (open) loadHistory()
                }}
              >
                <AccordionItem value="history">
                <AccordionTrigger>{t('history.title')}</AccordionTrigger>
                <AccordionContent contentClassName={styles.stack}>
                  {visibleHistory?.entries.length ? (
                    <ol className={styles.entries}>
                      {visibleHistory.entries.map((entry) => {
                        const kind = t(`history.kind.${entry.kind}`)
                        return (
                          <li key={entry.id}>
                            <p>
                              {entry.field_label
                                ? t('history.field', { kind, field: entry.field_label })
                                : kind}
                            </p>
                            <p className={styles.note}>
                              {t(`history.actor.${entry.actor}`)} ·{' '}
                              <time dateTime={entry.occurred_at}>
                                {formatDisplayStamp(locale, entry.occurred_at, undefined, { style: STAMP.full, plain: true })}
                              </time>
                            </p>
                          </li>
                        )
                      })}
                    </ol>
                  ) : null}
                  {visibleHistory?.status === 'loading' ? (
                    <SectionLoading label={t('history.loading')} />
                  ) : null}
                  {visibleHistory?.status === 'loaded' && visibleHistory.entries.length === 0 ? (
                    <p className={styles.note}>{t('history.empty')}</p>
                  ) : null}
                  {visibleHistory?.status === 'failed' ? (
                    <StateNotice
                      kind="error"
                      message={t('history.failed')}
                      action={{
                        label: t('history.retry'),
                        onAction: () => loadHistory(visibleHistory.nextCursor),
                      }}
                    />
                  ) : null}
                  {visibleHistory?.status === 'loaded' && visibleHistory.nextCursor ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => loadHistory(visibleHistory.nextCursor)}
                    >
                      {t('history.more')}
                    </Button>
                  ) : null}
                </AccordionContent>
                </AccordionItem>
              </Accordion>
            ) : null}

            {isCustom && subject.recordId ? (
              <RecordDetailCollaboration
                boardId={boardId}
                recordId={subject.recordId}
              />
            ) : null}

          </div>
    </div>
    </RecordDetailPhoneContext.Provider>
  ) : null
  const content = renderContent(false)

  // Phone: the canonical bottom drawer (above the phone footer, below the top bar and its safe
  // area), resizable by the shared handle. Its header band carries the same actions as on desktop.
  const phoneDrawer = (
    <MobileDrawer
      open={subject !== null}
      onOpenChange={(open) => {
        if (!open) closePanel()
      }}
      title={title}
      resizeLabel={t('resizeSheet')}
      pointLabels={{
        compact: navigation('chatFooter.sizeCompact'),
        half: navigation('chatFooter.sizeHalf'),
        full: navigation('chatFooter.sizeFull'),
      }}
      onEscapeKeyDown={(event) => {
        // Escape inside an open field editor cancels that edit; it must not close the panel.
        // The open editor is marked by BoardEditableCell (`data-board-cell-editor`), which covers
        // its inputs and its focusable wrapper (reached by clicking an option label).
        const target = event.target
        if (target instanceof HTMLElement && target.closest('[data-board-cell-editor]')) {
          event.preventDefault()
        }
      }}
      edgeToEdge
      header={
        <DrawerHeader
          title={<span data-record-detail-mode={mode} title={title}>{title}</span>}
          closeLabel={t('close')}
          onClose={closePanel}
          actions={
            <>
              {fullPageHref ? (
                <Button asChild variant="ghost" size="lg" iconOnly icon="navigation.external" aria-label={openLabel} title={openLabel}>
                  <Link href={fullPageHref} />
                </Button>
              ) : null}
              {viewToggle(true)}
            </>
          }
        />
      }
    >
      <div className={styles.phoneScroll} data-sara-scroll="">
        {renderContent(true)}
      </div>
    </MobileDrawer>
  )

  return (
    <SideDrawer
      open={subject !== null}
      onOpenChange={(open) => {
        if (!open) closePanel()
      }}
      label={title}
      handleLabel={t('resizeHandle')}
      stopLabels={{ standard: t('stop.standard'), wide: t('stop.wide'), full: t('stop.full') }}
      stop={stop}
      onStopChange={setStop}
      title={<span data-record-detail-mode={mode} />}
      minimizedTitle={title}
      mode="overlay"
      onMinimize={closePanel}
      actions={headerActions}
      phone={phoneDrawer}
      phoneBreakpoint={760}
    >
      {content}
    </SideDrawer>
  )

  function renderFields() {
    if (!subject) return null
    return (
      <div key="record-fields" className={`${propertyStyles.list} ${styles.fieldList}`}>
            {schema.status === 'idle' || schema.status === 'loading' ? (
              null
            ) : schema.status === 'failed' ? (
              <Alert tone="danger" density="compact" icon="status.danger" description={t('schemaFailed')} />
            ) : schemaData === null ? (
              <div className={styles.disclosure}>
                {schema.read.disclosure_lines.map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </div>
            ) : boardId !== null && !propertyVisibility.ready ? propertyVisibility.error ? (
              <p className={styles.note} role="status">
                {t('preferenceUnavailable')}
              </p>
            ) : null : (
              <>
                {propertyVisibility.error ? (
                  <Alert tone="danger" density="compact" icon="status.danger" description={t('preferenceFailed')} />
                ) : null}
                {shownGroups
                  .filter(
                    (group) => !isTask || group.state === 'loading' || group.fields.length > 0
                  )
                  .filter(
                    (group) =>
                      group.fields.length > 0 ||
                      (group.scope === 'object' && Boolean(visibleMailInquirySources?.length)) ||
                      groups.every((entry) => entry.fields.length === 0)
                  )
                  .map((group) => (
                    <RecordDetailSection
                      key={group.scope}
                      group={group}
                      mode={mode}
                      optionCatalog={optionCatalog}
                      editing={panelEditing}
                      visibility={
                        boardId === null
                          ? undefined
                          : {
                              visible: true,
                              saving: propertyVisibility.saving,
                              setVisible: propertyVisibility.setVisible,
                            }
                      }
                      relationTargets={visibleRelationTargets}
                      mailInquirySources={group.scope === 'object' ? visibleMailInquirySources : undefined}
                      relationEditor={
                        isCustom && !readOnly && subject.recordId
                          ? {
                              boardId,
                              recordId: subject.recordId,
                              onDetail: (detail) =>
                                setRelationRead({
                                  key: `${boardId}|${subject.recordId}`,
                                  targets: detail.relation_targets,
                                  mailInquirySources: detail.mail_inquiry_sources,
                                }),
                            }
                          : undefined
                      }
                    />
                  ))}
                {hiddenCount > 0 ? (
                  <Accordion type="single" collapsible variant="plain">
                    <AccordionItem value="more">
                    <AccordionTrigger>{t('moreProperties', { count: hiddenCount })}</AccordionTrigger>
                    <AccordionContent keepMounted contentClassName={styles.hiddenGroups}>
                      {hiddenGroups.map((group) => (
                        <RecordDetailSection
                          key={group.scope}
                          group={group}
                          mode={mode}
                          optionCatalog={optionCatalog}
                          editing={panelEditing}
                          relationTargets={visibleRelationTargets}
                          relationEditor={
                            isCustom && !readOnly && subject.recordId
                              ? {
                                  boardId,
                                  recordId: subject.recordId,
                                  onDetail: (detail) =>
                                    setRelationRead({
                                      key: `${boardId}|${subject.recordId}`,
                                      targets: detail.relation_targets,
                                      mailInquirySources: detail.mail_inquiry_sources,
                                    }),
                                }
                              : undefined
                          }
                          visibility={
                            boardId === null
                              ? undefined
                              : {
                                  visible: false,
                                  saving: propertyVisibility.saving,
                                  setVisible: propertyVisibility.setVisible,
                                }
                          }
                        />
                      ))}
                    </AccordionContent>
                    </AccordionItem>
                  </Accordion>
                ) : null}
              </>
            )}
      </div>
    )
  }
}

type CollaborationRead<T> = {
  readonly key: string
  readonly status: 'loading' | 'loaded' | 'failed'
  readonly items: readonly T[]
}

function RecordDetailCollaboration({
  boardId,
  recordId,
}: {
  readonly boardId: string | null
  readonly recordId: string
}) {
  const t = useTranslations('boards.detail')
  const locale = useLocale()
  const key = `${boardId}|${recordId}`
  const [reloadToken, setReloadToken] = useState(0)
  const [comments, setComments] = useState<CollaborationRead<BoardRecordComment> | null>(null)
  const [assets, setAssets] = useState<CollaborationRead<BoardRecordAsset> | null>(null)
  const [availableAssets, setAvailableAssets] = useState<{
    readonly status: 'loading' | 'loaded' | 'failed'
    readonly items: readonly AssetListItem[]
  }>({ status: 'loading', items: [] })
  const [draft, setDraft] = useState('')
  const [selectedAssetId, setSelectedAssetId] = useState('')
  const [commentBusy, setCommentBusy] = useState(false)
  const [assetBusyId, setAssetBusyId] = useState<string | null>(null)
  const [commentError, setCommentError] = useState(false)
  const [assetError, setAssetError] = useState(false)

  useEffect(() => {
    let cancelled = false
    setComments({ key, status: 'loading', items: [] })
    setAssets({ key, status: 'loading', items: [] })
    const commentsRequest =
      boardId === null
        ? listObjectRecordComments(recordId)
        : listBoardRecordComments(boardId, recordId)
    void commentsRequest
      .then((items) => {
        if (!cancelled) setComments({ key, status: 'loaded', items })
      })
      .catch(() => {
        if (!cancelled) setComments({ key, status: 'failed', items: [] })
      })
    const assetsRequest =
      boardId === null ? listObjectRecordAssets(recordId) : listBoardRecordAssets(boardId, recordId)
    void assetsRequest
      .then(({ assets: items }) => {
        if (!cancelled) setAssets({ key, status: 'loaded', items })
      })
      .catch(() => {
        if (!cancelled) setAssets({ key, status: 'failed', items: [] })
      })
    return () => {
      cancelled = true
    }
  }, [boardId, key, recordId, reloadToken])

  useEffect(() => {
    let cancelled = false
    setAvailableAssets({ status: 'loading', items: [] })
    assetsAPI
      .listAssets({ limit: 100 })
      .then(({ items }) => {
        if (!cancelled) setAvailableAssets({ status: 'loaded', items })
      })
      .catch(() => {
        if (!cancelled) setAvailableAssets({ status: 'failed', items: [] })
      })
    return () => {
      cancelled = true
    }
  }, [boardId])

  const visibleComments = comments?.key === key ? comments : null
  const visibleAssets = assets?.key === key ? assets : null
  const linkedIds = new Set(visibleAssets?.items.map((asset) => asset.id) ?? [])
  const linkableAssets = availableAssets.items.filter((asset) => !linkedIds.has(asset.id))

  const postComment = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const body = draft.trim()
    if (!body || commentBusy) return
    setCommentBusy(true)
    setCommentError(false)
    try {
      const comment =
        boardId === null
          ? await createObjectRecordComment(recordId, body)
          : await createBoardRecordComment(boardId, recordId, { body })
      setComments((previous) =>
        previous?.key === key
          ? { key, status: 'loaded', items: [...previous.items, comment] }
          : { key, status: 'loaded', items: [comment] }
      )
      setDraft('')
    } catch {
      setCommentError(true)
    } finally {
      setCommentBusy(false)
    }
  }

  const changeAssetLink = async (assetId: string, operation: 'link' | 'unlink') => {
    if (assetBusyId !== null) return
    setAssetBusyId(assetId)
    setAssetError(false)
    try {
      if (boardId === null)
        await setObjectRecordAssetLink(recordId, { asset_id: assetId, operation })
      else await setBoardRecordAssetLink(boardId, recordId, { asset_id: assetId, operation })
      setReloadToken((value) => value + 1)
      if (operation === 'link') setSelectedAssetId('')
    } catch {
      setAssetError(true)
    } finally {
      setAssetBusyId(null)
    }
  }

  return (
    <div className={styles.collab}>
      <PanelCard as="h3" title={t('comments.title')} aria-label={t('comments.title')}>
        {visibleComments?.status === 'loading' || visibleComments === null ? (
          <SectionLoading label={t('comments.loading')} />
        ) : visibleComments.status === 'failed' ? (
          <StateNotice
            kind="error"
            message={t('comments.failed')}
            action={{
              label: t('comments.retry'),
              onAction: () => setReloadToken((value) => value + 1),
            }}
          />
        ) : visibleComments.items.length === 0 ? (
          <p className={styles.note}>{t('comments.empty')}</p>
        ) : (
          <ol className={styles.entries}>
            {visibleComments.items.map((comment) => (
              <li key={comment.id}>
                <p className={styles.entryTitle}>{comment.author_label}</p>
                <p className={styles.entryBody}>{comment.body}</p>
                {comment.mentions.length ? (
                  <p className={styles.note}>
                    {t('comments.mentions')}:{' '}
                    {comment.mentions.map((mention) => mention.label).join(', ')}
                  </p>
                ) : null}
                <time className={styles.note} dateTime={comment.created_at}>
                  {formatDisplayStamp(locale, comment.created_at, undefined, { style: STAMP.full, plain: true })}
                </time>
              </li>
            ))}
          </ol>
        )}
        <form className={styles.stack} onSubmit={(event) => void postComment(event)}>
          <Field label={t('comments.addLabel')}>
            <Textarea
              id={`board-record-comment-${recordId}`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t('comments.placeholder')}
              rows={3}
              disabled={commentBusy}
            />
          </Field>
          <div>
            <Button type="submit" size="sm" loading={commentBusy} disabled={!draft.trim()}>
              {t('comments.post')}
            </Button>
          </div>
          {commentError ? (
            <Alert tone="danger" density="compact" icon="status.danger" description={t('comments.postFailed')} />
          ) : null}
        </form>
      </PanelCard>

      <PanelCard as="h3" title={t('assets.title')} aria-label={t('assets.title')}>
        {visibleAssets?.status === 'loading' || visibleAssets === null ? (
          <SectionLoading label={t('assets.loading')} />
        ) : visibleAssets.status === 'failed' ? (
          <StateNotice
            kind="error"
            message={t('assets.failed')}
            action={{
              label: t('assets.retry'),
              onAction: () => setReloadToken((value) => value + 1),
            }}
          />
        ) : visibleAssets.items.length === 0 ? (
          <p className={styles.note}>{t('assets.empty')}</p>
        ) : (
          <ul className={styles.entries}>
            {visibleAssets.items.map((asset) => (
              <li key={asset.id} className={styles.entryRow}>
                <span>{asset.title?.trim() || asset.original_filename}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  loading={assetBusyId === asset.id}
                  disabled={assetBusyId !== null}
                  onClick={() => void changeAssetLink(asset.id, 'unlink')}
                >
                  {t('assets.unlink')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className={styles.stack}>
          <OptionSelect
            id={`board-record-asset-${recordId}`}
            label={t('assets.choose')}
            value={selectedAssetId}
            onChange={setSelectedAssetId}
            disabled={availableAssets.status !== 'loaded' || assetBusyId !== null}
            options={[
              {
                value: '',
                label:
                  availableAssets.status === 'loading'
                    ? t('assets.loadingChoices')
                    : availableAssets.status === 'failed'
                      ? t('assets.choicesFailed')
                      : linkableAssets.length === 0
                        ? t('assets.noChoices')
                        : t('assets.choosePlaceholder'),
              },
              ...linkableAssets.map((asset) => ({
                value: asset.id,
                label: asset.title?.trim() || asset.original_filename,
              })),
            ]}
          />
          <div>
          <Button
            type="button"
            size="sm"
            loading={selectedAssetId !== '' && assetBusyId === selectedAssetId}
            disabled={
              !selectedAssetId || assetBusyId !== null || visibleAssets?.status !== 'loaded'
            }
            onClick={() => void changeAssetLink(selectedAssetId, 'link')}
          >
            {t('assets.link')}
          </Button>
          </div>
          {availableAssets.status === 'failed' || assetError ? (
            <Alert tone="danger" density="compact" icon="status.danger" description={assetError ? t('assets.updateFailed') : t('assets.choicesFailed')} />
          ) : null}
        </div>
      </PanelCard>
    </div>
  )
}

interface RecordDetailVisibilityAction {
  readonly visible: boolean
  readonly saving: boolean
  readonly setVisible: (fieldId: string, visible: boolean) => Promise<void>
}

function RecordDetailSection({
  group,
  mode,
  optionCatalog,
  editing,
  relationTargets,
  mailInquirySources,
  relationEditor,
  visibility,
}: {
  readonly group: RecordDetailGroup
  readonly mode: RecordDetailMode
  readonly optionCatalog: BoardFieldOptionCatalog
  readonly editing: RecordDetailEditing | undefined
  readonly relationTargets: BoardRecordDetail['relation_targets']
  readonly mailInquirySources?: BoardRecordDetail['mail_inquiry_sources']
  readonly relationEditor:
    | {
        readonly boardId: string | null
        readonly recordId: string
        readonly onDetail: (detail: Pick<BoardRecordDetail, 'relation_targets' | 'mail_inquiry_sources'>) => void
      }
    | undefined
  readonly visibility: RecordDetailVisibilityAction | undefined
}) {
  const t = useTranslations('boards.detail')
  const locale = useLocale()
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className={styles.group} data-record-group={group.scope}>
      <h3 id={headingId} className={styles.groupTitle}>
        {t(`group.${group.scope}`)}
      </h3>
      {group.disclosureLines.length > 0 ? (
        <div className={styles.disclosure}>
          {group.disclosureLines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : group.localReason ? (
        <p className={styles.disclosure}>{t(`localReason.${group.localReason}`)}</p>
      ) : null}
      {group.state !== 'loading' && group.fields.length === 0 ? (
        <p className={styles.note}>{t('noFields')}</p>
      ) : null}
      {group.fields.length > 0 || mailInquirySources?.length ? (
        <dl className={propertyStyles.rows}>
          {mailInquirySources?.map((source, index) => (
            <Fragment key={`${source.href}:${index}`}>
              <RecordPropertyRow propertyId={`mail-source:${index}`} label={t('sourceMail')} fieldType="email">
                <Link href={source.href} className={styles.link}>{source.label}</Link>
              </RecordPropertyRow>
              <RecordPropertyRow propertyId={`mail-confidence:${index}`} label={t('jevConfidence')} fieldType="number">
                {source.jev_confidence === null ? (
                  <span className={styles.empty}>{t('state.unavailable')}</span>
                ) : (
                  new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 4 }).format(
                    source.jev_confidence
                  )
                )}
              </RecordPropertyRow>
            </Fragment>
          ))}
          {group.fields.map((entry) => (
            <RecordDetailFieldRow
              key={entry.field.id}
              entry={entry}
              mode={mode}
              optionCatalog={optionCatalog}
              editing={editing}
              relationTargets={relationTargets}
              relationEditor={relationEditor}
              visibility={visibility}
            />
          ))}
        </dl>
      ) : null}
    </section>
  )
}

/**
 * One property row of the record drawer: the task drawer's own row (label left with the field-type
 * icon, value right). Hiding or showing the field is a row action behind the label (popover on
 * desktop, sheet on the phone), never a loose icon in the value.
 */
function RecordPropertyRow({
  propertyId,
  label,
  fieldType,
  visibility,
  attributes,
  description,
  children,
}: {
  readonly propertyId: string
  readonly label: string
  readonly fieldType: RecordDetailField['field']['field_type']
  readonly visibility?: RecordDetailVisibilityAction
  readonly attributes?: Record<`data-${string}`, string>
  readonly description?: string | null
  readonly children: ReactNode
}) {
  const t = useTranslations('boards.detail')
  const actions = useTranslations('tasks.detail.boardProperties.labelActions')
  const phone = useContext(RecordDetailPhoneContext)
  const visibilityLabel = visibility
    ? t(visibility.visible ? 'hideProperty' : 'showProperty', { name: label })
    : ''
  const labels: PropertyActionLabels = {
    rename: actions('rename'),
    edit: actions('edit'),
    visibility: visibilityLabel,
    duplicate: actions('duplicate'),
    delete: actions('delete'),
    reorder: actions('reorder'),
    close: actions('close'),
    grabber: actions('grabber'),
  }
  return (
    <PropertyRow
      propertyId={propertyId}
      label={label}
      icon={<BoardFieldPropertyIcon fieldType={fieldType} />}
      mobile={phone}
      hidden={visibility ? !visibility.visible : undefined}
      saving={visibility?.saving}
      {...(visibility
        ? {
            labelActions: ['visibility'] as const,
            labelActionLabels: labels,
            onLabelAction: () => void visibility.setVisible(propertyId, !visibility.visible),
          }
        : {})}
    >
      <div className={styles.value} {...attributes}>
        {children}
        {description ? <small className={styles.description}>{description}</small> : null}
      </div>
    </PropertyRow>
  )
}

function isLongTextField(fieldType: string, config: Record<string, unknown> | undefined): boolean {
  return (fieldType === 'text' && config?.format !== 'phone') || fieldType === 'rich_text'
}

/**
 * A long text value as Markdown (react-markdown, no raw HTML), clamped to about six lines with a
 * toggle. The full text is one click away and is never cut. `wrap` lets the editable cell place the
 * clamped text inside its own button while the toggle stays outside it.
 */
function RecordLongText({
  text,
  wrap,
}: {
  readonly text: string
  readonly wrap?: (body: ReactNode) => ReactNode
}) {
  const t = useTranslations('boards.detail')
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
  const bodyRef = useRef<HTMLElement>(null)
  // A button may hold phrasing content only, so inside the editable cell the body is a span.
  const Tag = wrap ? 'span' : 'div'
  useLayoutEffect(() => {
    const node = bodyRef.current
    if (!node) return
    const measure = () => {
      // Only a clamped body can tell: once expanded the toggle stays as it was.
      if (!expanded) setOverflowing(node.scrollHeight > node.clientHeight + 1)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])
  const body = (
    <Tag ref={bodyRef as never} className={expanded ? styles.longText : `${styles.longText} ${styles.clamped}`}>
      <ReactMarkdown skipHtml>{text}</ReactMarkdown>
    </Tag>
  )
  return (
    <>
      {wrap ? wrap(body) : body}
      {overflowing || expanded ? (
        <span className={styles.more}>
          <Button type="button" variant="ghost" appearance="link" flush size="xs" leadingIcon={expanded ? 'navigation.chevronUp' : 'action.expand'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t('showLess') : t('showMore')}
          </Button>
        </span>
      ) : null}
    </>
  )
}

function RecordDetailFieldRow({
  entry,
  mode,
  optionCatalog,
  editing,
  relationTargets,
  relationEditor,
  visibility,
}: {
  readonly entry: RecordDetailField
  readonly mode: RecordDetailMode
  readonly optionCatalog: BoardFieldOptionCatalog
  readonly editing: RecordDetailEditing | undefined
  readonly relationTargets: BoardRecordDetail['relation_targets']
  readonly relationEditor:
    | {
        readonly boardId: string | null
        readonly recordId: string
        readonly onDetail: (detail: Pick<BoardRecordDetail, 'relation_targets' | 'mail_inquiry_sources'>) => void
      }
    | undefined
  readonly visibility: RecordDetailVisibilityAction | undefined
}) {
  const t = useTranslations('boards.detail')
  const emptyLabel = useTranslations('boards.detail.value')('empty')
  const locale = useLocale()
  const { field } = entry
  // Only a field the read answered for, and that the opened row marks editable, gets an editor.
  const column = entry.state === 'loaded' ? editableColumnFor(editing, field.id) : null
  const row = editing?.row ?? null
  const targets =
    field.field_type === 'relation' && entry.state === 'loaded'
      ? relationTargets?.find((relation) => relation.field_id === field.id)?.targets
      : undefined
  const description = mode === 'full' ? field.description : null
  const rowFor = (attributes: Record<`data-${string}`, string>, value: ReactNode) => (
    <RecordPropertyRow
      propertyId={field.id}
      label={field.name}
      fieldType={field.field_type}
      visibility={visibility}
      attributes={{ 'data-field-id': field.id, 'data-field-state': entry.state, ...attributes }}
      description={description}
    >
      {value}
    </RecordPropertyRow>
  )
  if (
    field.field_type === 'relation' &&
    field.writable &&
    entry.state === 'loaded' &&
    relationEditor
  ) {
    return rowFor(
      {},
      <RelationFieldEditor
        field={field}
        targets={targets}
        boardId={relationEditor.boardId}
        recordId={relationEditor.recordId}
        onDetail={relationEditor.onDetail}
      />
    )
  }
  if (column && row && editing && column.fieldType !== undefined) {
    const fieldType = column.fieldType
    if (editing.source === 'object' && column.fieldType === 'user') {
      return rowFor(
        { 'data-record-field-editable': '' },
        <BoardObjectUserFieldEditor
          field={field}
          row={row}
          column={column}
          status={editing.statusOf(row.object_ref_id, column.key)}
          conflict={editing.conflictDraftOf(row.object_ref_id, column.key)}
          onCommit={(change) => void editing.commit(row, column, change)}
          onResolveConflict={(choice) => void editing.resolveConflict(row, column, choice)}
        />
      )
    }
    const renderValue = (value: unknown) => {
      // An empty cell reads as a quiet "empty", never as a dash or a placeholder glyph.
      if (isEmptyCellValue(value)) return <span className={styles.empty}>{emptyLabel}</span>
      if (column.renderCell) return column.renderCell(value, row)
      if (column.numericUnit?.kind === 'minor_units' && typeof value === 'number') {
        const decimal = shiftDecimal(String(value), column.numericUnit.scale)
        return `${locale === 'de' ? decimal.replace('.', ',') : decimal} ${column.numericUnit.currency}`
      }
      return formatBoardCellValue(value)
    }
    /*
      Display, draft and token all come from one source: the opened row as the table shows it
      (`row.cells` / `row.cellTokens`). Never mix in the panel's value read here: a value from one
      read written against a token from another would be a write against a value the user never saw.
    */
    const cellValue = row.cells[column.key]
    const longText =
      !column.renderCell &&
      isLongTextField(column.fieldType, field.config_json) &&
      typeof cellValue === 'string' &&
      cellValue.trim() !== ''
        ? cellValue
        : null
    const cell = (display: ReactNode) => (
      <BoardEditableCell
        column={{ ...column, header: field.name, fieldType }}
        conflictDraft={editing.conflictDraftOf(row.object_ref_id, column.key)}
        display={display}
        onCommit={(change) => void editing.commit(row, column, change)}
        onResolveConflict={(choice) => void editing.resolveConflict(row, column, choice)}
        renderValue={renderValue}
        row={row}
        status={editing.statusOf(row.object_ref_id, column.key)}
        {...(editing.timeZone ? { timeZone: editing.timeZone } : {})}
      />
    )
    return rowFor(
      { 'data-record-field-editable': '' },
      longText !== null ? <RecordLongText text={longText} wrap={cell} /> : cell(renderValue(cellValue))
    )
  }
  if (editing?.source === 'object' && field.field_type === 'user') {
    return rowFor(
      {},
      entry.state === 'loaded' ? (
        <BoardObjectUserFieldValue userId={entry.value?.text ?? null} />
      ) : (
        <span className={styles.empty}>{t(`state.${entry.state}`)}</span>
      )
    )
  }
  return rowFor(
    {},
    entry.state === 'loaded' ? (
      targets && targets.length > 0 ? (
        <ul className={styles.targets}>
          {targets.map((target) => (
            <li key={`${target.object_type}:${target.object_id}`}>
              <Link href={nativeRelationHref(target)} className={styles.link}>
                {target.object_type === 'custom_entity_record'
                  ? target.label
                  : target.object_type === 'task'
                  ? t('relationType.task')
                  : target.object_type === 'contact'
                    ? t('relationType.contact')
                    : t('relationType.company')}
              </Link>
            </li>
          ))}
        </ul>
      ) : isLongTextField(field.field_type, field.config_json) && entry.value?.text ? (
        <RecordLongText text={entry.value.text} />
      ) : isEmptyFieldValue(field.field_type, entry.value) ? (
        <span className={styles.empty}>{emptyLabel}</span>
      ) : (
        <BoardFieldValueDisplay
          fieldType={field.field_type}
          config={field.config_json}
          value={entry.value}
          options={optionCatalog.options.get(field.id)}
        />
      )
    ) : (
      <span className={styles.empty}>{t(`state.${entry.state}`)}</span>
    )
  )
}

/** The read stated no value for this field (the same members BoardFieldValueDisplay reads). */
function isEmptyFieldValue(
  fieldType: RecordDetailField['field']['field_type'],
  value: RecordDetailField['value']
): boolean {
  if (value === null) return true
  switch (fieldType) {
    case 'select':
    case 'status':
      return !value.option_key
    case 'multi_select':
      return !value.option_keys || value.option_keys.length === 0
    case 'checkbox':
      return typeof value.boolean !== 'boolean'
    case 'number':
    case 'human_hours':
      return typeof value.number !== 'number'
    case 'date':
    case 'date_range':
      return !value.date
    case 'datetime':
      return !value.datetime
    case 'url':
    case 'email':
    case 'text':
    case 'rich_text':
      return !value.text
    default:
      return !(value.text ?? (typeof value.number === 'number' ? String(value.number) : null) ?? value.date)
  }
}

function isEmptyCellValue(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

function RelationFieldEditor({
  field,
  targets,
  boardId,
  recordId,
  onDetail,
}: {
  readonly field: RecordDetailField['field']
  readonly targets:
    | NonNullable<BoardRecordDetail['relation_targets']>[number]['targets']
    | undefined
  readonly boardId: string | null
  readonly recordId: string
  readonly onDetail: (detail: Pick<BoardRecordDetail, 'relation_targets' | 'mail_inquiry_sources'>) => void
}) {
  const t = useTranslations('boardRelations')
  const [query, setQuery] = useState('')
  const [choices, setChoices] = useState<readonly BoardRelationTargetChoice[]>([])
  const [status, setStatus] = useState<'idle' | 'searching' | 'saving'>('idle')
  const [error, setError] = useState<
    'searchError' | 'writeError' | 'targetRefused' | 'conflict' | null
  >(null)
  const labels = useRef(new Map<string, string>())
  const currentIds = (targets ?? []).map((target) => target.object_ref_id)
  const cardinality = boardRelationCardinalityFromConfig(field.config_json)

  const refreshAfterConflict = async () => {
    try {
      onDetail(
        boardId === null
          ? await readObjectRecord(recordId)
          : await readBoardRecord(boardId, recordId)
      )
    } catch {
      // The typed conflict remains visible even when the recovery read is unavailable.
    }
  }
  const write = async (next: readonly string[]) => {
    setStatus('saving')
    setError(null)
    try {
      const input = {
        target_object_ref_ids: next,
        expected_target_object_ref_ids: currentIds,
      }
      const detail =
        boardId === null
          ? await setObjectRelationTargets(recordId, field.id, input)
          : await setBoardRelationTargets(boardId, recordId, field.id, input, {
              idempotencyKey: crypto.randomUUID(),
            })
      onDetail(detail)
      setChoices([])
      setQuery('')
    } catch (failure) {
      if (
        (failure instanceof BoardRecordApiRequestError ||
          failure instanceof ObjectApiRequestError) &&
        failure.code === 'BOARD_RELATION_CONFLICT'
      ) {
        setError('conflict')
        await refreshAfterConflict()
      } else if (
        (failure instanceof BoardRecordApiRequestError &&
          (failure.kind === 'not_found' ||
            failure.kind === 'forbidden' ||
            failure.code === 'BOARD_VALUE_RULE_VIOLATION')) ||
        (failure instanceof ObjectApiRequestError &&
          (failure.status === 403 ||
            failure.status === 404 ||
            failure.code === 'BOARD_VALUE_RULE_VIOLATION'))
      ) {
        setError('targetRefused')
      } else {
        setError('writeError')
      }
    } finally {
      setStatus('idle')
    }
  }
  const search = async () => {
    if (!query.trim()) return
    setStatus('searching')
    setError(null)
    try {
      const found =
        boardId === null
          ? await searchObjectRelationTargets(recordId, field.id, query)
          : await searchBoardRelationTargets(boardId, recordId, field.id, query)
      for (const choice of found) labels.current.set(choice.object_ref_id, choice.label)
      setChoices(found.filter((choice) => !currentIds.includes(choice.object_ref_id)))
    } catch {
      setChoices([])
      setError('searchError')
    } finally {
      setStatus('idle')
    }
  }

  return (
    <div className={styles.stack}>
      {targets === undefined ? (
        <p className={styles.empty} role="status">
          {t('loading')}
        </p>
      ) : targets.length > 0 ? (
        <ul className={styles.targets}>
          {targets.map((target) => (
            <li key={target.object_ref_id} className={styles.entryRow}>
              <Link
                href={nativeRelationHref(target)}
                className={styles.link}
              >
                {target.label ??
                  labels.current.get(target.object_ref_id) ??
                  t('linkedTarget', { type: target.object_type })}
              </Link>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={status === 'saving' || (field.is_required && targets.length === 1)}
                onClick={() =>
                  void write(
                    currentIds.filter((objectRefId) => objectRefId !== target.object_ref_id)
                  )
                }
              >
                {t('unlink')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.empty}>{t('none')}</p>
      )}
      <div className={styles.searchRow}>
        <Input
          size="sm"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('searchPlaceholder')}
          aria-label={t('searchLabel', { field: field.name })}
          disabled={status === 'saving' || targets === undefined}
        />
        <Button
          type="button"
          size="sm"
          variant="neutral"
          loading={status === 'searching'}
          onClick={() => void search()}
          disabled={status !== 'idle' || targets === undefined}
        >
          {t('search')}
        </Button>
      </div>
      {choices.length > 0 ? (
        <ul className={styles.choices} aria-label={t('results')}>
          {choices.map((choice) => (
            <li key={choice.object_ref_id}>
              <Button
                type="button"
                variant="ghost"
                align="start"
                size="sm"
                disabled={status === 'saving'}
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
