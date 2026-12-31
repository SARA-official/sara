import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import { queryObjectType } from '@/lib/api/objects'
import { entityField } from '@/components/boards/__tests__/entity-schema-fixture'
import { loadedRead } from '@/components/boards/__tests__/kanban-fixture'
import { ObjectTypeTable } from './ObjectTypeTable'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@/lib/api/objects', () => ({ queryObjectType: vi.fn() }))

const titleId = '11111111-1111-4111-8111-111111111111'
const recordId = '22222222-2222-4222-8222-222222222222'
const objectRefId = '33333333-3333-4333-8333-333333333333'
const messages = {
  objects: {
    loading: 'Loading',
    table: {
      caption: 'Object records',
      emptyValue: '—',
      unavailable: 'Unavailable',
      checked: 'Yes',
      unchecked: 'No',
      failed: 'Failed',
      noRecords: 'No records',
      noRecordsHelp: 'Create a record',
      noProjectableFields: 'No fields',
      open: 'Open',
      openNamed: 'Open {title}',
      omitted: '{count} more',
    },
  },
  boards: { query: { previous: 'Previous', next: 'Next' } },
}

describe('boardless object table navigation', () => {
  it('opens the canonical record id and never substitutes the object reference id', async () => {
    push.mockReset()
    vi.mocked(queryObjectType).mockResolvedValueOnce(
      loadedRead({
        storage_present: true,
        mode: 'read_only',
        entity_type_key: 'deal',
        board_id: null,
        has_more: false,
        next_cursor: null,
        page_size: 50,
        row_mode: 'projected',
        fields: [
          {
            field: { scope: 'object', field_id: titleId },
            field_key: 'title',
            field_type: 'text',
            name: 'Title',
          },
        ],
        rows: [
          {
            object_ref_id: objectRefId,
            record_id: recordId,
            cells: { [titleId]: { text: 'QA Deal' } },
          },
        ],
      })
    )
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ObjectTypeTable
          typeKey="deal"
          fields={[entityField(titleId, 'Title', 'text', { scope: 'object', readable: true })]}
          titleFieldId={titleId}
          custom
          revision={0}
        />
      </NextIntlClientProvider>
    )
    const openButton = await screen.findByRole('button', { name: 'Open QA Deal' })
    const wrappingScope = openButton.closest('[class*="whitespace-nowrap"]')
    expect(wrappingScope).not.toBeNull()
    expect(wrappingScope?.querySelector('tbody tr > td:last-child > button > span > span')).toBe(
      openButton.querySelector('span > span')
    )
    await user.click(openButton)
    expect(push).toHaveBeenCalledWith(`/objects/deal/${recordId}`)
    expect(push).not.toHaveBeenCalledWith(`/objects/deal/${objectRefId}`)
  })
})
