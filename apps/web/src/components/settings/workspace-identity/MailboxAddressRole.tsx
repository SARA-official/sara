'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  InfoPopover,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import styles from './MailboxAddressRole.module.css'

export type MailboxAddressRoleValue = 'own' | 'test_sender'

/** Displays the existing OwnIdentityService role; it never infers ownership from a domain. */
export function MailboxAddressRole({
  address,
  role,
  loading,
  saving,
  disabled,
  error,
  inline = false,
  onChange,
  onRetry,
}: {
  address: string
  role: MailboxAddressRoleValue | null
  loading: boolean
  saving: boolean
  disabled: boolean
  error: string | null
  /** In a settings group: the (i) stands beside the field and the group owns the spacing. */
  inline?: boolean
  onChange: (role: MailboxAddressRoleValue) => void
  onRetry: () => void
}) {
  const id = useId()
  const t = useTranslations('settings.integrationsPage.integration.addressRole')
  const state =
    error ??
    (saving
      ? t('saving')
      : loading
        ? t('loading')
        : role
          ? t(role === 'own' ? 'own' : 'testSender')
          : t('choose'))
  return (
    <div className={styles.root} data-inline={inline || undefined} data-mailbox-address-role={address}>
      <Label htmlFor={id}>{t('label')}</Label>
      <div className={styles.controls}>
        <Select
          value={role ?? ''}
          disabled={disabled || loading || saving}
          onValueChange={(value) => {
            if (value === 'own' || value === 'test_sender') onChange(value)
          }}
        >
          <SelectTrigger
            id={id}
            size={inline ? 'sm' : 'md'}
            aria-label={t('namedLabel', { address })}
            aria-busy={loading || saving}
          >
            <SelectValue placeholder={t('choose')} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="own">{t('own')}</SelectItem>
            <SelectItem value="test_sender">{t('testSender')}</SelectItem>
          </SelectContent>
        </Select>
        <InfoPopover label={t('namedLabel', { address })}>
          <p role="status" className={styles.state}>{state}</p>
          {error ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={loading || saving}
              onClick={onRetry}
            >
              {t('retry')}
            </Button>
          ) : null}
        </InfoPopover>
      </div>
    </div>
  )
}
