'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Combobox } from '@/design-system'
import { getContactFilterOptions, getContactById, type Contact } from '@/lib/api/contacts'

interface ContactOption {
  id: string
  first_name: string
  last_name: string
  email?: string | null
}

interface RemoteContactComboboxProps {
  value: string
  onChange: (value: string) => void
  initialContacts: ContactOption[]
  className?: string
  placeholder?: string
  includeAll?: boolean
  excludedIds?: string[]
}

function toContactOption(contact: Contact): ContactOption {
  return {
    id: contact.id,
    first_name: contact.first_name,
    last_name: contact.last_name,
    email: contact.contacts?.email ?? null,
  }
}

export function RemoteContactCombobox({
  value,
  onChange,
  initialContacts,
  className,
  placeholder,
  includeAll = true,
  excludedIds = [],
}: RemoteContactComboboxProps) {
  const t = useTranslations('crm.contactsV2')
  const [search, setSearch] = useState('')
  const [contacts, setContacts] = useState(initialContacts)

  useEffect(() => {
    setContacts(initialContacts)
  }, [initialContacts])

  useEffect(() => {
    if (!value || value === 'all' || initialContacts.some((contact) => contact.id === value)) return
    let cancelled = false
    void getContactById(value)
      .then((contact) => {
        if (!cancelled) {
          setContacts((current) => [
            toContactOption(contact),
            ...current.filter((currentContact) => currentContact.id !== contact.id),
          ])
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [initialContacts, value])

  useEffect(() => {
    const query = search.trim()
    if (!query) {
      setContacts(initialContacts)
      return
    }

    let cancelled = false
    const timer = setTimeout(() => {
      void getContactFilterOptions({ contactSearch: query, limit: 25 })
        .then((response) => {
          if (!cancelled) setContacts(response.contacts)
        })
        .catch(() => undefined)
    }, 200)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [initialContacts, search])

  const options = useMemo(
    () => [
      ...(includeAll ? [{ value: 'all', label: t('rail.all') }] : []),
      ...contacts
        .filter((contact) => !excludedIds.includes(contact.id))
        .map((contact) => {
          const name =
            `${contact.first_name} ${contact.last_name}`.trim() ||
            t('detail3.relationships.unnamed')
          return {
            value: contact.id,
            label: name,
            description: contact.email || undefined,
            searchText: `${name} ${contact.email || ''}`.trim(),
          }
        }),
    ],
    [contacts, excludedIds, includeAll, t]
  )

  return (
    <Combobox
      options={options}
      value={value || null}
      onValueChange={(next) => onChange(next ?? '')}
      inputValue={search}
      onInputValueChange={setSearch}
      label={t('contact')}
      placeholder={placeholder ?? t('pickerPlaceholder')}
      searchLabel={t('search')}
      searchPlaceholder={t('search')}
      emptyMessage={t('pickerEmpty')}
      className={className}
    />
  )
}
