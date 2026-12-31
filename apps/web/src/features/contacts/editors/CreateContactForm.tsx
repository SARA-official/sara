'use client'

import { useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Field, Input, StateNotice } from '@/design-system'
import { ContactsV2HttpError, createContactsV2 } from '@/lib/api/contacts'
import styles from './editors.module.css'

interface Props {
  onCreated: (id: string | null) => void | Promise<void>
  onCancel: () => void
}

/** The one create path for Contacts v2. Core owns tenant, identity and duplicate handling. */
export function CreateContactForm({ onCreated, onCancel }: Props) {
  const t = useTranslations('crm.contactsV2.index.create')
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [role, setRole] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!firstName.trim()) {
      setError(t('firstNameRequired'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await createContactsV2({
        first_name: firstName.trim(),
        last_name: lastName.trim(),
        email: email.trim() || null,
        phone: phone.trim() || null,
        role: role.trim() || null,
      })
      const created =
        result.contact?.id ??
        result.affected_entities.find(
          (entity) => entity.kind === 'contact' || entity.kind === 'person'
        )?.id ??
        null
      await onCreated(created)
    } catch (caught) {
      setError(
        caught instanceof ContactsV2HttpError && caught.status === 400
          ? t('invalid')
          : caught instanceof ContactsV2HttpError && caught.status === 409
            ? t('conflict')
            : t('error')
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} className={styles.form} noValidate>
      <div className={styles.pair}>
        <Field label={t('firstName')} required requiredText={t('required')}>
          <Input
            value={firstName}
            onChange={(event) => setFirstName(event.target.value)}
            autoFocus
            autoComplete="given-name"
          />
        </Field>
        <Field label={t('lastName')}>
          <Input
            value={lastName}
            onChange={(event) => setLastName(event.target.value)}
            autoComplete="family-name"
          />
        </Field>
      </div>
      <Field label={t('email')}>
        <Input
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          autoComplete="email"
        />
      </Field>
      <Field label={t('phone')}>
        <Input
          type="tel"
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          autoComplete="tel"
        />
      </Field>
      <Field label={t('role')}>
        <Input
          value={role}
          onChange={(event) => setRole(event.target.value)}
          autoComplete="organization-title"
        />
      </Field>
      {error ? <StateNotice kind="error" message={error} /> : null}
      <div className={styles.actions} data-align="end">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={saving}>
          {saving ? t('saving') : t('save')}
        </Button>
      </div>
    </form>
  )
}
