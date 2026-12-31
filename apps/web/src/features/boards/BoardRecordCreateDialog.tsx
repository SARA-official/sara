'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  boardRelationTargetEntityTypeKeys,
  type BoardEntityField,
  type BoardEntityType,
  type BoardFieldValueInput,
} from '@sara/contracts'
import {
  Alert,
  Button,
  Checkbox,
  Combobox,
  type ComboboxOption,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Label,
} from '@/design-system'
import { getContactsV2ListOverview } from '@/lib/api/contacts'
import {
  BoardRecordApiRequestError,
  createBoardRecord,
  type BoardRecordCreateInput,
} from '@/lib/api/board-records'
import { createObjectRecord, ObjectApiRequestError } from '@/lib/api/objects'
import { boardNumberFromDraft } from '@/features/boards/boardFieldFormatting'
import { OptionSelect } from '@/features/boards/OptionSelect'
import styles from '@/features/boards/BoardForm.module.css'

const MORE_CONTACTS = '__more_contacts__'
type DraftValue = string | readonly string[] | boolean
type PickedContact = { readonly id: string; readonly name: string }

function activeField(field: BoardEntityField): boolean {
  return field.archived_at === null && field.retired_in_schema_version === null
}

function contactTargetAllowed(field: BoardEntityField): boolean {
  const targets = boardRelationTargetEntityTypeKeys(field.config_json)
  return targets === null || targets.includes('contact')
}

function canCreateValue(field: BoardEntityField): boolean {
  return [
    'text',
    'rich_text',
    'url',
    'email',
    'number',
    'human_hours',
    'checkbox',
    'date',
    'datetime',
    'select',
    'status',
    'multi_select',
  ].includes(field.field_type)
}

function contactOptionsReadError(): Error {
  return new Error('Contact search is unavailable')
}

function ContactTargetField({
  field,
  value,
  onChange,
}: {
  readonly field: BoardEntityField
  readonly value: PickedContact | null
  readonly onChange: (contact: PickedContact | null) => void
}) {
  const t = useTranslations('boards.query.recordCreate')
  const controlId = useId()
  const names = useRef(new Map<string, string>())
  const loadOptions = useCallback(
    async (query: string, signal: AbortSignal): Promise<readonly ComboboxOption[]> => {
      const term = query.trim()
      const read = await getContactsV2ListOverview(
        { search: term || undefined, page_size: 25 },
        { signal }
      )
      if (!read.data) throw contactOptionsReadError()
      const options: ComboboxOption[] = read.data.items.flatMap((item) => {
        const objectRefId = item.object_ref_id
        if (!objectRefId) return []
        names.current.set(objectRefId, item.display_name)
        const description = [item.primary_email ?? item.primary_channel, item.company_name]
          .filter(Boolean)
          .join(' · ')
        return [
          {
            value: objectRefId,
            label: item.display_name,
            ...(description ? { description } : {}),
          },
        ]
      })
      const count = read.data.count
      const beyond =
        count.relation === 'exact' || count.relation === 'lower_bound'
          ? count.value - read.data.items.length
          : null
      if (beyond !== null && beyond > 0) {
        options.push({
          value: MORE_CONTACTS,
          label: t('moreContacts', { count: beyond }),
          disabled: true,
        })
      } else if (read.data.page_info.has_more) {
        options.push({ value: MORE_CONTACTS, label: t('moreContactsUnknown'), disabled: true })
      }
      return options
    },
    [t]
  )

  return (
    <div className={styles.field} data-relation-field-id={field.id}>
      <Label htmlFor={controlId}>{`${field.name}${field.is_required ? ' *' : ''}`}</Label>
      <Combobox
        label={`${field.name}${field.is_required ? ' *' : ''}`}
        id={controlId}
        portalled={false}
        value={value?.id ?? null}
        onValueChange={(id) =>
          onChange(id && id !== MORE_CONTACTS ? { id, name: names.current.get(id) ?? id } : null)
        }
        loadOptions={loadOptions}
        placeholder={t('contactPlaceholder')}
        searchLabel={field.name}
        searchPlaceholder={t('contactSearch')}
        loadingMessage={t('contactSearching')}
        emptyMessage={t('contactNone')}
        errorMessage={t('contactFailed')}
        retryLabel={t('contactRetry')}
      />
    </div>
  )
}

