import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  archiveBoardField,
  createBoardField,
  replaceBoardFieldOptions,
  updateBoardField,
} from '@/lib/api/board-fields'
import { BoardFieldAuthoringDialog } from '@/features/boards/BoardFieldAuthoringDialog'
import { createObjectField } from '@/lib/api/objects'
import {
  entityField,
  FIXTURE_BOARD_ID,
  NOTE_TYPE_ID,
  TASK_TYPE_ID,
} from './__tests__/entity-schema-fixture'
import { chooseOption } from './__tests__/choose-option'

const boardsMessages = {
  query: {
    fieldPicker: {
      fieldTypes: { datetime: 'Date and time' },
    },
    fieldAuthoring: {
      createPropertyTitle: 'Add a property',
      editPropertyTitle: 'Edit property',
      createPropertyOnEntityTitle: 'Add a property to {entityType}',
      editPropertyOnEntityTitle: 'Edit a property on {entityType}',
      duplicateTitle: 'Duplicate a property',
      sheetDescription: 'Choose a type, then give the property a name.',
      sheetEditDescription: 'Update this property’s name or its available options.',
      duplicateDescription: 'Create a new property with the same configuration.',
      chooseType: 'Choose a property type',
      typeChoices: {
        text: 'Text',
        number: 'Number',
        select: 'Category',
        multi_select: 'Tags',
        date: 'Date',
        user: 'User',
        checkbox: 'Checkbox',
        url: 'URL',
        relation: 'Relation',
      },
      changeType: 'Change type',
      propertyName: 'Property name',
      attributeScope: 'Available in',
      attributeScopeObject: 'All records of this type',
      attributeScopeBoard: 'Only this Board',
      namePlaceholder: 'Name this property',
      duplicateNameSuffix: 'copy',
      createProperty: 'Create property',
      addOption: 'Add option',
      categoryOptions: 'Category options',
      tags: 'Tags',
      optionPlaceholder: 'Add an option',
      optionLabel: 'Option {number} label',
      optionColor: 'Option {number} color',
      removeOptionNamed: 'Remove {name}',
      optionsReadOnly: 'These options cannot be changed from this view.',
      colors: {
        default: 'Default',
        grey: 'Grey',
        brown: 'Brown',
        orange: 'Orange',
        yellow: 'Yellow',
        green: 'Green',
        blue: 'Blue',
        purple: 'Purple',
        pink: 'Pink',
        red: 'Red',
      },
      optionsInvalid: 'Add at least one option with a unique label.',
      close: 'Close field editor',
      cancel: 'Cancel',
      saveChanges: 'Save changes',
      archive: 'Archive field',
      confirmArchiveTitle: 'Archive this field?',
      confirmArchiveVerb: 'Archive the field definition.',
      confirmArchiveTarget: 'Field: {name}',
      confirmArchiveConsequence: 'The field will no longer be available for new edits.',
      relationTarget: 'Relation target type',
      displayFormat: 'Display format',
      formatPlain: 'Plain',
      formatCurrency: 'Currency',
      formatPercent: 'Percent',
      formatPhone: 'Phone',
      decimalPlaces: 'Decimal places',
      numberUnit: 'Number format',
      numberUnitScalar: 'Number',
      numberUnitMoney: 'Money',
      currency: 'Currency',
      anyRelationTarget: 'Any record type',
      contactRelationTarget: 'Contact',
      saving: 'Saving…',
      errors: {
        invalid: 'The field definition was refused. Check its values and try again.',
        server: 'The field could not be saved. Try again.',
      },
    },
    laneOptions: {
      moveUp: 'Move {name} up',
      moveDown: 'Move {name} down',
    },
  },
}

vi.mock('@/lib/api/board-fields', () => ({
  archiveBoardField: vi.fn(),
  createBoardField: vi.fn(),
  replaceBoardFieldOptions: vi.fn(),
  updateBoardField: vi.fn(),
  BoardFieldApiRequestError: class extends Error {},
}))
vi.mock('@/lib/api/objects', () => ({
  createObjectField: vi.fn(),
  updateObjectField: vi.fn(),
  archiveObjectField: vi.fn(),
  replaceObjectFieldOptions: vi.fn(),
  ObjectApiRequestError: class extends Error {},
}))
const create = vi.mocked(createBoardField)
const update = vi.mocked(updateBoardField)
const replaceOptions = vi.mocked(replaceBoardFieldOptions)
const archive = vi.mocked(archiveBoardField)

