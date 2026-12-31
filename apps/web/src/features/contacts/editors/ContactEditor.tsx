'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { ContactsV2Detail, ContactsV2PatchChanges } from '@/lib/api/contacts'
import { patchContactsV2, ContactsV2HttpError } from '@/lib/api/contacts'
import {
  Alert,
  Button,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
  Textarea,
} from '@/design-system'
import { ChannelEditor } from './ChannelEditor'
import { useNarrowViewport } from '@/design-system/utilities/useNarrowViewport'
import styles from './editors.module.css'

type EditableKey =
  | 'first_name'
  | 'last_name'
  | 'title_before'
  | 'title_after'
  | 'nickname'
  | 'gender'
  | 'preferred_language'
  | 'formality'
  | 'role'
  | 'linkedin_url'
  | 'notes'
type FormState = Record<EditableKey, string | null>

const editableKeys: readonly EditableKey[] = [
  'first_name',
  'last_name',
  'title_before',
  'title_after',
  'nickname',
  'gender',
  'preferred_language',
  'formality',
  'role',
  'linkedin_url',
  'notes',
]

/** The form's reading order, as before: titles around the name, then the rest, notes last. */
const FORM_ORDER: readonly EditableKey[] = [
  'title_before',
  'first_name',
  'last_name',
  'title_after',
  'nickname',
  'preferred_language',
  'formality',
  'gender',
  'role',
  'linkedin_url',
  'notes',
]

/**
 * The three fields the database and the contract constrain to a fixed set. They were free text
 * here, so a user could type "weiblich" or "German" and get a refusal from Core they could not
 * have foreseen. A value already stored outside the set is kept and offered as it is: the editor
 * shows what is recorded and never drops it on save.
 */
export const CHOICES = {
  gender: ['male', 'female', 'non-binary', 'other', 'unknown'],
  preferred_language: ['de', 'en', 'fr', 'es', 'it', 'unknown'],
  formality: ['du', 'Sie', 'unknown'],
} as const satisfies Partial<Record<EditableKey, readonly string[]>>

/** "Not chosen" in the pickers; an item value cannot be empty. */
const NOT_CHOSEN = '__none__'

const GENDER_LABEL: Record<string, string> = {
  male: 'male',
  female: 'female',
  'non-binary': 'nonBinary',
  other: 'other',
  unknown: 'unknown',
}

const fieldLabel: Record<EditableKey, string> = {
  title_before: 'titleBefore',
  first_name: 'firstName',
  last_name: 'lastName',
  title_after: 'titleAfter',
  nickname: 'nickname',
  preferred_language: 'language',
  formality: 'formality',
  gender: 'gender',
  role: 'role',
  linkedin_url: 'profileUrl',
  notes: 'notes',
}

function initialState(detail: ContactsV2Detail): FormState {
  return Object.fromEntries(editableKeys.map((key) => [key, detail[key] ?? null])) as FormState
}

export function serializeDirtyFields(initial: FormState, current: FormState): Partial<FormState> {
  const changes: Partial<FormState> = {}
  for (const key of editableKeys) {
    if (initial[key] !== current[key]) changes[key] = current[key]
  }
  return changes
}

/** The version the draft was started from, and the values it showed then. */
interface DraftBase {
  version: number
  values: FormState
}

interface Props {
  detail: ContactsV2Detail
  onSaved: (detail: ContactsV2Detail) => void
  onCancel: () => void
  /** Asks the screen to read the contact again, e.g. after Core reported a newer version. */
  onStale?: () => void
}

/**
 * Edits the contact's own fields. The draft belongs to the version it was started from: a
 * background refresh never overwrites typed input, a newer version elsewhere is shown next to the
 * draft, and a save names that version so Core refuses (409) rather than overwrite someone else.
 */
