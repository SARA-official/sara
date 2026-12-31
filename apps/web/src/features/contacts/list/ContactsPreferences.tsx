'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'
import { ContactsV2HttpError, type ContactsV2ViewPreferenceRead } from '@/lib/api/contacts'
import { CONTACTS_SORTS, type ContactsSort } from '../model/url-state'
import styles from './contacts-list.module.css'

type SortKey = NonNullable<ContactsV2ViewPreferenceRead['sort_key']>
type GroupKey = NonNullable<ContactsV2ViewPreferenceRead['group_key']>

/** What the form edits; `null` = not chosen, the list keeps its own default. */
export interface ContactsPreferencesValue {
  quietAfterDays: number
  sort: SortKey | null
  group: GroupKey | null
  pageSize: 25 | 50 | 100 | null
  rail: 'expanded' | 'collapsed' | null
}

/** The structures the sort menu offers, in its order. */
const GROUPS: readonly GroupKey[] = ['favourites', 'none', 'activity_age']

/** "SARA decides" in the pickers; an item value cannot be empty. */
const NOT_CHOSEN = '__default__'

interface Props {
  value: ContactsPreferencesValue
  /** `schema_pending`: Core cannot store the list defaults yet; only the quiet threshold is saved. */
  choices: 'ready' | 'schema_pending'
  save: (value: ContactsPreferencesValue) => Promise<void>
  disabled?: boolean
}

function errorKey(cause: unknown): string {
  if (cause instanceof ContactsV2HttpError) {
    if (cause.code === 'schema_pending') return 'schemaPending'
    if (cause.status === 409) return 'conflict'
    if (cause.status === 403) return 'forbidden'
  }
  return 'saveError'
}

/**
 * Personal Contacts defaults, stored by Core per user and workspace. A default applies when the
 * list is opened without its own sort, grouping or page size in the address; a link that names
 * one keeps it.
 */
export function ContactsPreferences({ value, choices, save, disabled = false }: Props) {
  const t = useTranslations('crm.contactsV2.preferences')
  const ti = useTranslations('crm.contactsV2.index')
  const [draft, setDraft] = useState(value)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const ready = choices === 'ready'

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPending(true)
    setError(null)
    setSaved(false)
    try {
      await save(ready ? draft : { ...draft, sort: null, group: null, pageSize: null, rail: null })
      setSaved(true)
    } catch (cause) {
      setError(t(errorKey(cause)))
    } finally {
      setPending(false)
    }
  }

  const select = <T extends string | number>(
    id: string,
    label: string,
    current: T | null,
    options: readonly T[],
    optionLabel: (option: T) => string,
    onChange: (next: T | null) => void
  ) => (
    <Select
      value={current === null ? NOT_CHOSEN : String(current)}
      disabled={disabled || pending}
      onValueChange={(raw) => onChange(options.find((option) => String(option) === raw) ?? null)}
    >
      <Field className={styles.fill} label={label}>
        <SelectTrigger id={id} fill>
          <SelectValue />
        </SelectTrigger>
      </Field>
      <SelectContent>
        <SelectItem value={NOT_CHOSEN}>{t('notChosen')}</SelectItem>
        {options.map((option) => (
          <SelectItem key={String(option)} value={String(option)}>
            {optionLabel(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

  return (
    <form onSubmit={submit} aria-label={t('title')} aria-busy={pending} className={styles.form}>
      <Field label={t('quietAfter')}>
        <Input
          type="number"
          min={14}
          max={365}
          value={draft.quietAfterDays}
          onChange={(event) => setDraft({ ...draft, quietAfterDays: Number(event.target.value) })}
          disabled={disabled || pending}
        />
      </Field>
      {ready ? (
        <>
          {select(
            'contacts-default-sort',
            t('sort'),
            draft.sort,
            CONTACTS_SORTS as readonly ContactsSort[],
            (option) => ti(`sort.${option}`),
            (sort) => setDraft({ ...draft, sort })
          )}
          {select(
            'contacts-default-group',
            t('group'),
            draft.group,
            GROUPS,
            (option) => ti(`structures.${option}`),
            (group) => setDraft({ ...draft, group })
          )}
          {select(
            'contacts-default-page-size',
            t('pageSize'),
            draft.pageSize,
            [25, 50, 100] as const,
            (option) => String(option),
            (pageSize) => setDraft({ ...draft, pageSize })
          )}
          {select(
            'contacts-default-rail',
            t('rail'),
            draft.rail,
            ['expanded', 'collapsed'] as const,
            (option) => t(`railOption.${option}`),
            (rail) => setDraft({ ...draft, rail })
          )}
          <p className={styles.hint}>{t('appliesWhen')}</p>
        </>
      ) : (
        <p role="note" className={styles.hint}>
          {t('listDefaultsPending')}
        </p>
      )}
      <Button
        type="submit"
        disabled={disabled || pending || draft.quietAfterDays < 14 || draft.quietAfterDays > 365}
      >
        {t('save')}
      </Button>
      {saved ? <StateNotice kind="empty" message={t('saved')} /> : null}
      {error ? <StateNotice kind="error" message={error} /> : null}
    </form>
  )
}