function renderDialog(
  field?: ReturnType<typeof entityField>,
  entityTypeName?: string,
  entityTypeId = TASK_TYPE_ID,
  schemaVersion?: number,
  duplicateField?: ReturnType<typeof entityField>,
  titleFieldId: string | null = null
) {
  const onSaved = vi.fn()
  const onOpenChange = vi.fn()
  const view = render(
    <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
      <BoardFieldAuthoringDialog
        boardId={FIXTURE_BOARD_ID}
        entityTypeId={entityTypeId}
        entityTypeName={entityTypeName}
        schemaVersion={schemaVersion}
        duplicateField={duplicateField}
        titleFieldId={titleFieldId}
        field={field}
        open
        onSaved={onSaved}
        onOpenChange={onOpenChange}
      />
    </NextIntlClientProvider>
  )
  return { onSaved, onOpenChange, view }
}

beforeEach(() => {
  create.mockReset()
  update.mockReset()
  replaceOptions.mockReset()
  archive.mockReset()
  vi.mocked(createObjectField).mockReset()
  vi.mocked(createObjectField).mockResolvedValue({ fields: [] } as never)
  create.mockResolvedValue({ fields: [] } as never)
  update.mockResolvedValue({ fields: [] } as never)
  replaceOptions.mockResolvedValue({
    entity_type: { schema_version: 13 },
    fields: [],
  } as never)
  archive.mockResolvedValue({ fields: [] } as never)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', {
    configurable: true,
    value: () => false,
  })
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
    configurable: true,
    value: vi.fn(),
  })
  Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', {
    configurable: true,
    value: vi.fn(),
  })
})

