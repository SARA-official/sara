import * as React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import boardsMessages from '../../../messages/en/boards.json'
import { getContactsV2ListOverview } from '@/lib/api/contacts'
import { createBoardRecord } from '@/lib/api/board-records'
import { createObjectRecord } from '@/lib/api/objects'
import { BoardRecordCreateDialog } from '@/features/boards/BoardRecordCreateDialog'
import { entityField, entityType, FIXTURE_BOARD_ID } from './__tests__/entity-schema-fixture'

vi.mock('@/lib/api/contacts', () => ({ getContactsV2ListOverview: vi.fn() }))
vi.mock('@/lib/api/board-records', () => ({
  createBoardRecord: vi.fn(),
  BoardRecordApiRequestError: class extends Error {},
}))
vi.mock('@/lib/api/objects', () => ({
  createObjectRecord: vi.fn(),
  ObjectApiRequestError: class extends Error {},
}))
vi.mock('@/design-system', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/design-system')>()
  return {
    ...actual,
    Combobox: (props: {
      label: string
      value: string | null
      onValueChange: (value: string | null) => void
      loadOptions: (
        query: string,
        signal: AbortSignal
      ) => Promise<readonly { value: string; label: string; disabled?: boolean }[]>
    }) => {
      const [options, setOptions] = React.useState<
        readonly { value: string; label: string; disabled?: boolean }[]
      >([])
      return (
        <div>
          <label>
            {props.label}
            <input
              aria-label={props.label}
              onChange={(event) =>
                void props
                  .loadOptions(event.target.value, new AbortController().signal)
                  .then(setOptions)
              }
            />
          </label>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              disabled={option.disabled}
              onClick={() => props.onValueChange(option.value)}
            >
              {option.label}
            </button>
          ))}
          <span hidden>{props.value}</span>
        </div>
      )
    },
  }
})

const TITLE_FIELD = '11111111-1111-4111-8111-111111111111'
const CONTACT_FIELD = '22222222-2222-4222-8222-222222222222'
const ENTITY_TYPE_ID = '33333333-3333-4333-8333-333333333333'
const CONTACT_REF_ID = '44444444-4444-4444-8444-444444444444'
const RECORD_ID = '55555555-5555-4555-8555-555555555555'
const AMOUNT_FIELD = '66666666-6666-4666-8666-666666666666'

const titleField = entityField(TITLE_FIELD, 'Name', 'text', {
  entity_type_id: ENTITY_TYPE_ID,
  scope: 'object',
  writable: true,
})
const relationField = entityField(CONTACT_FIELD, 'Primary contact', 'relation', {
  entity_type_id: ENTITY_TYPE_ID,
  scope: 'object',
  writable: true,
  config_json: { target_entity_type_keys: ['contact'] },
})
const amountField = entityField(AMOUNT_FIELD, 'Estimated value', 'number', {
  entity_type_id: ENTITY_TYPE_ID,
  writable: true,
})
const customType = entityType({
  id: ENTITY_TYPE_ID,
  key: 'opportunity',
  name_singular: 'Opportunity',
  name_plural: 'Opportunities',
  entity_kind: 'custom',
  backing_type: 'generic_record',
  backing_object_type: null,
  backing_table: null,
  title_field_id: TITLE_FIELD,
  schema_version: 4,
})

beforeEach(() => {
  vi.mocked(getContactsV2ListOverview).mockReset()
  vi.mocked(createBoardRecord).mockReset()
  vi.mocked(createObjectRecord).mockReset()
  vi.mocked(createObjectRecord).mockResolvedValue({
    record: { id: RECORD_ID, title: 'Acme renewal' },
    object_ref_present: true,
    object_ref_id: RECORD_ID,
    storage_present: true,
    mode: 'schema',
  } as never)
  vi.mocked(createBoardRecord).mockResolvedValue({
    record: { id: RECORD_ID, title: 'Acme renewal' },
  })
  vi.mocked(getContactsV2ListOverview).mockResolvedValue({
    data: {
      items: [
        {
          id: CONTACT_REF_ID,
          object_ref_id: CONTACT_REF_ID,
          record_kind: 'contact',
          display_name: 'Avery Contact',
          initials: 'AC',
          primary_channel: null,
          company_name: null,
          label_ids: [],
          waiting: { value: 0, relation: 'exact' },
          updated_at: '2026-09-29T10:00:00.000Z',
          record_version: 1,
        },
      ],
      count: { value: 1, relation: 'exact' },
      page_info: { has_more: false },
    },
  } as never)
})

