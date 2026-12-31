import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import type { AtomicContextResult } from '@/lib/api/atomic-context'
import { RawUnitPages } from '@/features/contacts/detail/dossier/RawUnitPages'
import { EvidencePeek } from '@/features/contacts/shared/EvidencePeek'
import { FeatureSlot } from '@/features/contacts/shared/FeatureSlot'
import type { ContactSlotUiState } from '@/features/contacts/model/ui-types'
import type { WikiSourceCitation } from '@sara/contracts'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

const enCrm = catalogue('crm')
/**
 * The catalogue is read from disk as `Record<string, unknown>`, so a nested key is `unknown` and
 * cannot be handed to `getByText`. This walks the path and states, at the one place it happens,
 * that the value is expected to be a line of copy.
 */
const crmLine = (path: string): string => {
  const value = path
    .split('.')
    .reduce<unknown>(
      (node, key) => (node as Record<string, unknown> | undefined)?.[key],
      enCrm as unknown
    )
  if (typeof value !== 'string') throw new Error(`crm.${path} is not a line of copy`)
  return value
}

const contactId = '10000000-0000-4000-8000-000000000011'
const objectRefId = '10000000-0000-4000-8000-000000000012'

function mount(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
      {ui}
    </NextIntlClientProvider>
  )
}

const baseState: ContactSlotUiState = {
  availability: 'ready',
  binding: 'bound',
  quality: 'complete',
  freshness: 'current',
  request: 'success',
  result: 'nonempty',
}

function slot(state: Partial<ContactSlotUiState>) {
  return (
    <FeatureSlot
      title="Contacts"
      featureId="contacts"
      wave="W09"
      state={{ ...baseState, ...state }}
    >
      <span>private-contact-name</span>
    </FeatureSlot>
  )
}

function unitsPage(start: number, count: number, cursor: string | null, hash = 'snapshot') {
  return {
    schema: 'sara.atomic-context-result.v1',
    subject_refs: [{ object_ref_id: objectRefId, object_type: 'contact', object_id: contactId }],
    units: Array.from({ length: count }, (_, offset) => {
      const id = `unit-${start + offset}`
      return {
        head: { head_version: 3 },
        assertion: {
          unit_id: id,
          label_key: id,
          value: id,
          assessment: { support_state: 'supported' },
        },
      }
    }),
    continuation_ref: cursor,
    unit_set_hash: hash,
    coverage: { status: cursor ? 'partial' : 'complete' },
    omitted_count: 0,
    freshness: { state: 'current' },
  } as unknown as AtomicContextResult
}

describe('W09-A3 cross-domain presentation parity', () => {
  it('X30 distinguishes unknown, partial, stale, forbidden, error, unbound, and verified empty', () => {
    const { rerender } = mount(
      slot({ quality: 'unknown', freshness: null, result: 'undetermined' })
    )
    expect(screen.getByText('private-contact-name')).toBeInTheDocument()
    expect(screen.queryByText('No data')).not.toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        {slot({ quality: 'partial', freshness: 'stale', result: 'undetermined' })}
      </NextIntlClientProvider>
    )
    expect(screen.getByText('private-contact-name')).toBeInTheDocument()
    expect(screen.queryByText('No data')).not.toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        {slot({ availability: 'forbidden' })}
      </NextIntlClientProvider>
    )
    expect(screen.queryByText('private-contact-name')).not.toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        {slot({ result: 'empty' })}
      </NextIntlClientProvider>
    )
    expect(screen.queryByText('private-contact-name')).not.toBeInTheDocument()
    expect(screen.getByText(crmLine('contactsV2.verifiedEmpty'))).toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        {slot({ request: 'error', result: 'undetermined', freshness: 'stale' })}
      </NextIntlClientProvider>
    )
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('private-contact-name')).toBeInTheDocument()

    rerender(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        {slot({ availability: 'planned', binding: 'unbound', result: 'undetermined' })}
      </NextIntlClientProvider>
    )
    expect(screen.queryByText('private-contact-name')).not.toBeInTheDocument()
    expect(
      screen.getByText(crmLine('contactsV2.notConnected').replace('{wave}', 'W09'))
    ).toBeInTheDocument()
  })

  it('X20 shows an unavailable passage for metadata-only evidence', () => {
    const source = {
      source_ref: 'chat_thread:10000000-0000-4000-8000-000000000021',
      object_type: 'chat_thread',
      label: 'Known source',
      observed_at: null,
      href: null,
    } as WikiSourceCitation
    mount(<EvidencePeek source={source} onClose={() => undefined} />)
    expect(screen.getByText('Known source')).toBeInTheDocument()
    expect(screen.getByTestId('contact-passage-unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('blockquote')).not.toBeInTheDocument()
  })

  it('X19 continues beyond 500 units without a silent result cap', async () => {
    const loadFirst = vi.fn(async () => unitsPage(1, 250, 'cursor-250'))
    const loadNext = vi.fn(async (_ref: string, request?: { after?: string; limit?: number }) =>
      request?.after === 'cursor-250' ? unitsPage(251, 250, 'cursor-500') : unitsPage(501, 1, null)
    )
    mount(<RawUnitPages contactId={contactId} loadFirst={loadFirst} loadNext={loadNext} />)
    fireEvent.click(screen.getByText('Raw unit pages'))
    await waitFor(() => expect(screen.getAllByText('unit-250')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Load more units' }))
    await waitFor(() => expect(screen.getAllByText('unit-500')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Load more units' }))
    await waitFor(() => expect(screen.getAllByText('unit-501')).toHaveLength(2))
    expect(loadNext).toHaveBeenNthCalledWith(1, objectRefId, { after: 'cursor-250', limit: 20 })
    expect(loadNext).toHaveBeenNthCalledWith(2, objectRefId, { after: 'cursor-500', limit: 20 })
    expect(screen.getAllByRole('listitem')).toHaveLength(501)
  }, 20_000)

  it('X19 rejects a changed snapshot rather than mixing replay pages', async () => {
    const loadFirst = vi.fn(async () => unitsPage(1, 1, 'cursor-1'))
    const loadNext = vi.fn(async () => unitsPage(2, 1, null, 'new-snapshot'))
    mount(<RawUnitPages contactId={contactId} loadFirst={loadFirst} loadNext={loadNext} />)
    fireEvent.click(screen.getByText('Raw unit pages'))
    await waitFor(() => expect(screen.getAllByText('unit-1')).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Load more units' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.queryByText('unit-2')).not.toBeInTheDocument()
  })
})
