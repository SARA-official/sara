import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2Detail } from '@/lib/api/contacts'
import { CHOICES, ContactEditor, serializeDirtyFields } from './ContactEditor'

const initial = {
  first_name: 'Ada',
  last_name: 'Lovelace',
  title_before: null,
  title_after: null,
  nickname: null,
  gender: null,
  preferred_language: 'en',
  formality: 'unknown',
  role: null,
  linkedin_url: null,
  notes: null,
} as const

describe('ContactEditor dirty serialization', () => {
  it('omits untouched fields and preserves explicit null changes', () => {
    expect(serializeDirtyFields(initial, { ...initial, notes: null })).toEqual({})
    expect(serializeDirtyFields(initial, { ...initial, notes: 'Keep this' })).toEqual({
      notes: 'Keep this',
    })
    expect(
      serializeDirtyFields({ ...initial, notes: 'Existing' }, { ...initial, notes: null })
    ).toEqual({ notes: null })
  })

  it('does not serialize fields outside the editor allowlist', () => {
    const current = { ...initial, notes: 'Changed', unknown: 'preserve me' }
    expect(serializeDirtyFields(initial, current)).toEqual({ notes: 'Changed' })
  })
})

const apiMocks = vi.hoisted(() => ({ patch: vi.fn() }))
vi.mock('@/lib/api/contacts', () => ({
  patchContactsV2: apiMocks.patch,
  ContactsV2HttpError: class ContactsV2HttpError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string | null = null
    ) {
      super(String(status))
    }
  },
}))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
  // The constrained fields name a language in the page's own language.
  useLocale: () => 'en',
}))
vi.mock('./ChannelEditor', () => ({ ChannelEditor: () => null }))

function detail(version: number, changes: Partial<ContactsV2Detail> = {}): ContactsV2Detail {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    record_version: version,
    first_name: 'Ada',
    last_name: 'Lovelace',
    title_before: null,
    title_after: null,
    nickname: null,
    gender: null,
    preferred_language: 'en',
    formality: 'unknown',
    role: null,
    linkedin_url: null,
    notes: null,
    channels: [],
    postal_addresses: [],
    lifecycle: { state: 'active', deleted_at: null, deleted_by: null, purge_at: null },
    ...changes,
  } as unknown as ContactsV2Detail
}