describe('BoardFieldAuthoringDialog', { timeout: 20_000 }, () => {
  it.each([['Number', 'percent'], ['Text', 'phone']])('submits %s display metadata through the existing field writer', async (type, format) => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole('button', { name: type, exact: true }))
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), `TEST 10.81 ${format}`)
    chooseOption(screen.getByRole('combobox', { name: 'Display format' }), type === 'Number' ? 'Percent' : 'Phone')
    await user.click(screen.getByRole('button', { name: 'Create property' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(FIXTURE_BOARD_ID,
      expect.objectContaining({ config_json: { format } }), expect.any(String)))
  })

  it('saves a format-only change and retains unknown config keys', async () => {
    const user = userEvent.setup()
    const field = entityField('11111111-1111-4111-8111-111111111111', 'Quote', 'number', { config_json: { unknown: 'keep' } })
    renderDialog(field)
    chooseOption(screen.getByRole('combobox', { name: 'Display format' }), 'Percent')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(FIXTURE_BOARD_ID, field.id,
      expect.objectContaining({ config_json: { unknown: 'keep', format: 'percent' } }), expect.any(String)))
  })

  it('creates a boardless money attribute with the exact observed type version', async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={{ boards: boardsMessages }}>
        <BoardFieldAuthoringDialog
          objectTypeKey="deal"
          entityTypeId={NOTE_TYPE_ID}
          entityTypeName="Deal"
          schemaVersion={7}
          titleFieldId={null}
          open
          onSaved={vi.fn()}
          onOpenChange={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    await user.click(screen.getByRole('button', { name: 'Number' }))
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), 'Amount')
    chooseOption(screen.getByRole('combobox', { name: 'Display format' }), 'Currency')
    chooseOption(screen.getByRole('combobox', { name: 'Currency' }), 'EUR')
    await user.click(screen.getByRole('button', { name: 'Create property' }))
    await waitFor(() =>
      expect(createObjectField).toHaveBeenCalledWith(
        NOTE_TYPE_ID,
        expect.objectContaining({
          entity_type_id: NOTE_TYPE_ID,
          scope: 'object',
          field_type: 'number',
          config_json: { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } },
        }),
        7,
        expect.any(String)
      )
    )
    expect(create).not.toHaveBeenCalled()
  })
  it('chooses a type first and creates the named category on Enter', async () => {
    const user = userEvent.setup()
    const { onSaved } = renderDialog()

    expect(screen.getByRole('dialog', { name: 'Add a property' })).toBeInTheDocument()
    for (const type of [
      'Text',
      'Number',
      'Category',
      'Tags',
      'Date',
      'User',
      'Checkbox',
      'URL',
      'Relation',
    ]) {
      expect(screen.getByRole('button', { name: type })).toBeInTheDocument()
    }
    expect(create).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Category' }))
    const name = screen.getByRole('textbox', { name: 'Property name' })
    expect(name).toHaveFocus()
    expect(screen.getByRole('combobox', { name: 'Available in' })).toHaveTextContent(/^All records of this type$/)
    chooseOption(screen.getByRole('combobox', { name: 'Available in' }), 'Only this Board')
    expect(screen.getByRole('combobox', { name: 'Available in' })).toHaveTextContent(/^Only this Board$/)
    expect(create).not.toHaveBeenCalled()
    await user.type(name, 'Priority')
    await user.click(screen.getByRole('button', { name: 'Add option' }))
    const expectedColors = [
      'Default',
      'Grey',
      'Brown',
      'Orange',
      'Yellow',
      'Green',
      'Blue',
      'Purple',
      'Pink',
      'Red',
    ]
    for (const color of expectedColors) {
      expect(screen.getByRole('button', { name: color })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Default' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Blue' }))
    expect(screen.getByRole('button', { name: 'Blue' })).toHaveAttribute('aria-pressed', 'true')
    await user.type(screen.getByRole('textbox', { name: 'Option 1 label' }), 'High')
    await user.click(name)
    const addOption = screen.getByRole('button', { name: 'Add option' })
    const buttonContent = addOption.firstElementChild
    expect(buttonContent?.children[0]?.tagName).toBe('svg')
    expect(buttonContent?.children[1]?.textContent).toBe('Add option')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      expect.objectContaining({
        name: 'Priority',
        field_type: 'select',
        scope: 'board_membership',
        is_required: false,
        is_unique: false,
        options: [
          expect.objectContaining({
            label: 'High',
            color: 'blue',
            key: expect.any(String),
          }),
        ],
      }),
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it('defaults a generic Board attribute to object scope', async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole('button', { name: 'Text' }))
    expect(screen.getByRole('combobox', { name: 'Available in' })).toHaveTextContent(/^All records of this type$/)
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), 'Customer note')
    await user.click(screen.getByRole('button', { name: 'Create property' }))
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        FIXTURE_BOARD_ID,
        expect.objectContaining({ name: 'Customer note', scope: 'object' }),
        expect.any(String)
      )
    )
  })

  it('keeps Relation on object scope and preserves its selected target', async () => {
    const user = userEvent.setup()
    renderDialog(undefined, 'Note', NOTE_TYPE_ID)
    await user.click(screen.getByRole('button', { name: 'Relation' }))
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), 'Primary contact')
    chooseOption(screen.getByRole('combobox', { name: 'Relation target type' }), 'Contact')
    await user.click(screen.getByRole('button', { name: 'Create property' }))

    expect(create).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      expect.objectContaining({
        entity_type_id: NOTE_TYPE_ID,
        field_type: 'relation',
        scope: 'object',
        config_json: { target_entity_type_keys: ['contact'] },
      }),
      expect.any(String)
    )
  })

  it('duplicates a supported field configuration through canonical create with fresh identities', async () => {
    const user = userEvent.setup()
    const sourceId = '11111111-1111-4111-8111-111111111111'
    const field = entityField(sourceId, 'Priority', 'select', {
      description: 'Work priority',
      is_required: true,
      is_unique: false,
      default_value: { option_key: 'high' },
      options: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          field_definition_id: sourceId,
          key: 'high',
          label: 'High',
          color: 'blue',
          sort_order: 3,
          is_default: true,
          archived_at: null,
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          field_definition_id: sourceId,
          key: 'normal',
          label: 'Normal',
          color: 'gray',
          sort_order: 8,
          is_default: false,
          archived_at: null,
        },
      ],
    })
    renderDialog(undefined, undefined, TASK_TYPE_ID, undefined, field, null)

    expect(screen.getByRole('dialog', { name: 'Duplicate a property' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Property name' })).toHaveValue('Priority copy')
    expect(screen.getByText('Category')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change type' })).not.toBeInTheDocument()
    expect(create).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Create property' }))

    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    const payload = create.mock.calls[0]?.[1]
    expect(payload).toMatchObject({
      entity_type_id: TASK_TYPE_ID,
      name: 'Priority copy',
      field_type: 'select',
      scope: 'object',
      description: 'Work priority',
      is_required: true,
      is_unique: false,
      default_value: { option_key: expect.stringMatching(/^high_[a-f0-9]{8}$/) },
      validation_json: {},
      config_json: {},
      options: [
        {
          key: expect.stringMatching(/^high_[a-f0-9]{8}$/),
          label: 'High',
          color: 'blue',
          sort_order: 0,
          is_default: true,
        },
        {
          key: expect.stringMatching(/^normal_[a-f0-9]{8}$/),
          label: 'Normal',
          color: 'gray',
          sort_order: 1,
          is_default: false,
        },
      ],
    })
    expect(payload?.key).toMatch(/^priority_copy_[a-f0-9]{8}$/)
    expect(payload?.key).not.toBe(field.key)
    expect(payload?.default_value).toEqual({ option_key: payload?.options?.[0]?.key })
    expect(payload?.default_value).not.toEqual(field.default_value)
    expect(payload?.options?.map((option) => option.key)).not.toContain('high')
    expect(payload?.options?.map((option) => option.key)).not.toContain('normal')
    expect(update).not.toHaveBeenCalled()
    expect(replaceOptions).not.toHaveBeenCalled()
    expect(archive).not.toHaveBeenCalled()
  })

  it.each([
    {
      kind: 'title',
      field: entityField('11111111-1111-4111-8111-111111111111', 'Name', 'text'),
      titleFieldId: '11111111-1111-4111-8111-111111111111',
    },
    {
      kind: 'system',
      field: entityField('22222222-2222-4222-8222-222222222222', 'Created at', 'date', {
        is_system: true,
      }),
      titleFieldId: null,
    },
    {
      kind: 'native',
      field: entityField('33333333-3333-4333-8333-333333333333', 'Status', 'text', {
        native_column: 'status',
      }),
      titleFieldId: null,
    },
    {
      kind: 'outside the create chooser',
      field: entityField('44444444-4444-4444-8444-444444444444', 'Due date and time', 'datetime'),
      titleFieldId: null,
      canArchive: true,
    },
  ])(
    'refuses duplication for the protected $kind field',
    ({ field, titleFieldId, canArchive = false }) => {
      const duplicateDialog = renderDialog(
        undefined,
        undefined,
        TASK_TYPE_ID,
        undefined,
        field,
        titleFieldId
      )
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The field definition was refused. Check its values and try again.'
      )
      expect(screen.queryByRole('button', { name: 'Create property' })).not.toBeInTheDocument()
      expect(create).not.toHaveBeenCalled()
      duplicateDialog.view.unmount()

      renderDialog(field, undefined, TASK_TYPE_ID, undefined, undefined, titleFieldId)
      if (canArchive) {
        expect(screen.getByRole('button', { name: 'Archive field' })).toBeInTheDocument()
      } else {
        expect(screen.queryByRole('button', { name: 'Archive field' })).not.toBeInTheDocument()
      }
    }
  )

  it('edits a Board-local category with the canonical schema-version CAS', async () => {
    const user = userEvent.setup()
    const field = entityField('11111111-1111-4111-8111-111111111111', 'Priority', 'select', {
      scope: 'board_membership',
      options: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          field_definition_id: '11111111-1111-4111-8111-111111111111',
          key: 'high',
          label: 'High',
          color: 'gray',
          sort_order: 0,
          is_default: false,
          archived_at: null,
        },
      ],
    })
    renderDialog(field, undefined, TASK_TYPE_ID, 12)
    expect(screen.getByText('Category')).toBeInTheDocument()
    await user.clear(screen.getByRole('textbox', { name: 'Property name' }))
    await user.type(screen.getByRole('textbox', { name: 'Property name' }), 'Urgency')
    await user.clear(screen.getByRole('textbox', { name: 'Option 1 label' }))
    await user.type(screen.getByRole('textbox', { name: 'Option 1 label' }), 'Urgent')
    await user.click(screen.getByRole('button', { name: 'Orange' }))
    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(replaceOptions).toHaveBeenCalledOnce())
    expect(replaceOptions).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      field.id,
      12,
      [expect.objectContaining({ key: 'high', label: 'Urgent', color: 'orange', sort_order: 0 })],
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
    expect(update).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      field.id,
      { name: 'Urgency' },
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
    expect(update.mock.calls[0]?.[2]).not.toHaveProperty('field_type')
    expect(update.mock.calls[0]?.[2]).not.toHaveProperty('scope')
  })

  it('keeps the existing explicit archive confirmation', async () => {
    const user = userEvent.setup()
    const field = entityField('11111111-1111-4111-8111-111111111111', 'Estimate', 'number')
    renderDialog(field)
    await user.click(screen.getByRole('button', { name: 'Archive field' }))
    expect(archive).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Archive field' }))
    expect(archive).toHaveBeenCalledWith(
      FIXTURE_BOARD_ID,
      field.id,
      expect.stringMatching(/^[a-f0-9-]{36}$/)
    )
  })

  it('reuses a key after an unchanged failed create and rotates it after an edit', async () => {
    const user = userEvent.setup()
    create.mockRejectedValueOnce(new Error('lost response'))
    create.mockRejectedValueOnce(new Error('lost response'))
    renderDialog()
    await user.click(screen.getByRole('button', { name: 'Text' }))
    const name = screen.getByRole('textbox', { name: 'Property name' })
    await user.type(name, 'Effort')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await user.click(screen.getByRole('button', { name: 'Create property' }))
      await waitFor(() => expect(create).toHaveBeenCalledTimes(attempt + 1))
      await screen.findByRole('alert')
    }
    expect(create.mock.calls[0]?.[2]).toMatch(/^[a-f0-9-]{36}$/)
    expect(create.mock.calls[1]?.[2]).toBe(create.mock.calls[0]?.[2])
    await user.type(name, ' updated')
    await user.click(screen.getByRole('button', { name: 'Create property' }))
    await waitFor(() => expect(create).toHaveBeenCalledTimes(3))
    expect(create.mock.calls[2]?.[2]).not.toBe(create.mock.calls[0]?.[2])
  })
})
