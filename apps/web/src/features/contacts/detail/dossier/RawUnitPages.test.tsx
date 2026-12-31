import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import type { AtomicContextResult } from '@/lib/api/atomic-context'
import { RawUnitPages } from './RawUnitPages'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

const enCrm = catalogue('crm')

const CONTACT_ID = '10000000-0000-4000-8000-000000000011'
const REF_ID = '10000000-0000-4000-8000-000000000012'

function page(
  unitId: string,
  continuation_ref: string | null,
  unit_set_hash = 'snapshot'
): AtomicContextResult {
  return {
    schema: 'sara.atomic-context-result.v1',
    subject_refs: [{ object_ref_id: REF_ID, object_type: 'contact', object_id: CONTACT_ID }],
    units: [
      {
        head: { head_version: 1 },
        assertion: {
          unit_id: unitId,
          label_key: 'person.name',
          value: unitId,
          assessment: { support_state: 'supported' },
        },
      },
    ],
    continuation_ref,
    unit_set_hash,
    coverage: { status: continuation_ref ? 'partial' : 'complete' },
    omitted_count: 0,
    freshness: { state: 'current' },
  } as unknown as AtomicContextResult
}

describe('RawUnitPages', () => {
  it('loads only when opened and follows the existing continuation against one snapshot', async () => {
    const loadFirst = vi.fn(async () => page('unit-1', 'cursor-1'))
    const loadNext = vi.fn(async () => page('unit-2', null))
    render(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        <RawUnitPages contactId={CONTACT_ID} loadFirst={loadFirst} loadNext={loadNext} />
      </NextIntlClientProvider>
    )
    expect(loadFirst).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Raw unit pages'))
    await waitFor(() => expect(screen.getAllByText('unit-1').length).toBeGreaterThan(0))
    fireEvent.click(screen.getByRole('button', { name: 'Load more units' }))
    await waitFor(() => expect(screen.getAllByText('unit-2').length).toBeGreaterThan(0))
    expect(loadNext).toHaveBeenCalledWith(REF_ID, { after: 'cursor-1', limit: 20 })
  })
})