beforeAll(() => {
  // jsdom has no layout; the canonical select scrolls its active option.
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

/** Opens a canonical select. The list is looked up directly: `hidden` skips the costly visibility walk. */
function openSelect(name: string) {
  fireEvent.keyDown(screen.getByLabelText(name), { key: 'ArrowDown' })
  return within(screen.getByRole('listbox', { hidden: true })).getAllByRole('option', {
    hidden: true,
  })
}

/** Reads the options of a canonical select in order and closes it again. */
function optionsOf(name: string) {
  const options = openSelect(name).map((option) => option.textContent)
  fireEvent.keyDown(screen.getByRole('listbox', { hidden: true }), { key: 'Escape' })
  return options
}

describe('C008 the constrained fields are chosen, not typed', () => {
  // Label shown, value of Core's contract. The first option is "not chosen" and clears the field.
  const choices: Array<{
    field: 'gender' | 'formality' | 'preferred_language'
    name: 'gender' | 'formality' | 'language'
    options: Array<[label: string, value: string | null]>
  }> = [
    {
      field: 'gender',
      name: 'gender',
      options: [
        ['notChosen', null],
        ['genderValue.male', 'male'],
        ['genderValue.female', 'female'],
        ['genderValue.nonBinary', 'non-binary'],
        ['genderValue.other', 'other'],
        ['genderValue.unknown', 'unknown'],
      ],
    },
    {
      field: 'formality',
      name: 'formality',
      options: [
        ['notChosen', null],
        ['formalityDu', 'du'],
        ['formalitySie', 'Sie'],
        ['formalityUnknown', 'unknown'],
      ],
    },
    {
      field: 'preferred_language',
      name: 'language',
      options: [
        ['notChosen', null],
        ['German', 'de'],
        ['English', 'en'],
        ['French', 'fr'],
        ['Spanish', 'es'],
        ['Italian', 'it'],
        ['formalityUnknown', 'unknown'],
      ],
    },
  ]

  it('offers exactly the values Core accepts, and none of them as free text', () => {
    render(<ContactEditor detail={detail(3)} onSaved={vi.fn()} onCancel={vi.fn()} />)
    for (const { field, name, options } of choices) {
      const [notChosen, ...accepted] = options
      expect(CHOICES[field]).toEqual(accepted.map(([, value]) => value))
      expect(notChosen).toEqual(['notChosen', null])
      expect(screen.getByLabelText(name).tagName).toBe('BUTTON')
      expect(optionsOf(name)).toEqual(options.map(([label]) => label))
    }
  })

  it.each([
    // The label differs from the value, so a label sent by mistake would show.
    { pick: { gender: 3, formality: 2, language: 0 }, name: 'the contract values' },
    { pick: { gender: 0, formality: 0, language: 1 }, name: 'null for "not chosen"' },
  ])('sends $name to Core, not the labels', async ({ pick }) => {
    apiMocks.patch.mockReset().mockResolvedValue({ contact: null })
    render(
      <ContactEditor
        detail={detail(3, { gender: 'male' } as never)}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
      />
    )
    const sent: Record<string, string | null> = {}
    for (const { field, name, options } of choices) {
      const index = pick[name]
      sent[field] = options[index]![1]
      fireEvent.click(openSelect(name)[index]!)
    }
    fireEvent.click(screen.getByRole('button', { name: 'save', hidden: true }))
    await waitFor(() =>
      expect(apiMocks.patch).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', sent, 3)
    )
  })

  it('keeps a stored value the set does not contain instead of dropping it', () => {
    // An older record can carry a language outside the six. The editor shows it, keeps it
    // selected, and saving something else is a decision the user made -- not a silent rewrite.
    render(
      <ContactEditor
        detail={detail(3, { preferred_language: 'pt' } as never)}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
      />
    )
    const stored = new Intl.DisplayNames(['en'], { type: 'language' }).of('pt')!
    expect(screen.getByLabelText('language')).toHaveTextContent(stored)
    expect(optionsOf('language')).toContain(stored)
  })
})

describe('W04-A3-T02 the draft survives a background refetch', () => {
  beforeEach(() => apiMocks.patch.mockReset())

  it('keeps typed input when a newer version arrives, marks what changed, and saves on the base version', async () => {
    const { rerender } = render(
      <ContactEditor detail={detail(3)} onSaved={vi.fn()} onCancel={vi.fn()} />
    )
    fireEvent.change(screen.getByLabelText('notes'), { target: { value: 'My note' } })
    rerender(
      <ContactEditor detail={detail(4, { role: 'CTO' })} onSaved={vi.fn()} onCancel={vi.fn()} />
    )
    expect(screen.getByLabelText('notes')).toHaveValue('My note')
    expect(screen.getByText('changedElsewhere:{"count":1}')).toBeInTheDocument()
    expect(screen.getByText('nowElsewhere:{"value":"CTO"}')).toBeInTheDocument()
    // Saving without taking over the new version names the old one, so Core refuses rather
    // than overwrite the change made elsewhere.
    apiMocks.patch.mockRejectedValueOnce(
      new (await import('@/lib/api/contacts')).ContactsV2HttpError(409, 'VERSION_CONFLICT')
    )
    const onStale = vi.fn()
    rerender(
      <ContactEditor
        detail={detail(4, { role: 'CTO' })}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
        onStale={onStale}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() =>
      expect(apiMocks.patch).toHaveBeenCalledWith(
        '00000000-0000-4000-8000-000000000001',
        { notes: 'My note' },
        3
      )
    )
    expect(await screen.findByText('conflict')).toBeInTheDocument()
    expect(onStale).toHaveBeenCalled()
    expect(screen.getByLabelText('notes')).toHaveValue('My note')
  })

  it('takes over the current version and keeps only the fields the user changed', async () => {
    const { rerender } = render(
      <ContactEditor detail={detail(3)} onSaved={vi.fn()} onCancel={vi.fn()} />
    )
    fireEvent.change(screen.getByLabelText('notes'), { target: { value: 'My note' } })
    rerender(
      <ContactEditor detail={detail(4, { role: 'CTO' })} onSaved={vi.fn()} onCancel={vi.fn()} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'rebase' }))
    expect(screen.getByLabelText('role')).toHaveValue('CTO')
    expect(screen.getByLabelText('notes')).toHaveValue('My note')
    apiMocks.patch.mockResolvedValueOnce({ contact: detail(5) })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() =>
      expect(apiMocks.patch).toHaveBeenCalledWith(
        '00000000-0000-4000-8000-000000000001',
        { notes: 'My note' },
        4
      )
    )
  })

  it('follows a newer version silently while nothing was typed', () => {
    const { rerender } = render(
      <ContactEditor detail={detail(3)} onSaved={vi.fn()} onCancel={vi.fn()} />
    )
    rerender(
      <ContactEditor detail={detail(4, { role: 'CTO' })} onSaved={vi.fn()} onCancel={vi.fn()} />
    )
    expect(screen.getByLabelText('role')).toHaveValue('CTO')
    expect(screen.queryByText(/changedElsewhere/)).not.toBeInTheDocument()
  })

  it('says a trashed contact must be restored first and does not offer to save', () => {
    render(
      <ContactEditor
        detail={detail(3, {
          lifecycle: {
            state: 'trash',
            deleted_at: '2026-09-18T00:00:00.000Z',
            deleted_by: '00000000-0000-4000-8000-000000000009',
            purge_at: '2026-10-18T00:00:00.000Z',
          },
        } as Partial<ContactsV2Detail>)}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('trashed')
    expect(screen.getByRole('button', { name: 'save' })).toBeDisabled()
  })
})
