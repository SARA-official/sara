'use client'

import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  type IconName,
} from '@/design-system'
import type { ContactsV2Detail, ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  addContactAddress,
  addContactChannel,
  endContactAddress,
  endContactChannel,
  undoContactAddress,
  undoContactChannel,
  updateContactAddress,
  updateContactChannel,
  type ContactAddressRow,
  type ContactChannelRow,
} from '@/lib/api/contacts-channels'
import { useContactChannels } from '@/lib/queries/contacts-channels'
import { invalidateContactChannels } from '@/lib/queries/contacts-channels'
import {
  AddressSheet,
  ChannelSheet,
  ConfirmDialog,
  type ChannelConfirm,
  type ChannelForm,
  type ChannelFormsOwnerAdapter,
  type ChannelType,
} from './ChannelForms'
import { DetailCard, Disclosure, TextAction } from '../DetailBlocks'
import { FactList, type FactRow } from './FactList'
import { formatDate } from './LinkedSection'
import {
  describeChannelFailure,
  matchAddress,
  matchChannel,
  type ChannelAction,
  type DetailChannel,
} from './channel-editing'
import { channelLabel, channelMarkers, safeHref } from './format'
import local from './data.module.css'

const ACTION_ICON: Record<ChannelAction, IconName> = {
  edit: 'action.edit',
  primary: 'action.favourite',
  end: 'action.collapse',
  undo: 'action.delete',
}

const COPY = 'crm.contactsV2.detail3.data'

