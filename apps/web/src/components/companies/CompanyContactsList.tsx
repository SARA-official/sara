'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  PanelCard,
  SaraIcon,
} from '@/design-system'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { addContactToCompany } from '@/lib/api/companies'
import { RemoteContactCombobox } from '@/components/contacts/RemoteContactCombobox'
import { CountedTitle } from './detail/PanelParts'
import styles from './detail/detail-panels.module.css'

interface Contact {
  id: string
  first_name: string
  last_name: string
  email?: string | null
  phone?: string | null
  role_title?: string | null
  department?: string | null
  is_primary?: boolean
}

interface CompanyContactsListProps {
  companyId: string
  companyName?: string
  companyDomain?: string | null
  contacts: Contact[]
  allContacts: Array<{
    id: string
    first_name: string
    last_name: string
    email?: string | null
  }>
  tenantId: string
}

export function CompanyContactsList({
  companyId,
  companyDomain,
  contacts,
  allContacts,
  tenantId,
}: CompanyContactsListProps) {
  const router = useRouter()
  const t = useTranslations('crm.companiesWorkspace')
  const [isAdding, setIsAdding] = useState(false)
  const [selectedContactId, setSelectedContactId] = useState('')
  const [roleTitle, setRoleTitle] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isLinkingDomain, setIsLinkingDomain] = useState(false)
  const [pendingRemoval, setPendingRemoval] = useState<Contact | null>(null)
  const [isRemoving, setIsRemoving] = useState(false)

  const handleAddContact = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedContactId) return

    setIsSubmitting(true)
    setError(null)

    try {
      await addContactToCompany(companyId, selectedContactId, {
        role_title: roleTitle || undefined,
        tenant_id: tenantId,
      })

      setIsAdding(false)
      setSelectedContactId('')
      setRoleTitle('')
      router.refresh()
    } catch (err: any) {
      setError(err.message)
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleRemoveContact = async () => {
    if (!pendingRemoval) return
    setIsRemoving(true)
    setError(null)
    try {
      const response = await fetch(
        `${getApiBaseUrl()}/api/companies/${companyId}/contacts/${pendingRemoval.id}?tenant_id=${tenantId}`,
        {
          method: 'DELETE',
          headers: await getAuthHeaders(),
        }
      )

      if (!response.ok) {
        throw new Error('Failed to remove contact')
      }

      setPendingRemoval(null)
      router.refresh()
    } catch (err: unknown) {
      console.error('Error removing contact:', err)
      setError(err instanceof Error ? err.message : t('contacts.failed'))
    } finally {
      setIsRemoving(false)
    }
  }

  const handleAddByDomain = async () => {
    if (!companyDomain) return
    setIsLinkingDomain(true)
    setError(null)
    try {
      const response = await fetch(
        `${getApiBaseUrl()}/api/companies/${companyId}/contacts/by-domain?tenant_id=${tenantId}`,
        {
          method: 'POST',
          headers: await getAuthHeaders(),
        }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => null as any)
        throw new Error(
          payload?.error?.message || payload?.error || 'Failed to add domain contacts'
        )
      }
      router.refresh()
    } catch (err: any) {
      setError(err.message || t('contacts.failed'))
    } finally {
      setIsLinkingDomain(false)
    }
  }

  const cardActions = (
    <div className={styles.cardActions}>
      {companyDomain ? (
        <Button
          variant="neutral"
          size="sm"
          onClick={handleAddByDomain}
          loading={isLinkingDomain}
          title={t('contacts.domainHint', { domain: companyDomain })}
        >
          {t('contacts.domain', { domain: companyDomain })}
        </Button>
      ) : null}
      <Button
        variant="neutral"
        size="sm"
        leadingIcon="action.addPerson"
        aria-expanded={isAdding}
        onClick={() => setIsAdding(!isAdding)}
      >
        {t('contacts.add')}
      </Button>
    </div>
  )

  return (
    <PanelCard
      title={<CountedTitle title={t('contacts.heading')} count={contacts.length} />}
      icon="entity.contact"
      description={t('contacts.description')}
      actions={cardActions}
    >
      {companyDomain ? (
        <p className={styles.note}>{t('contacts.domainHint', { domain: companyDomain })}</p>
      ) : null}

      {error ? <Alert tone="danger" density="compact" description={error} /> : null}

      {isAdding && (
        <form onSubmit={handleAddContact} className={styles.addForm}>
          <Field label={t('contacts.select')}>
            <RemoteContactCombobox
              value={selectedContactId}
              onChange={setSelectedContactId}
              initialContacts={allContacts}
              excludedIds={contacts.map((contact) => contact.id)}
              includeAll={false}
              placeholder={t('contacts.selectPlaceholder')}
            />
          </Field>

          <Field label={t('contacts.role')}>
            <Input
              id="role"
              type="text"
              value={roleTitle}
              onChange={(event) => setRoleTitle(event.target.value)}
              placeholder={t('contacts.rolePlaceholder')}
            />
          </Field>

          <div className={styles.formActions}>
            <Button
              type="submit"
              size="sm"
              loading={isSubmitting}
              disabled={!selectedContactId}
            >
              {t('contacts.add')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setIsAdding(false)
                setSelectedContactId('')
                setRoleTitle('')
                setError(null)
              }}
            >
              {t('contacts.cancel')}
            </Button>
          </div>
        </form>
      )}

      {contacts.length === 0 ? (
        <EmptyState
          state="empty"
          icon="entity.contact"
          title={t('contacts.empty')}
          description={t('contacts.emptyHint')}
        />
      ) : (
        <ul className={styles.rows}>
          {contacts.map((contact) => (
            <li className={styles.contactRow} key={contact.id}>
              <span className={styles.contactName}>
                <Link href={`/contacts/${contact.id}`} className={styles.rowLink}>
                  {contact.first_name} {contact.last_name}
                  <LinkOpeningMark />
                </Link>
                {contact.is_primary ? (
                  <Badge size="xs" icon="action.favourite">
                    {t('contacts.primary')}
                  </Badge>
                ) : null}
              </span>
              <span className={styles.contactFacts}>
                {contact.role_title ? <span>{contact.role_title}</span> : null}
                {contact.department ? <span>· {contact.department}</span> : null}
                {contact.email ? (
                  <a href={`mailto:${contact.email}`}>
                    <SaraIcon name="field.email" size="xs" decorative />
                    <span>{contact.email}</span>
                  </a>
                ) : null}
                {contact.phone ? (
                  <a href={`tel:${contact.phone}`}>
                    <SaraIcon name="action.call" size="xs" decorative />
                    <span>{contact.phone}</span>
                  </a>
                ) : null}
              </span>
              <Button
                iconOnly
                icon="action.delete"
                variant="ghost"
                size="sm"
                onClick={() => setPendingRemoval(contact)}
                aria-label={t('contacts.removeBody', {
                  name: `${contact.first_name} ${contact.last_name}`,
                })}
              />
            </li>
          ))}
        </ul>
      )}

      <AlertDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open && !isRemoving) setPendingRemoval(null)
        }}
      >
        {pendingRemoval ? (
          <AlertDialogContent
            title={t('contacts.removeTitle')}
            description={t('contacts.removeBody', {
              name: `${pendingRemoval.first_name} ${pendingRemoval.last_name}`,
            })}
            cancelLabel={t('contacts.cancel')}
            confirmLabel={t('contacts.remove')}
            confirmLoading={isRemoving}
            onConfirm={(event) => {
              event.preventDefault()
              void handleRemoveContact()
            }}
          />
        ) : null}
      </AlertDialog>
    </PanelCard>
  )
}
