'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { ChipCombobox, type ChipComboboxChip } from '@/design-system'

import { RECIPIENT_SEARCH_MIN_CHARS, useRecipientSearch } from './useRecipientSearch'

/** What the composer knows about an address: the contact it belongs to. Never invented. */
export interface RecipientInfo {
  name: string
  company: string | null
}
export type RecipientDirectory = Readonly<Record<string, RecipientInfo>>

const ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

export const splitRecipientList = (value: string) =>
  value
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter(Boolean)

interface RecipientFieldProps {
  id: string
  /** Accessible name of the input (To, Cc, Bcc). */
  label: string
  placeholder: string
  /** The comma separated address list the composer stores. */
  value: string
  onChange: (next: string) => void
  directory: RecipientDirectory
  /** A contact was picked from the search: remember its name and company for chips and header. */
  onLearn: (address: string, info: RecipientInfo) => void
  disabled?: boolean
  /** Visible lines of chips; the rest folds into a "+n" chip. */
  maxLines?: number
}

/** One recipient field (To, Cc or Bcc): chips for the addresses, a contact search as you type. */
export function RecipientField({ id, label, placeholder, value, onChange, directory, onLearn, disabled, maxLines }: RecipientFieldProps) {
  const tm = useTranslations('crm.contactsV2.compose.mail')
  const [text, setText] = useState('')
  const search = useRecipientSearch(text, RECIPIENT_SEARCH_MIN_CHARS)
  const addresses = splitRecipientList(value)
  const chips: ChipComboboxChip[] = addresses.map((address) => ({
    value: address,
    label: directory[address.toLowerCase()]?.name ?? address,
    title: address,
  }))

  const notes: string[] = []
  if (search.hasMore) notes.push(tm('recipients.more', { shown: search.contacts + search.withoutAddress, total: search.total ?? 0 }))
  if (search.withoutAddress > 0) notes.push(tm('recipients.noAddress', { count: search.withoutAddress }))

  return (
    <ChipCombobox
      id={id}
      label={label}
      placeholder={placeholder}
      disabled={disabled}
      chips={chips}
      maxLines={maxLines}
      moreLabel={(hidden) => tm('recipients.showMore', { count: hidden })}
      options={search.options}
      inputValue={text}
      onInputValueChange={setText}
      minChars={RECIPIENT_SEARCH_MIN_CHARS}
      loading={search.loading}
      emptyMessage={tm('recipients.empty')}
      errorMessage={search.error ? tm('recipients.error') : undefined}
      retryLabel={tm('recipients.retry')}
      onRetry={search.retry}
      footer={notes.length ? notes.join(' ') : undefined}
      removeLabel={(chip) => tm('toRemove', { name: chip.label })}
      parseText={(raw) => (ADDRESS.test(raw) ? raw : null)}
      onAdd={(address, option) => {
        if (option) {
          const hit = search.hitByAddress.get(address.toLowerCase())
          onLearn(address, { name: option.label, company: hit?.company ?? option.meta ?? null })
        }
        if (addresses.some((existing) => existing.toLowerCase() === address.toLowerCase())) return
        onChange([...addresses, address].join(', '))
      }}
      onRemove={(address) => onChange(addresses.filter((existing) => existing !== address).join(', '))}
    />
  )
}