function RowMenu({
  name,
  actions,
  onAction,
}: {
  name: string
  actions: readonly ChannelAction[]
  onAction: (action: ChannelAction) => void
}) {
  const t = useTranslations(COPY)
  if (!actions.length) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          iconOnly
          icon="action.more"
          variant="ghost"
          size="2xs"
          aria-label={t('channels.menu.label', { value: name })}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map((action) => (
          <DropdownMenuItem
            key={action}
            icon={ACTION_ICON[action]}
            variant={action === 'undo' ? 'danger' : 'primary'}
            onSelect={() => onAction(action)}
          >
            {t(`channels.menu.${action}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ChannelValue({ channel }: { channel: DetailChannel }) {
  if (channel.type === 'phone')
    return (
      <a href={`tel:${channel.normalized_value}`} className={local.link}>
        {channel.value}
      </a>
    )
  const href = channel.type === 'url' ? safeHref(channel.value) : null
  if (href)
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={local.link}>
        {channel.value}
      </a>
    )
  // Email stays text: writing goes through the composer in the page head, not `mailto:`.
  return <>{channel.value}</>
}

// ── The card ──────────────────────────────────────────────────────────────────────────────────

/** What Core says about the channel list's completeness, as sentences; nothing when complete. */
const CHANNEL_NOTES: Record<string, string> = {
  legacy_backfill_incomplete: 'channelsNotReconciled',
  source_visibility_limited: 'channelsHiddenSources',
  channel_source_unavailable: 'channelsRecordOnly',
  // Written by Core builds before the channel coverage was computed.
  source_links_unbound: 'sourcesUnbound',
}

/**
 * Everything the contact is reachable at: the values the detail read shows, each with what Core
 * offers for it (edit, make primary, end, remove a mistaken entry), the values that ended as
 * history, and the note that says what is still missing and why.
 */
export function ContactReachable({
  read,
  detail,
  onChanged,
}: {
  read: ContactsV2DetailRead
  detail: ContactsV2Detail
  onChanged?: () => void
}) {
  const t = useTranslations(COPY)
  const locale = useLocale()
  const notRecorded = t('notRecorded')
  const queryClient = useQueryClient()
  const channels = useContactChannels(read, detail.id, detail.capability.read)
  const [form, setForm] = useState<ChannelForm | null>(null)
  const [confirm, setConfirm] = useState<ChannelConfirm | null>(null)
  const data = channels.data
  const version = data?.record_version ?? detail.record_version
  const adds = data?.actions ?? []
  const reread = () => onChanged?.()
  const owner: ChannelFormsOwnerAdapter = {
    recordId: detail.id,
    refresh: async () => {
      await invalidateContactChannels(queryClient, read, detail.id)
    },
    describeFailure: (error) => describeChannelFailure(error, detail.id),
    addChannel: (body) => addContactChannel(detail.id, body),
    updateChannel: (id, body) => updateContactChannel(detail.id, id, body),
    endChannel: (id, expectedVersion) => endContactChannel(detail.id, id, expectedVersion),
    undoChannel: (id, expectedVersion) => undoContactChannel(detail.id, id, expectedVersion),
    addAddress: (body) => addContactAddress(detail.id, body),
    updateAddress: (id, body) => updateContactAddress(detail.id, id, body),
    endAddress: (id, expectedVersion) => endContactAddress(detail.id, id, expectedVersion),
    undoAddress: (id, expectedVersion) => undoContactAddress(detail.id, id, expectedVersion),
  }

  const rowFor = (channel: DetailChannel) => matchChannel(data, channel)
  const actionsFor = (row: ContactChannelRow | ContactAddressRow | null): ChannelAction[] =>
    (row?.actions ?? []) as ChannelAction[]
  const openAction = (
    action: ChannelAction,
    target: 'channel' | 'address',
    row: ContactChannelRow | ContactAddressRow
  ) => {
    // "Make primary" opens the same form with the box already ticked: one save, nothing hidden.
    if (action === 'edit' || action === 'primary') {
      const makePrimary = action === 'primary'
      return setForm(
        target === 'channel'
          ? { kind: 'channel-edit', row: row as ContactChannelRow, makePrimary }
          : { kind: 'address-edit', row: row as ContactAddressRow, makePrimary }
      )
    }
    return setConfirm({
      action,
      target,
      id: row.id,
      value: row.value_raw,
      primary: row.primary,
    })
  }

  const channelRows = (type: ChannelType): FactRow[] =>
    detail.channels
      .filter((channel) => channel.type === type)
      .map((channel) => {
        const row = rowFor(channel)
        return {
          key: channel.id,
          label: channelLabel(channel, t),
          value: (
            <span className={local.value}>
              <ChannelValue channel={channel} />
              <span className={local.marker}> · {channelMarkers(channel, t).join(' · ')}</span>
              {row ? (
                <RowMenu
                  name={channel.value}
                  actions={actionsFor(row)}
                  onAction={(action) => openAction(action, 'channel', row)}
                />
              ) : null}
            </span>
          ),
        }
      })

  const linkedin = detail.linkedin_url?.trim() ? detail.linkedin_url.trim() : null
  const linkedinHref = safeHref(linkedin)
  const addresses = detail.postal_addresses ?? []
  const rows: FactRow[] = [
    ...(channelRows('email').length
      ? channelRows('email')
      : [{ key: 'email', label: t('channelType.email'), value: null, fallback: notRecorded }]),
    ...(channelRows('phone').length
      ? channelRows('phone')
      : [{ key: 'phone', label: t('channelType.phone'), value: null, fallback: notRecorded }]),
    {
      key: 'linkedin',
      label: t('linkedin'),
      value: linkedin ? (
        linkedinHref ? (
          <a href={linkedinHref} target="_blank" rel="noopener noreferrer" className={local.link}>
            {linkedin.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '')}
          </a>
        ) : (
          linkedin
        )
      ) : null,
      fallback: notRecorded,
    },
    ...(addresses.length
      ? addresses.map((address, index) => {
          const row = matchAddress(data, address)
          return {
            key: `address-${index}`,
            label: t('address'),
            value: (
              <span className={local.value}>
                <span className={local.pre}>{address}</span>
                {row ? (
                  <RowMenu
                    name={address}
                    actions={actionsFor(row)}
                    onAction={(action) => openAction(action, 'address', row)}
                  />
                ) : null}
              </span>
            ),
          }
        })
      : [{ key: 'address', label: t('address'), value: null, fallback: notRecorded }]),
    ...channelRows('url'),
  ]

  // Core computes the channel coverage; each gap it names becomes one precise sentence.
  const notes = [
    ...new Set(
      read.coverage.reason_codes.flatMap((code) =>
        CHANNEL_NOTES[code] ? [CHANNEL_NOTES[code]] : []
      )
    ),
  ]
  const ended = [
    ...(data?.channels ?? [])
      .filter((row) => row.valid_to !== null)
      .map((row) => ({ id: row.id, value: row.value_raw, at: row.valid_to, actions: row.actions })),
    ...(data?.postal_addresses ?? [])
      .filter((row) => row.valid_to !== null)
      .map((row) => ({ id: row.id, value: row.value_raw, at: row.valid_to, actions: row.actions })),
  ]
  const addMenu: ReactNode = adds.length ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TextAction>{t('channels.add')}</TextAction>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {adds.includes('channel.add')
          ? (['email', 'phone', 'url'] as const).map((type) => (
              <DropdownMenuItem
                key={type}
                icon="action.create"
                onSelect={() => setForm({ kind: 'channel-add', type })}
              >
                {t(`channels.addType.${type}`)}
              </DropdownMenuItem>
            ))
          : null}
        {adds.includes('postal_address.add') ? (
          <DropdownMenuItem icon="action.create" onSelect={() => setForm({ kind: 'address-add' })}>
            {t('channels.addType.address')}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null

  const hasPrimaryChannel = (type: ChannelType) =>
    (data?.channels ?? []).some((row) => row.valid_to === null && row.type === type && row.primary)
  const hasPrimaryAddress = (data?.postal_addresses ?? []).some(
    (row) => row.valid_to === null && row.primary
  )

  return (
    <DetailCard title={t('reachable')} action={addMenu}>
      <FactList rows={rows} />
      {notes.map((key) => (
        <p key={key} className={local.status}>
          {t(key)}
        </p>
      ))}
      {/* Why this card offers no action, from Core's own answer. The role is already said once
          by the identity card above, so only the record's own state is repeated here. */}
      {data?.write_reason_code === 'contact_in_trash' ||
      data?.write_reason_code === 'contact_merged' ? (
        <p className={local.status}>{t(`channels.readOnly.${data.write_reason_code}`)}</p>
      ) : null}
      {channels.isError ? (
        <p className={local.status} role="status">
          {t('channels.loadFailed')}
        </p>
      ) : null}
      {ended.length ? (
        <Disclosure variant="plain" title={t('channels.history.title')} count={ended.length}>
          <ul className={local.historyList}>
            {ended.map((row) => (
              <li key={row.id} className={local.historyRow}>
                <span className={local.value}>{row.value}</span>
                <span className={local.marker}>
                  {row.at
                    ? t('channels.history.endedAt', {
                        date: formatDate(locale, row.at) ?? row.at,
                      })
                    : ''}
                </span>
                {row.actions?.length ? (
                  <RowMenu
                    name={row.value}
                    actions={row.actions as ChannelAction[]}
                    onAction={() =>
                      setConfirm({
                        action: 'undo',
                        target: (data?.channels ?? []).some((entry) => entry.id === row.id)
                          ? 'channel'
                          : 'address',
                        id: row.id,
                        value: row.value,
                        primary: false,
                      })
                    }
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      {form?.kind === 'channel-add' || form?.kind === 'channel-edit' ? (
        <ChannelSheet
          owner={owner}
          form={form}
          version={version}
          hasPrimary={hasPrimaryChannel(form.kind === 'channel-add' ? form.type : form.row.type)}
          onClose={() => setForm(null)}
          onChanged={reread}
        />
      ) : null}
      {form?.kind === 'address-add' || form?.kind === 'address-edit' ? (
        <AddressSheet
          owner={owner}
          form={form}
          version={version}
          hasPrimary={hasPrimaryAddress}
          onClose={() => setForm(null)}
          onChanged={reread}
        />
      ) : null}
      {confirm ? (
        <ConfirmDialog
          owner={owner}
          confirm={confirm}
          version={version}
          onClose={() => setConfirm(null)}
          onChanged={reread}
        />
      ) : null}
    </DetailCard>
  )
}
