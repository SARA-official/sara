'use client'

import { useRef, useState, type ChangeEvent } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Alert, Badge, Button, PanelCard, StateNotice } from '@/design-system'
import {
  addCompanyAddress,
  addCompanyPhone,
  CompanyProfileApiError,
  endCompanyAddress,
  endCompanyPhone,
  type CompanyProfile,
  type CompanyProfileAddress,
  type CompanyProfilePhone,
  updateCompanyAddress,
  updateCompanyPhone,
  uploadCompanyLogo,
} from '@/lib/api/company-profile'
import {
  AddressSheet,
  ChannelSheet,
  ConfirmDialog,
  type ChannelConfirm,
  type ChannelForm,
  type ChannelFormsOwnerAdapter,
} from '@/features/contacts/detail/data/ChannelForms'
import { type ChannelFailure } from '@/features/contacts/detail/data/channel-editing'
import type { AddressBody, ChannelAddBody, ChannelUpdateBody } from '@/lib/api/contacts-channels'
import panelStyles from './detail-panels.module.css'
import styles from './company-profile-panel.module.css'

export function CompanyProfilePanel({
  companyId,
  profile,
  onChanged,
}: {
  companyId: string
  profile: CompanyProfile
  onChanged?: () => void
}) {
  const t = useTranslations('crm.companiesWorkspace.profile')
  const router = useRouter()
  const fileInput = useRef<HTMLInputElement>(null)
  const [form, setForm] = useState<ChannelForm | null>(null)
  const [confirm, setConfirm] = useState<ChannelConfirm | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const activeAddresses = profile.addresses.filter((row) => row.valid_to === null)
  const activePhones = profile.phones.filter((row) => row.valid_to === null)

  const owner: ChannelFormsOwnerAdapter = {
    recordId: companyId,
    defaultCountryCode: 'AT',
    refresh: async () => {
      onChanged?.()
      router.refresh()
    },
    describeFailure: (error: unknown): ChannelFailure => {
      if (!(error instanceof CompanyProfileApiError)) {
        return { key: 'failed', reload: false, contactId: null, canConfirm: false }
      }
      const key =
        error.code === 'stale' || error.code === 'COMPANY_PROFILE_STALE'
          ? 'stale'
          : error.code === 'COMPANY_PROFILE_ALREADY_LINKED'
            ? 'alreadyLinked'
            : error.code === 'not_found' || error.status === 404
              ? 'gone'
              : error.code === 'invalid_request' || error.code === 'invalid_value'
                ? 'invalidValue'
                : error.code === 'network'
                  ? 'network'
                  : 'failed'
      return { key, reload: key === 'stale' || key === 'gone', contactId: null, canConfirm: false }
    },
    addChannel: (body: ChannelAddBody) => {
      if (body.type !== 'phone')
        throw new CompanyProfileApiError(
          400,
          'invalid_value',
          'Only company phones are supported here'
        )
      return addCompanyPhone(companyId, {
        value: body.value_raw,
        label: body.label,
        primary: body.primary,
        verified: body.verified,
      })
    },
    updateChannel: (id: string, body: ChannelUpdateBody) => {
      const row = activePhones.find((phone) => phone.id === id)
      if (!row)
        throw new CompanyProfileApiError(409, 'stale', 'Reload company profile before saving')
      return updateCompanyPhone(companyId, id, {
        label: body.label,
        primary: body.primary,
        verified: body.verified,
        expected_current_fingerprint: row.current_fingerprint,
      })
    },
    endChannel: (id: string, _version: number) => endCompanyPhone(companyId, id),
    undoChannel: async () => {
      throw new CompanyProfileApiError(
        409,
        'invalid_request',
        'Company profile values are kept as history'
      )
    },
    addAddress: (body: AddressBody) =>
      addCompanyAddress(companyId, { ...body, line_1: body.line_1 ?? null }),
    updateAddress: (id: string, body: AddressBody) => {
      const row = activeAddresses.find((address) => address.id === id)
      if (!row)
        throw new CompanyProfileApiError(409, 'stale', 'Reload company profile before saving')
      return updateCompanyAddress(companyId, id, {
        ...body,
        line_1: body.line_1 === undefined ? row.line_1 : body.line_1,
        expected_current_fingerprint: row.current_fingerprint,
      })
    },
    endAddress: (id: string, _version: number) => endCompanyAddress(companyId, id),
    undoAddress: async () => {
      throw new CompanyProfileApiError(
        409,
        'invalid_request',
        'Company profile values are kept as history'
      )
    },
  }

  const changed = () => {
    onChanged?.()
    router.refresh()
  }

  async function uploadLogo(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUploading(true)
    setUploadError(null)
    try {
      await uploadCompanyLogo(companyId, file, profile.logo_asset_id)
      changed()
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : t('uploadFailed'))
    } finally {
      setUploading(false)
    }
  }

  const askToEnd = (
    target: 'channel' | 'address',
    row: CompanyProfilePhone | CompanyProfileAddress
  ) => setConfirm({ action: 'end', target, id: row.id, value: row.value_raw, primary: row.primary })

  return (
    <section className={styles.panel} aria-label={t('title')}>
      <PanelCard
        title={t('title')}
        as="h3"
        description={t('description')}
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={() => setForm({ kind: 'address-add' })}>
              {t('addAddress')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setForm({ kind: 'channel-add', type: 'phone' })}
            >
              {t('addPhone')}
            </Button>
          </>
        }
      />

      <PanelCard
        title={t('logo')}
        as="h3"
        icon="entity.image"
        description={profile.logo_asset ? profile.logo_asset.original_filename : t('logoInitials')}
        actions={
          <>
            <input // design-guard-allow: hidden native file input behind the canonical upload button
              ref={fileInput}
              className="sr-only"
              type="file"
              tabIndex={-1}
              aria-label={t('uploadLogo')}
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/x-icon,image/vnd.microsoft.icon,image/svg+xml"
              onChange={(event) => void uploadLogo(event)}
            />
            <Button
              variant="secondary"
              size="sm"
              leadingIcon="action.upload"
              loading={uploading}
              onClick={() => fileInput.current?.click()}
            >
              {t('uploadLogo')}
            </Button>
          </>
        }
      >
        {uploadError ? <Alert tone="danger" density="compact" description={uploadError} /> : null}
      </PanelCard>

      <PanelCard
        title={t('addresses')}
        as="h3"
        icon="entity.location"
        aside={activeAddresses.length || undefined}
      >
        {activeAddresses.length ? (
          <ul className={panelStyles.rows}>
            {activeAddresses.map((row) => (
              <li key={row.id} className={styles.entry}>
                <div className={styles.value}>
                  <span>{row.value_raw}</span>
                  {row.label ? <span className={panelStyles.rowMeta}>{row.label}</span> : null}
                  {row.primary ? (
                    <Badge size="xs" tone="info" icon={false}>
                      {t('primary')}
                    </Badge>
                  ) : null}
                </div>
                <div className={styles.entryActions}>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setForm({ kind: 'address-edit', row })}
                  >
                    {t('edit')}
                  </Button>
                  {!row.primary ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setForm({ kind: 'address-edit', row, makePrimary: true })}
                    >
                      {t('makePrimary')}
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="xs" onClick={() => askToEnd('address', row)}>
                    {t('end')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <StateNotice kind="empty" message={t('emptyAddresses')} />
        )}
      </PanelCard>

      <PanelCard
        title={t('phones')}
        as="h3"
        icon="action.call"
        aside={activePhones.length || undefined}
      >
        {activePhones.length ? (
          <ul className={panelStyles.rows}>
            {activePhones.map((row) => (
              <li key={row.id} className={styles.entry}>
                <div className={styles.value}>
                  <span>{row.value_raw}</span>
                  {row.label ? <span className={panelStyles.rowMeta}>{row.label}</span> : null}
                  {row.primary ? (
                    <Badge size="xs" tone="info" icon={false}>
                      {t('primary')}
                    </Badge>
                  ) : null}
                </div>
                <div className={styles.entryActions}>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setForm({ kind: 'channel-edit', row })}
                  >
                    {t('edit')}
                  </Button>
                  {!row.primary ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setForm({ kind: 'channel-edit', row, makePrimary: true })}
                    >
                      {t('makePrimary')}
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="xs" onClick={() => askToEnd('channel', row)}>
                    {t('end')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <StateNotice kind="empty" message={t('emptyPhones')} />
        )}
      </PanelCard>

      {form?.kind === 'address-add' || form?.kind === 'address-edit' ? (
        <AddressSheet
          owner={owner}
          form={form}
          version={0}
          hasPrimary={activeAddresses.some((row) => row.primary)}
          onClose={() => setForm(null)}
          onChanged={changed}
        />
      ) : null}
      {form?.kind === 'channel-add' || form?.kind === 'channel-edit' ? (
        <ChannelSheet
          owner={owner}
          form={form}
          version={0}
          hasPrimary={activePhones.some((row) => row.primary)}
          onClose={() => setForm(null)}
          onChanged={changed}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          owner={owner}
          confirm={confirm}
          version={0}
          onClose={() => setConfirm(null)}
          onChanged={changed}
        />
      ) : null}
    </section>
  )
}
