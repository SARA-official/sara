'use client'

import { useState, useEffect } from 'react'
import { useTranslations } from 'next-intl'
import { Combobox } from '@/design-system'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { getCurrentTenantId } from '@/lib/api/current-tenant'

interface Contact {
  id: string
  is_internal: boolean
  first_name: string
  last_name: string
  contacts?: {
    email?: string
    role?: string
  }
}

interface ContactComboboxProps {
  value: string
  onChange: (value: string) => void
  excludeContactId?: string
  placeholder?: string
  disabled?: boolean
  className?: string
}

export function ContactCombobox({
  value,
  onChange,
  excludeContactId,
  placeholder,
  disabled = false,
  className,
}: ContactComboboxProps) {
  const t = useTranslations('crm.contactsV2')
  const [contacts, setContacts] = useState<Contact[]>([])
  const [loading, setLoading] = useState(true)

  // Fetch contacts when component mounts
  useEffect(() => {
    const fetchContacts = async () => {
      setLoading(true)
      try {
        const baseUrl = getApiBaseUrl()
        const tenantId = await getCurrentTenantId()
        if (!tenantId) {
          throw new Error('No current tenant found')
        }

        // This relationship picker needs both activity states. The existing unsealed reader
        // validates activity and returns bounded pages; the sealed legacy route stays unchanged.
        let allContacts: Contact[] = []
        let page = 1
        let hasMore = true
        while (hasMore) {
          const contactsResponse = await fetch(
            `${baseUrl}/api/contacts-enhanced/?tenant_id=${tenantId}&page=${page}&pageSize=100&activity=all`,
            { headers: await getAuthHeaders() }
          )
          if (!contactsResponse.ok) throw new Error('Failed to fetch contacts')
          const contactsData = await contactsResponse.json()
          if (!Array.isArray(contactsData.people)) throw new Error('Invalid contacts response')
          allContacts.push(...contactsData.people)
          hasMore = contactsData.hasNextPage === true
          page += 1
        }

        // Filter out excluded contact if specified
        if (excludeContactId) {
          allContacts = allContacts.filter((contact: Contact) => contact.id !== excludeContactId)
        }

        setContacts(allContacts)
      } catch (err) {
        console.error('Error fetching contacts:', err)
      } finally {
        setLoading(false)
      }
    }

    fetchContacts()
  }, [excludeContactId])

  const selected = contacts.find((contact) => contact.id === value)
  const fullName = (contact: Contact) =>
    [contact.first_name, contact.last_name].filter(Boolean).join(' ')
  const options = contacts
    .filter((contact) => !contact.is_internal)
    .map((contact) => ({
      value: contact.id,
      label: fullName(contact),
      searchText: [contact.contacts?.email, contact.contacts?.role].filter(Boolean).join(' '),
    }))

  return (
    <div className={className}>
      <Combobox
        options={options}
        value={value || null}
        onValueChange={(next) => onChange(next ?? '')}
        label={t('contact')}
        placeholder={
          selected?.is_internal ? fullName(selected) : (placeholder ?? t('pickerPlaceholder'))
        }
        searchLabel={t('search')}
        searchPlaceholder={t('search')}
        emptyMessage={t('pickerEmpty')}
        loading={loading}
        disabled={disabled}
      />
    </div>
  )
}
