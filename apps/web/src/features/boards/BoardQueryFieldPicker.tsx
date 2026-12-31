'use client'

import { useId, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { BOARD_QUERY_PROJECTION_MAX_FIELDS_V1, type BoardEntityField } from '@sara/contracts'
import { Button, Checkbox, SaraIcon, Skeleton, StateNotice } from '@/design-system'
import type { BoardEntitySchemaFailureKind } from '@/lib/api/board-entity-schema'
import {
  boardQueryFieldGroups,
  toggleBoardQueryFieldParam,
  type BoardQueryFieldCandidate,
} from '@/features/boards/boardQueryFieldPicker'
import { type BoardEntitySchemaHandle, useBoardEntitySchema } from '@/features/boards/useBoardEntitySchema'
import { BoardFieldAuthoringDialog } from './BoardFieldAuthoringDialog'
import { BoardCustomTypeDialog } from './BoardCustomTypeDialog'
import form from './BoardForm.module.css'
import styles from './BoardQueryFieldPicker.module.css'

export interface BoardQueryFieldPickerProps {
  readonly boardId: string
  /** The entity type the query is scoped to; fields of other entity types are listed disabled. */
  readonly queryEntityTypeKey: string
  /** The current `?field=` values, in order. */
  readonly selected: readonly string[]
  readonly onChange: (next: readonly string[]) => void
  /** The screen's shared schema read, when it has one. */
  readonly schema?: BoardEntitySchemaHandle
  /** Flat rows when this picker is embedded in the Board Display settings. */
  readonly embedded?: boolean
}

const FAILURE_MESSAGE: Record<BoardEntitySchemaFailureKind, string> = {
  unauthorized: 'forbidden',
  forbidden: 'forbidden',
  invalid_request: 'invalidBoard',
  contract_invalid: 'contractInvalid',
  server: 'error',
  network: 'error',
}

const NATIVE_TYPE_LABELS = {
  task: 'nativeTypes.task',
  note: 'nativeTypes.note',
  company: 'nativeTypes.company',
  initiative: 'nativeTypes.initiative',
  initiative_goal: 'nativeTypes.initiative_goal',
  initiative_deliverable: 'nativeTypes.initiative_deliverable',
  ai_proposal: 'nativeTypes.ai_proposal',
  calendar_event: 'nativeTypes.calendar_event',
  email_message: 'nativeTypes.email_message',
  email_thread: 'nativeTypes.email_thread',
  asset: 'nativeTypes.asset',
  contact: 'nativeTypes.contact',
} as const

/** Exact system entity key + native_column pairs from BoardNativeEntityTypeSeed V1. */
const NATIVE_FIELD_LABELS = {
  'task.title': 'nativeFields.task.title',
  'task.description': 'nativeFields.task.description',
  'task.status': 'nativeFields.task.status',
  'task.priority': 'nativeFields.task.priority',
  'task.due_date': 'nativeFields.task.due_date',
  'task.completed_at': 'nativeFields.task.completed_at',
  'note.title': 'nativeFields.note.title',
  'note.preview_text': 'nativeFields.note.preview_text',
  'note.word_count': 'nativeFields.note.word_count',
  'note.pinned': 'nativeFields.note.pinned',
  'company.name': 'nativeFields.company.name',
  'company.industry': 'nativeFields.company.industry',
  'company.website': 'nativeFields.company.website',
  'company.size': 'nativeFields.company.size',
  'initiative.name': 'nativeFields.initiative.name',
  'initiative.definition': 'nativeFields.initiative.definition',
  'initiative.status': 'nativeFields.initiative.status',
  'initiative.start_date': 'nativeFields.initiative.start_date',
  'initiative.end_date': 'nativeFields.initiative.end_date',
  'initiative.target_date': 'nativeFields.initiative.target_date',
  'initiative.priority': 'nativeFields.initiative.priority',
  'initiative_goal.title': 'nativeFields.initiative_goal.title',
  'initiative_goal.status': 'nativeFields.initiative_goal.status',
  'initiative_goal.start_date': 'nativeFields.initiative_goal.start_date',
  'initiative_goal.end_date': 'nativeFields.initiative_goal.end_date',
  'initiative_goal.target_value': 'nativeFields.initiative_goal.target_value',
  'initiative_goal.priority': 'nativeFields.initiative_goal.priority',
  'initiative_deliverable.title': 'nativeFields.initiative_deliverable.title',
  'initiative_deliverable.description': 'nativeFields.initiative_deliverable.description',
  'initiative_deliverable.status': 'nativeFields.initiative_deliverable.status',
  'initiative_deliverable.due_date': 'nativeFields.initiative_deliverable.due_date',
  'initiative_deliverable.sort_order': 'nativeFields.initiative_deliverable.sort_order',
  'ai_proposal.title': 'nativeFields.ai_proposal.title',
  'ai_proposal.summary': 'nativeFields.ai_proposal.summary',
  'ai_proposal.type': 'nativeFields.ai_proposal.type',
  'ai_proposal.status': 'nativeFields.ai_proposal.status',
  'ai_proposal.accepted_at': 'nativeFields.ai_proposal.accepted_at',
  'ai_proposal.executed_at': 'nativeFields.ai_proposal.executed_at',
  'calendar_event.title': 'nativeFields.calendar_event.title',
  'calendar_event.location': 'nativeFields.calendar_event.location',
  'calendar_event.start_time': 'nativeFields.calendar_event.start_time',
  'calendar_event.end_time': 'nativeFields.calendar_event.end_time',
  'calendar_event.is_all_day': 'nativeFields.calendar_event.is_all_day',
  'email_message.subject': 'nativeFields.email_message.subject',
  'email_message.from_email_norm': 'nativeFields.email_message.from_email_norm',
  'email_message.sent_at': 'nativeFields.email_message.sent_at',
  'email_message.received_at': 'nativeFields.email_message.received_at',
  'email_message.has_attachments': 'nativeFields.email_message.has_attachments',
  'email_thread.subject_norm': 'nativeFields.email_thread.subject_norm',
  'email_thread.subject_canonical': 'nativeFields.email_thread.subject_canonical',
  'email_thread.last_message_at': 'nativeFields.email_thread.last_message_at',
  'email_thread.message_count': 'nativeFields.email_thread.message_count',
  'email_thread.participant_count': 'nativeFields.email_thread.participant_count',
  'asset.title': 'nativeFields.asset.title',
  'asset.description': 'nativeFields.asset.description',
  'asset.original_filename': 'nativeFields.asset.original_filename',
  'asset.mime': 'nativeFields.asset.mime',
  'asset.size_bytes': 'nativeFields.asset.size_bytes',
  'contact.title_before': 'nativeFields.contact.title_before',
  'contact.first_name': 'nativeFields.contact.first_name',
  'contact.last_name': 'nativeFields.contact.last_name',
  'contact.title_after': 'nativeFields.contact.title_after',
} as const

/**
 * BRD6 — pick the runtime fields a projected Board query shows, from the Board's own schema.
 *
 * The selection lives in the caller's URL (`?field=scope:field_id`, in order); this component only
 * reads the schema and reports the next selection. Fields the projection would refuse — another
 * entity type, archived or retired, not readable, or a type outside `BOARD_QUERY_FIELD_TYPES_V1` —
 * remain visible with their reason or section hint. Foreign entity fields have no selection control.
 */
export function BoardQueryFieldPicker({
  boardId,
  queryEntityTypeKey,
  selected,
  onChange,
  schema,
  embedded = false,
}: BoardQueryFieldPickerProps) {
  const t = useTranslations('boards.query.fieldPicker')
  const authoring = useTranslations('boards.query.fieldAuthoring')
  const directory = useTranslations('boards.directory')
  const [editing, setEditing] = useState<BoardEntityField | null>(null)
  const [authoringOpen, setAuthoringOpen] = useState(false)
  const [customTypeOpen, setCustomTypeOpen] = useState(false)
  const [createdType, setCreatedType] = useState<string | null>(null)
  const headingId = useId()
  const idPrefix = useId()
  const reasonIdPrefix = useId()
  const limitId = useId()
  // A screen that already reads the schema passes it in; otherwise the picker reads its own.
  const own = useBoardEntitySchema(schema ? null : boardId)
  const handle = schema ?? own
  const state = handle.state
  const canCreateCustomType =
    state.status === 'read' && state.read.read_state === 'loaded' && state.read.data.storage_present

  const groups = useMemo(
    () =>
      state.status === 'read' &&
      state.read.read_state === 'loaded' &&
      state.read.data.storage_present
        ? boardQueryFieldGroups(state.read.data, queryEntityTypeKey)
        : null,
    [state, queryEntityTypeKey]
  )

  const listedParams = useMemo(
    () => new Set(groups?.flatMap((group) => group.candidates.map((field) => field.param)) ?? []),
    [groups]
  )
  const missingCount = groups ? selected.filter((param) => !listedParams.has(param)).length : 0
  const atLimit = selected.length >= BOARD_QUERY_PROJECTION_MAX_FIELDS_V1
  const fieldCount = groups?.reduce((total, group) => total + group.candidates.length, 0) ?? 0
  const queryType =
    state.status === 'read' && state.read.read_state === 'loaded' && state.read.data.storage_present
      ? state.read.data.entity_types.find((entry) => entry.entity_type.key === queryEntityTypeKey)
      : undefined
  const authoringType = (() => {
    if (
      !queryType ||
      queryType.entity_type.status !== 'active' ||
      queryType.entity_type.archived_at !== null ||
      !queryType.disclosure.resolved ||
      queryType.disclosure.adapter_table_present === false
    ) {
      return undefined
    }

    const entityType = queryType.entity_type
    const isTask =
      entityType.key === 'task' &&
      entityType.entity_kind === 'system' &&
      entityType.backing_type === 'native_table' &&
      entityType.backing_object_type === 'task'
    const isCustomRecord =
      entityType.entity_kind === 'custom' &&
      entityType.backing_type === 'generic_record' &&
      entityType.backing_object_type === null

    return isTask || isCustomRecord ? queryType : undefined
  })()

  const reasonText = (field: BoardQueryFieldCandidate): string | null => {
    switch (field.unavailable) {
      case 'other_entity_type':
        return null
      case 'archived':
        return t('reason.archived')
      case 'unreadable':
        return t('reason.unreadable')
      case 'unsupported_type':
        return t('reason.unsupportedType', { type: t(`fieldTypes.${field.fieldType}`) })
      default:
        return null
    }
  }

  const groupName = (group: NonNullable<typeof groups>[number]): string => {
    if (!group.isSystemType) return group.entityTypeName
    const key = NATIVE_TYPE_LABELS[group.entityTypeKey as keyof typeof NATIVE_TYPE_LABELS]
    return key ? t(key) : group.entityTypeName
  }

  const fieldName = (
    field: BoardQueryFieldCandidate,
    group: NonNullable<typeof groups>[number]
  ): string => {
    if (!group.isSystemType || field.nativeColumn === null) return field.name
    const key =
      NATIVE_FIELD_LABELS[
        `${group.entityTypeKey}.${field.nativeColumn}` as keyof typeof NATIVE_FIELD_LABELS
      ]
    return key ? t(key) : field.name
  }

  const body = (() => {
    if (state.status === 'loading' || state.status === 'idle') {
      return (
        <div role="status" className={form.stack}>
          <span className="sr-only">{t('loading')}</span>
          <Skeleton size="md" />
          <Skeleton size="md" />
          <Skeleton size="md" />
        </div>
      )
    }
    if (state.status === 'failed') {
      return (
        <StateNotice
          kind="error"
          message={t(FAILURE_MESSAGE[state.kind])}
          action={
            state.kind === 'server' || state.kind === 'network' || state.kind === 'contract_invalid'
              ? { label: t('retry'), onAction: handle.reload }
              : null
          }
        />
      )
    }
    if (groups === null) {
      return (
        <div className={form.hint}>
          {state.read.disclosure_lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )
    }
    if (fieldCount === 0) {
      return <p className={form.hint}>{t('empty')}</p>
    }
    return (
      <div className={form.form}>
        {groups.map((group) => (
          <fieldset key={group.entityTypeId} className={styles.type}>
            <legend className={form.legend}>
              {groupName(group)}
            </legend>
            {group.entityTypeKey !== queryEntityTypeKey ? (
              <p className={form.hint}>
                {t('foreignSectionHint', { entityType: groupName(group) })}
              </p>
            ) : null}
            <ul className={embedded ? styles.fields : `${styles.fields} ${styles.fieldsWide}`}>
              {group.candidates.map((field) => {
                const definition = authoringType?.fields.find(
                  (item) => `${item.scope}:${item.id}` === field.param
                )
                const checked = selected.includes(field.param)
                const foreign = group.entityTypeKey !== queryEntityTypeKey
                const reason = foreign ? null : reasonText(field)
                const disabled = !checked && (field.unavailable !== null || atLimit)
                const inputId = `${idPrefix}-${field.param}`
                const reasonId = reason ? `${reasonIdPrefix}-${field.param}` : undefined
                // A field blocked only by the ceiling points at the limit notice, so its disabled
                // state is explained where the reader is, not only in a status line elsewhere.
                const describedBy =
                  reasonId ?? (disabled && field.unavailable === null ? limitId : undefined)
                return (
                  <li
                    key={field.param}
                    className={styles.fieldRow}
                    data-field-param={field.param}
                  >
                    {!foreign ? (
                      <Checkbox
                        id={inputId}
                        size="sm"
                        checked={checked}
                        disabled={disabled}
                        aria-describedby={describedBy}
                        onCheckedChange={() =>
                          onChange(toggleBoardQueryFieldParam(selected, field.param))
                        }
                      />
                    ) : null}
                    <div className={styles.fieldText}>
                      {foreign ? (
                        <span className={styles.fieldMuted}>{fieldName(field, group)}</span>
                      ) : (
                        <label
                          htmlFor={inputId}
                          className={disabled ? styles.fieldMuted : styles.fieldLabel}
                        >
                          {fieldName(field, group)}
                        </label>
                      )}
                      <p className={form.hint}>
                        {t('fieldMeta', {
                          scope: t(`scope.${field.scope}`),
                          type: t(`fieldTypes.${field.fieldType}`),
                        })}
                      </p>
                      {reason ? (
                        <p id={reasonId} className={form.hint}>
                          {reason}
                        </p>
                      ) : null}
                      {authoringType &&
                      group.entityTypeKey === queryEntityTypeKey &&
                      definition &&
                      !definition.is_system &&
                      definition.archived_at === null ? (
                        <Button
                          type="button"
                          variant="ghost"
                          appearance="link"
                          flush
                          onClick={() => {
                            setEditing(definition)
                            setAuthoringOpen(true)
                          }}
                        >
                          {authoring('editField', { name: field.name })}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          </fieldset>
        ))}
      </div>
    )
  })()

  return (
    <section
      aria-labelledby={headingId}
      className={embedded ? styles.embeddedSection : styles.section}
    >
      <div className={styles.head}>
        <h2 id={headingId} className={styles.title}>
          <SaraIcon name="action.filter" size="sm" decorative />
          {t('title')}
        </h2>
        <div className={form.row}>
          <span className={form.hint} aria-live="polite">
            {t('selectedCount', {
              count: selected.length,
              max: BOARD_QUERY_PROJECTION_MAX_FIELDS_V1,
            })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={selected.length === 0}
            onClick={() => onChange([])}
          >
            {t('clear')}
          </Button>
        </div>
      </div>
      <p className={form.hint}>{t('description')}</p>
      {queryType && !authoringType ? (
        <p className={form.hint} role="status">
          {authoring('errors.unavailable')}
        </p>
      ) : null}
      {atLimit ? (
        <p id={limitId} className={form.hint} role="status">
          {t('limitReached', { max: BOARD_QUERY_PROJECTION_MAX_FIELDS_V1 })}
        </p>
      ) : null}
      {missingCount > 0 ? (
        <p className={form.error}>{t('missing', { count: missingCount })}</p>
      ) : null}
      {body}
      {createdType ? (
        <p role="status" className={form.hint}>
          {directory('customTypeCreated', { name: createdType })}
        </p>
      ) : null}
      {authoringType ? (
        <Button
          type="button"
          variant="neutral"
          size="sm"
          onClick={() => {
            setEditing(null)
            setAuthoringOpen(true)
          }}
        >
          {authoring('addField')}
        </Button>
      ) : null}
      {authoringType ? (
        <BoardFieldAuthoringDialog
          boardId={boardId}
          entityTypeId={authoringType.entity_type.id}
          entityTypeName={
            authoringType.entity_type.entity_kind === 'custom'
              ? authoringType.entity_type.name_singular
              : undefined
          }
          field={editing ?? undefined}
          open={authoringOpen}
          onOpenChange={setAuthoringOpen}
          onSaved={handle.reload}
        />
      ) : null}
      {canCreateCustomType ? (
        <Button type="button" variant="neutral" size="sm" onClick={() => setCustomTypeOpen(true)}>
          {directory('createCustomType')}
        </Button>
      ) : null}
      <BoardCustomTypeDialog
        open={customTypeOpen}
        onOpenChange={setCustomTypeOpen}
        onCreated={(name) => {
          setCreatedType(name)
          handle.reload()
        }}
      />
    </section>
  )
}
