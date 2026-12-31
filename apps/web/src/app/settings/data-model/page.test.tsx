import { render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import deObjects from '../../../../messages/de/objects.json'
import deBoards from '../../../../messages/de/boards.json'
import { readObjectTypes } from '@/lib/api/objects'
import { entityType, loadedSchema } from '@/components/boards/__tests__/entity-schema-fixture'
import DataModelPage from './page'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/api/objects', () => ({
  readObjectTypes: vi.fn(),
  updateObjectType: vi.fn(),
  archiveObjectType: vi.fn(),
}))

describe('Data Model native metadata presentation', () => {
  it('localizes exact active and archived system seeds while preserving custom and unfamiliar metadata', async () => {
    vi.mocked(readObjectTypes).mockResolvedValueOnce(
      loadedSchema([
        {
          type: entityType({
            description: 'Native Task entity, projected read-only from public.task.',
            backing_table: 'task',
          }),
          fields: [],
        },
        {
          type: entityType({
            id: '11111111-1111-4111-8111-111111111111',
            key: 'contact',
            name_singular: 'Contact',
            name_plural: 'Contacts',
            backing_table: 'contact',
            description: 'Native Contact entity, projected read-only from public.contact.',
            status: 'archived',
            archived_at: '2026-10-01T00:00:00Z',
          }),
          fields: [],
        },
        {
          type: entityType({
            id: '22222222-2222-4222-8222-222222222222',
            key: 'custom_company',
            name_singular: 'Company',
            name_plural: 'Companies',
            entity_kind: 'custom',
            backing_type: 'generic_record',
            backing_object_type: null,
            backing_table: null,
            description: 'Native Company entity, projected read-only from public.company.',
          }),
          fields: [],
        },
        {
          type: entityType({
            id: '33333333-3333-4333-8333-333333333333',
            key: 'future_native',
            name_singular: 'Future type',
            name_plural: 'Future types',
            backing_table: 'future_table',
            description: 'Native Future type entity, projected read-only from public.future_table.',
          }),
          fields: [],
        },
        {
          type: entityType({
            id: '44444444-4444-4444-8444-444444444444',
            key: 'note',
            name_singular: 'Note',
            name_plural: 'Notes',
            backing_table: 'notes',
            description: 'Additional source-specific metadata must stay visible.',
          }),
          fields: [],
        },
      ])
    )
    render(
      <NextIntlClientProvider locale="de" messages={{ objects: deObjects, boards: deBoards }}>
        <DataModelPage />
      </NextIntlClientProvider>
    )

    const task = await screen.findByRole('link', {
      name: 'Aufgaben Systemobjekt, schreibgeschützt aus public.task abgebildet.',
    })
    expect(task).toHaveAttribute('href', '/objects/task')
    const archived = screen.getByRole('list', { name: deObjects.directory.archivedTypes })
    expect(within(archived).getByText('Kontakte')).toBeInTheDocument()
    expect(
      within(archived).getByText('Systemobjekt, schreibgeschützt aus public.contact abgebildet.')
    ).toBeInTheDocument()
    expect(within(archived).queryByRole('link')).not.toBeInTheDocument()
    expect(screen.getByText('Companies')).toBeInTheDocument()
    expect(
      screen.getByText('Native Company entity, projected read-only from public.company.')
    ).toBeInTheDocument()
    expect(screen.getByText('Future types')).toBeInTheDocument()
    expect(
      screen.getByText('Native Future type entity, projected read-only from public.future_table.')
    ).toBeInTheDocument()
    expect(screen.getByText('Notes')).toBeInTheDocument()
    expect(
      screen.getByText('Additional source-specific metadata must stay visible.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Notizen')).not.toBeInTheDocument()
  })
})