function draftValueFor(
  field: BoardEntityField,
  draft: DraftValue | undefined,
  locale = 'en'
): BoardFieldValueInput | null {
  if (draft === undefined) return null
  switch (field.field_type) {
    case 'text':
    case 'rich_text':
    case 'url':
    case 'email':
      return typeof draft === 'string' && draft.trim() ? { text: draft } : null
    case 'number':
    case 'human_hours': {
      if (typeof draft !== 'string' || draft.trim() === '') return null
      const number = field.field_type === 'human_hours' ? Number(draft) : boardNumberFromDraft(draft, locale, field.config_json)
      return number !== null && Number.isFinite(number) ? { number } : null
    }
    case 'checkbox':
      return typeof draft === 'boolean' ? { boolean: draft } : null
    case 'date':
      return typeof draft === 'string' && draft ? { date: draft } : null
    case 'datetime': {
      if (typeof draft !== 'string' || !draft) return null
      const value = new Date(draft)
      return Number.isNaN(value.valueOf()) ? null : { datetime: value.toISOString() }
    }
    case 'select':
    case 'status':
      return typeof draft === 'string' && draft ? { option_key: draft } : null
    case 'multi_select':
      return Array.isArray(draft) && draft.length > 0 ? { option_keys: [...draft] } : null
    default:
      return null
  }
}

function requiredDraftPresent(field: BoardEntityField, draft: DraftValue | undefined): boolean {
  if (!field.is_required) return true
  if (field.default_value !== null) return true
  if (field.field_type === 'checkbox') return typeof draft === 'boolean'
  if (field.field_type === 'multi_select') return Array.isArray(draft) && draft.length > 0
  if (field.field_type === 'select' || field.field_type === 'status')
    return typeof draft === 'string' && draft.length > 0
  return typeof draft === 'string' && draft.trim().length > 0
}

export type BoardRecordCreateDialogProps = (
  | { readonly boardId: string; readonly objectTypeKey?: never }
  | { readonly boardId?: never; readonly objectTypeKey: string }
) & {
  readonly entityType: BoardEntityType
  readonly fields: readonly BoardEntityField[]
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCreated: (recordId: string) => void
  /** Field id -> value the form opens with (a column's status), applied on open. */
  readonly presetDrafts?: Readonly<Record<string, string>>
}