describe('BoardRecordCreateDialog', () => {
  it('creates through the Board route with a native Contact relation and opens the new record', async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardRecordCreateDialog
          boardId={FIXTURE_BOARD_ID}
          entityType={customType}
          fields={[titleField, amountField, relationField]}
          open
          onOpenChange={vi.fn()}
          onCreated={onCreated}
        />
      </NextIntlClientProvider>
    )

    await user.type(screen.getByRole('textbox', { name: 'Record title' }), 'Acme renewal')
    await user.type(screen.getByRole('textbox', { name: 'Estimated value' }), '1250')
    await user.type(screen.getByRole('textbox', { name: 'Primary contact' }), 'Avery')
    await user.click(await screen.findByRole('button', { name: 'Avery Contact' }))
    await user.click(screen.getByRole('button', { name: 'Create record' }))

    expect(createBoardRecord).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      {
        title: 'Acme renewal',
        expected_schema_version: 4,
        initial_values: [
          { field: { scope: 'object', field_id: AMOUNT_FIELD }, value: { number: 1250 } },
        ],
        initial_relations: [
          {
            field: { scope: 'object', field_id: CONTACT_FIELD },
            target_object_ref_ids: [CONTACT_REF_ID],
          },
        ],
      },
      { idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/) }
    )
    expect(onCreated).toHaveBeenCalledWith(RECORD_ID)
  })

  it('accepts German grouping and decimals without changing the new raw EUR storage unit', async () => {
    const user = userEvent.setup()
    const amount = entityField(AMOUNT_FIELD, 'Amount', 'number', {
      entity_type_id: ENTITY_TYPE_ID, scope: 'object', writable: true,
      config_json: { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } },
    })
    render(<NextIntlClientProvider locale="de" messages={{ boards: boardsMessages }}>
      <BoardRecordCreateDialog objectTypeKey="deal" entityType={customType} fields={[titleField, amount]}
        open onOpenChange={vi.fn()} onCreated={vi.fn()} />
    </NextIntlClientProvider>)
    await user.type(screen.getByRole('textbox', { name: 'Record title' }), 'TEST 10.81 Wert')
    await user.type(screen.getByRole('textbox', { name: 'Amount' }), '5.000,50')
    await user.click(screen.getByRole('button', { name: 'Create record' }))
    expect(createObjectRecord).toHaveBeenCalledWith('deal', expect.objectContaining({
      initial_values: [{ field: { scope: 'object', field_id: AMOUNT_FIELD }, value: { number: 5000.5 } }],
    }), expect.any(String))
  })

  it('creates a boardless record and sends displayed EUR as exact minor units with schema CAS', async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    const money = entityField(AMOUNT_FIELD, 'Amount', 'number', {
      entity_type_id: ENTITY_TYPE_ID,
      scope: 'object',
      writable: true,
      config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
    })
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardRecordCreateDialog
          objectTypeKey="deal"
          entityType={customType}
          fields={[titleField, money]}
          open
          onOpenChange={vi.fn()}
          onCreated={onCreated}
        />
      </NextIntlClientProvider>
    )
    await user.type(screen.getByRole('textbox', { name: 'Record title' }), 'Acme renewal')
    await user.type(screen.getByRole('textbox', { name: 'Amount' }), '1250.25')
    await user.click(screen.getByRole('button', { name: 'Create record' }))
    expect(createObjectRecord).toHaveBeenCalledWith(
      'deal',
      {
        title: 'Acme renewal',
        expected_schema_version: 4,
        initial_values: [
          { field: { scope: 'object', field_id: AMOUNT_FIELD }, value: { number: 125025 } },
        ],
      },
      expect.any(String)
    )
    expect(createBoardRecord).not.toHaveBeenCalled()
    expect(onCreated).toHaveBeenCalledWith(RECORD_ID)
  })
})