export function ContactEditor({ detail, onSaved, onCancel, onStale }: Props) {
  const phone = useNarrowViewport()
  const t = useTranslations('crm.contactsV2.editor')
  // The three constrained fields borrow the labels the Data tab already prints, so a value reads
  // the same wherever it is shown and no new copy has to be invented for it.
  const values = useTranslations('crm.contactsV2.detail3.data')
  const header = useTranslations('crm.contactsV2.header')
  const locale = useLocale()
  const [base, setBase] = useState<DraftBase>(() => ({
    version: detail.record_version,
    values: initialState(detail),
  }))
  const [form, setForm] = useState(() => initialState(detail))
  const [failure, setFailure] = useState<'conflict' | 'trashed' | 'forbidden' | 'error' | null>(
    null
  )
  const [saving, setSaving] = useState(false)
  const dirty = useMemo(() => serializeDirtyFields(base.values, form), [base, form])
  const dirtyCount = Object.keys(dirty).length
  const latest = useMemo(() => initialState(detail), [detail])
  const trashed = detail.lifecycle.state === 'trash'

  // A refresh of the same version changes nothing. A newer version replaces an untouched form;
  // with typed input it is only shown beside the draft.
  useEffect(() => {
    if (detail.record_version === base.version || dirtyCount > 0) return
    setBase({ version: detail.record_version, values: latest })
    setForm(latest)
    setFailure(null)
  }, [detail.record_version, latest])

  const newer = detail.record_version !== base.version
  const changedElsewhere = newer
    ? editableKeys.filter((key) => latest[key] !== base.values[key])
    : []

  const set = (key: EditableKey, value: string | null) =>
    setForm((current) => ({ ...current, [key]: value }))

  function rebase() {
    // The current version becomes the base; every field the user changed keeps their value.
    setBase({ version: detail.record_version, values: latest })
    setForm({ ...latest, ...dirty })
    setFailure(null)
  }

  /**
   * The fixed set, plus the value this contact already carries when it is not in it. An older
   * record with `preferred_language: 'pt'` keeps it and can be read; saving does not silently
   * rewrite it to something the list happens to contain.
   */
  const stored = (key: keyof typeof CHOICES): readonly string[] => {
    const current = form[key]
    const options: readonly string[] = CHOICES[key]
    return current && !options.includes(current) ? [current, ...options] : options
  }
  /** What one stored value reads as, in the language of the page. */
  const choiceLabel = (key: keyof typeof CHOICES, value: string) => {
    if (key === 'gender') return values(`genderValue.${GENDER_LABEL[value] ?? 'unknown'}`)
    if (key === 'formality')
      return value === 'du'
        ? header('formalityDu')
        : value === 'Sie'
          ? header('formalitySie')
          : header('formalityUnknown')
    if (value === 'unknown') return header('formalityUnknown')
    try {
      return new Intl.DisplayNames([locale], { type: 'language' }).of(value) ?? value
    } catch {
      return value
    }
  }
  const text = (key: EditableKey) => {
    const elsewhere = changedElsewhere.includes(key)
    const note = elsewhere
      ? latest[key]
        ? t('nowElsewhere', { value: latest[key] ?? '' })
        : t('clearedElsewhere')
      : undefined
    const label = t(fieldLabel[key])
    if (key === 'notes')
      return (
        <Field key={key} label={label} description={note}>
          <Textarea
            autoGrow
            rows={4}
            value={String(form.notes ?? '')}
            onChange={(event) => set('notes', event.target.value || null)}
          />
        </Field>
      )
    if (key in CHOICES)
      return (
        <Select
          key={key}
          disabled={trashed}
          value={String(form[key] || NOT_CHOSEN)}
          onValueChange={(value) => set(key, value === NOT_CHOSEN ? null : value)}
        >
          <Field className={styles.fill} label={label} description={note}>
            <SelectTrigger size="sm" fill>
              <SelectValue />
            </SelectTrigger>
          </Field>
          <SelectContent>
            <SelectItem value={NOT_CHOSEN}>{t('notChosen')}</SelectItem>
            {stored(key as keyof typeof CHOICES).map((value) => (
              <SelectItem key={value} value={value}>
                {choiceLabel(key as keyof typeof CHOICES, value)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )
    return (
      <Field key={key} label={label} description={note}>
        <Input
          size="sm"
          value={String(form[key] ?? '')}
          onChange={(event) => set(key, event.target.value || null)}
        />
      </Field>
    )
  }

  async function save() {
    setFailure(null)
    setSaving(true)
    try {
      const result = await patchContactsV2(detail.id, dirty as ContactsV2PatchChanges, base.version)
      if (result.contact) onSaved(result.contact)
    } catch (caught) {
      // Nothing was saved; the draft stays exactly as typed.
      if (caught instanceof ContactsV2HttpError && caught.status === 409) {
        setFailure(caught.code === 'CONTACT_IN_TRASH' ? 'trashed' : 'conflict')
        onStale?.()
      } else if (caught instanceof ContactsV2HttpError && caught.status === 403) {
        setFailure('forbidden')
      } else setFailure('error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      {trashed ? (
        <Alert tone="warning" density="compact" role="alert">
          <span>{t('trashed')}</span>
        </Alert>
      ) : null}
      {newer && dirtyCount > 0 && !trashed ? (
        <Alert tone="warning" density="compact" role="alert">
          <div className={styles.noticeRow}>
            <span>{t('changedElsewhere', { count: changedElsewhere.length })}</span>
            <Button variant="neutral" size="sm" onClick={rebase}>
              {t('rebase')}
            </Button>
          </div>
        </Alert>
      ) : null}
      <fieldset disabled={trashed}>
        <legend className={phone ? 'sr-only' : undefined}>{t('title')}</legend>
        {FORM_ORDER.map((key) => text(key))}
      </fieldset>
      <ChannelEditor channels={detail.channels} postalAddresses={detail.postal_addresses} />
      {failure === 'conflict' ? <StateNotice kind="error" message={t('conflict')} /> : null}
      {failure === 'trashed' && !trashed ? (
        <StateNotice kind="error" message={t('trashed')} />
      ) : null}
      {failure === 'forbidden' ? <StateNotice kind="error" message={t('forbidden')} /> : null}
      {failure === 'error' ? <StateNotice kind="error" message={t('error')} /> : null}
      <div className={styles.actions}>
        <Button type="submit" disabled={dirtyCount === 0 || saving || trashed}>
          {t('save')}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  )
}
