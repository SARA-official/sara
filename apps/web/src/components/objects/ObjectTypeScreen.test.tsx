import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import boards from '../../../messages/en/boards.json'
import objects from '../../../messages/en/objects.json'
import { createBoardRecord } from '@/lib/api/board-records'
import { createObjectRecord, readObjectTypes } from '@/lib/api/objects'
import { readBoards } from '@/lib/api/boards'
import { entityField, entityType, loadedSchema } from '../boards/__tests__/entity-schema-fixture'
import { ObjectTypeScreen } from './ObjectTypeScreen'
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/api/objects', () => ({ readObjectTypes: vi.fn(), createObjectRecord: vi.fn(), ObjectApiRequestError: class extends Error {} }))
vi.mock('@/lib/api/boards', () => ({ readBoards: vi.fn() }))
vi.mock('@/lib/api/board-records', () => ({ createBoardRecord: vi.fn(), BoardRecordApiRequestError: class extends Error {} }))
vi.mock('@/lib/api/contacts', () => ({ getContactsV2ListOverview: vi.fn() }))
vi.mock('./ObjectTypeTable', () => ({ ObjectTypeTable: () => null }))
vi.mock('@/features/boards/BoardFieldAuthoringDialog', () => ({ BoardFieldAuthoringDialog: () => null }))
const type = entityType({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', key: 'lead', name_singular: 'Lead', name_plural: 'Leads', entity_kind: 'custom',
  backing_type: 'generic_record', backing_object_type: null, title_field_id: '11111111-1111-4111-8111-111111111111' })
const title = entityField('11111111-1111-4111-8111-111111111111', 'Title', 'text', { entity_type_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', key: 'title', is_system: false, writable: true })
beforeEach(() => {
  vi.mocked(readObjectTypes).mockReset().mockResolvedValue(loadedSchema([{ type, fields: [title] }]))
  vi.mocked(readBoards).mockReset()
  vi.mocked(createBoardRecord).mockReset().mockResolvedValue({ record: { id: 'new-id' } } as never)
  vi.mocked(createObjectRecord).mockReset().mockResolvedValue({ record: { id: 'new-id' } } as never)
})
describe('type-page record enrollment through existing record creation', () => {
  it.each([0,1,2])('uses a Board only for exactly one matching active Board (%i)', async count => {
    const user = userEvent.setup()
    vi.mocked(readBoards).mockResolvedValue([
      ...Array.from({ length: count }, (_, i) => ({ id: `board-${i}`, name: 'Leads', primaryEntityTypeId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })),
      { id: 'different-type', name: 'Other type', primaryEntityTypeId: 'other-type' },
      { id: 'no-type', name: 'No type' },
    ])
    render(<NextIntlClientProvider locale="en" messages={{ boards, objects }}><ObjectTypeScreen typeKey="lead" /></NextIntlClientProvider>)
    await user.click(await screen.findByRole('button', { name: 'New record' }))
    await user.type(screen.getByRole('textbox', { name: 'Record title' }), 'TEST 10.79 New Lead')
    await user.click(screen.getByRole('button', { name: 'Create record' }))
    if (count === 1) {
      await waitFor(() => expect(createBoardRecord).toHaveBeenCalledWith('board-0', expect.objectContaining({ title: 'TEST 10.79 New Lead' }), expect.any(Object)))
      expect(createObjectRecord).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(createObjectRecord).toHaveBeenCalledWith('lead', expect.objectContaining({ title: 'TEST 10.79 New Lead' }), expect.any(String)))
      expect(createBoardRecord).not.toHaveBeenCalled()
    }
  })
})