/** Creates a custom Board record through Core's existing authenticated Board route. */
export function BoardRecordCreateDialog({
  boardId,
  objectTypeKey,
  entityType,
  fields,
  open,
  onOpenChange,
  onCreated,
  presetDrafts,
}: BoardRecordCreateDialogProps) {
  const t = useTranslations('boards.query.recordCreate')
  const locale = useLocale()
  const [title, setTitle] = useState('')
  const [drafts, setDrafts] = useState<Record<string, DraftValue>>({})
  const [contacts, setContacts] = useState<Record<string, PickedContact | null>>({})
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const retry = useRef<{ fingerprint: string; key: string } | null>(null)

  useEffect(() => {
    if (!open) return
    setTitle('')
    setDrafts(
      Object.fromEntries(
        fields
          .filter((field) => field.is_required && field.field_type === 'checkbox')
          .map((field): [string, DraftValue] => [field.id, field.default_value === true])
          .concat(Object.entries(presetDrafts ?? {}))
      )
    )
    setContacts({})
    setError(null)
    retry.current = null
  }, [boardId, objectTypeKey, entityType.id, fields, open, presetDrafts])

  const titleField = fields.find(
    (field) => field.id === entityType.title_field_id && field.field_type === 'text'
  )
  const activeFields = fields.filter(
    (field) => activeField(field) && (!objectTypeKey || field.scope === 'object')
  )
  const relationFields = activeFields.filter(
    (field) =>
      !objectTypeKey &&
      field.field_type === 'relation' &&
      field.scope === 'object' &&
      contactTargetAllowed(field)
  )
  const valueFields = activeFields.filter(
    (field) =>
      field.id !== entityType.title_field_id &&
      field.field_type !== 'relation' &&
      field.writable &&
      canCreateValue(field)
  )
  const unsupportedRequired = activeFields.filter(
    (field) =>
      field.id !== entityType.title_field_id &&
      field.is_required &&
      !(field.field_type === 'relation'
        ? !objectTypeKey && field.scope === 'object' && contactTargetAllowed(field)
        : field.writable && canCreateValue(field))
  )
  const requiredValuesReady = valueFields.every((field) =>
    requiredDraftPresent(field, drafts[field.id])
  )
  const draftedValuesValid = valueFields.every(
    (field) =>
      drafts[field.id] === undefined ||
      draftValueFor(field, drafts[field.id], locale) !== null ||
      (typeof drafts[field.id] === 'string' && drafts[field.id] === '')
  )
  const requiredRelationsReady = relationFields.every(
    (field) =>
      !field.is_required || (contacts[field.id] !== null && contacts[field.id] !== undefined)
  )
  const valid =
    Boolean(title.trim()) &&
    titleField !== undefined &&
    unsupportedRequired.length === 0 &&
    requiredValuesReady &&
    draftedValuesValid &&
    requiredRelationsReady

  async function submit() {
    if (!valid || !titleField) return
    const initialValues: NonNullable<BoardRecordCreateInput['initial_values']>[number][] = []
    for (const field of valueFields) {
      const value = draftValueFor(field, drafts[field.id], locale)
      if (value) initialValues.push({ field: { scope: field.scope, field_id: field.id }, value })
    }
    const initialRelations: NonNullable<BoardRecordCreateInput['initial_relations']>[number][] =
      relationFields.flatMap((field) => {
        const contact = contacts[field.id]
        return contact
          ? [
              {
                field: { scope: 'object' as const, field_id: field.id },
                target_object_ref_ids: [contact.id],
              },
            ]
          : []
      })
    const input: BoardRecordCreateInput = {
      title: title.trim(),
      expected_schema_version: entityType.schema_version,
      initial_values: initialValues,
      initial_relations: initialRelations,
    }
    const fingerprint = JSON.stringify(input)
    const idempotencyKey =
      retry.current?.fingerprint === fingerprint ? retry.current.key : crypto.randomUUID()
    retry.current = { fingerprint, key: idempotencyKey }
    setPending(true)
    setError(null)
    try {
      const created = objectTypeKey
        ? await createObjectRecord(
            objectTypeKey,
            {
              title: input.title,
              expected_schema_version: input.expected_schema_version,
              initial_values: initialValues.flatMap((entry) =>
                entry.field.scope === 'object'
                  ? [
                      {
                        field: { scope: 'object' as const, field_id: entry.field.field_id },
                        value: entry.value,
                      },
                    ]
                  : []
              ),
            },
            idempotencyKey
          )
        : await createBoardRecord(boardId!, input, { idempotencyKey })
      retry.current = null
      onOpenChange(false)
      onCreated(created.record.id)
    } catch (cause) {
      setError(
        cause instanceof BoardRecordApiRequestError
          ? t(`errors.${cause.kind}`)
          : cause instanceof ObjectApiRequestError && cause.status === 409
            ? t('errors.conflict')
            : t('errors.failed')
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title={t('title', { recordType: entityType.name_singular })}
        description={t('description')}
        closeLabel={t('close')}
      >
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <Field label={t('recordTitle')}>
            <Input
              id="board-record-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              required
              disabled={pending}
            />
          </Field>
          {valueFields.map((field) => {
            const value = drafts[field.id]
            const options = field.options.filter((option) => option.archived_at === null)
            const label = `${field.name}${field.is_required ? ' *' : ''}`
            const controlId = `board-record-field-${field.id}`
            if (field.field_type === 'checkbox') {
              return (
                <div key={field.id} className={styles.check}>
                  <Checkbox
                    id={controlId}
                    checked={value === true}
                    onCheckedChange={(checked) =>
                      setDrafts((current) => ({ ...current, [field.id]: checked === true }))
                    }
                    disabled={pending}
                  />
                  <Label htmlFor={controlId}>{label}</Label>
                </div>
              )
            }
            if (field.field_type === 'select' || field.field_type === 'status') {
              return (
                <OptionSelect
                  key={field.id}
                  id={controlId}
                  label={label}
                  size="md"
                  value={typeof value === 'string' ? value : ''}
                  onChange={(next) => setDrafts((current) => ({ ...current, [field.id]: next }))}
                  disabled={pending}
                  options={[
                    { value: '', label: t('chooseOption') },
                    ...options.map((option) => ({ value: option.key, label: option.label })),
                  ]}
                />
              )
            }
            if (field.field_type === 'multi_select') {
              const picked = Array.isArray(value) ? value : []
              return (
                <div key={field.id} role="group" aria-labelledby={controlId} className={styles.field}>
                  <span id={controlId} className={styles.legend}>
                    {label}
                  </span>
                  {options.map((option) => (
                    <div key={option.id} className={styles.check}>
                      <Checkbox
                        id={`${controlId}-${option.id}`}
                        size="sm"
                        checked={picked.includes(option.key)}
                        disabled={pending}
                        onCheckedChange={(checked) =>
                          setDrafts((current) => {
                            const held = current[field.id]
                            const keys = Array.isArray(held) ? held : []
                            return {
                              ...current,
                              // The order of the options, as the native list wrote it.
                              [field.id]: options
                                .map((entry) => entry.key)
                                .filter((key) =>
                                  key === option.key ? checked === true : keys.includes(key)
                                ),
                            }
                          })
                        }
                      />
                      <Label htmlFor={`${controlId}-${option.id}`}>{option.label}</Label>
                    </div>
                  ))}
                </div>
              )
            }
            const type =
              field.field_type === 'human_hours'
                ? 'number'
                : field.field_type === 'number'
                  ? 'text'
                  : field.config_json.format === 'phone' ? 'tel'
                : field.field_type === 'date'
                  ? 'date'
                  : field.field_type === 'datetime'
                    ? 'datetime-local'
                    : field.field_type === 'email'
                      ? 'email'
                      : field.field_type === 'url'
                        ? 'url'
                        : 'text'
            return (
              <Field key={field.id} label={label}>
                <Input
                  id={controlId}
                  type={type}
                  inputMode={field.field_type === 'number' ? 'decimal' : undefined}
                  step={type === 'number' ? 'any' : undefined}
                  value={typeof value === 'string' ? value : ''}
                  onChange={(event) =>
                    setDrafts((current) => ({ ...current, [field.id]: event.target.value }))
                  }
                  disabled={pending}
                />
              </Field>
            )
          })}
          {relationFields.map((field) => (
            <ContactTargetField
              key={field.id}
              field={field}
              value={contacts[field.id] ?? null}
              onChange={(contact) =>
                setContacts((current) => ({ ...current, [field.id]: contact }))
              }
            />
          ))}
          {unsupportedRequired.length > 0 ? (
            <Alert
              tone="danger"
              icon="status.danger"
              description={t('unsupportedRequired', {
                fields: unsupportedRequired.map((field) => field.name).join(', '),
              })}
            />
          ) : null}
          {error ? (
            <Alert tone="danger" icon="status.danger" description={error} />
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="neutral"
              onClick={() => onOpenChange(false)}
              disabled={pending}
            >
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!valid} loading={pending}>
              {t('create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
