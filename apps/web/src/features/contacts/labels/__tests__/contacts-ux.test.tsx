import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeAll } from 'vitest'
import { LabelCatalogue } from '../LabelCatalogue'
import { LabelPicker } from '../LabelPicker'
import { NextIntlClientProvider } from 'next-intl'
import {
  ContactsBulkActions,
  ContactsBulkReport,
  bulkJobView,
  setFavouriteIntent,
} from '../../list/ContactsBulkActions'
import { ContactsExport } from '../../list/ContactsExport'
import { ContactsSelection, selectionIntent } from '../../list/ContactsSelection'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

// The canonical slider and search list measure themselves; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => vi.stubGlobal('ResizeObserver', ResizeObserverStub))

const enCrm = catalogue('crm')

const copy = {
  title: 'Labels',
  create: 'Create',
  name: 'Name',
  color: 'Color',
  errorLabel: 'Could not save label',
  save: 'Save',
  cancel: 'Cancel',
  rename: 'Rename',
  archive: 'Archive',
  restore: 'Restore',
  moveUp: 'Move up',
  moveDown: 'Move down',
  noLabels: 'No labels',
  archived: 'archived',
  loading: 'Loading',
  retry: 'Retry',
  error: 'Could not load labels',
} as const

describe('contacts W04-A2 controls', () => {
  it('keeps label and tag concepts separate in the accessible picker', () => {
    render(
      <LabelPicker
        labels={[{ id: 'l1', name: 'VIP', color: 'blue', archived: false }]}
        selectedIds={[]}
        label="Labels"
        searchLabel="Search labels"
        emptyLabel="No labels"
        onChange={vi.fn()}
      />
    )
    expect(screen.getByRole('group', { name: 'Labels' })).toBeInTheDocument()
    expect(screen.getByText('VIP')).toBeInTheDocument()
  })

  it('supports create, rename, reorder, archive and restore through injected actions', async () => {
    const create = vi.fn(async () => undefined)
    const rename = vi.fn(async () => undefined)
    const reorder = vi.fn(async () => undefined)
    const archive = vi.fn(async () => undefined)
    const restore = vi.fn(async () => undefined)
    const { rerender } = render(
      <LabelCatalogue
        labels={[
          { id: 'l1', name: 'One', color: 'blue', archived: false },
          { id: 'l2', name: 'Two', color: 'red', archived: true },
        ]}
        copy={copy}
        mutations={{ create, rename, reorder, archive, restore }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Three' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'Three', color: 'slate' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0])
    await waitFor(() => expect(reorder).toHaveBeenCalledWith(['l2', 'l1']))
    fireEvent.click(screen.getAllByRole('button', { name: 'Archive' })[0])
    await waitFor(() => expect(archive).toHaveBeenCalledWith('l1'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[0])
    await waitFor(() => expect(restore).toHaveBeenCalledWith('l2'))
    rerender(
      <LabelCatalogue
        labels={[{ id: 'l1', name: 'One', color: 'blue', archived: false }]}
        copy={copy}
        mutations={{ rename }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(rename).toHaveBeenCalledWith('l1', 'Renamed'))
  })

  it('saves a rename and a recolour together as one versioned update', async () => {
    const update = vi.fn(async () => undefined)
    const rename = vi.fn(async () => undefined)
    const recolor = vi.fn(async () => undefined)
    render(
      <LabelCatalogue
        labels={[{ id: 'l1', name: 'One', color: 'blue', archived: false }]}
        copy={copy}
        mutations={{ update, rename, recolor }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('radio', { name: 'red' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('l1', { name: 'Renamed', color: 'red' })
    )
    // Two writes with the same expected version would conflict with each other.
    expect(update).toHaveBeenCalledTimes(1)
    expect(rename).not.toHaveBeenCalled()
    expect(recolor).not.toHaveBeenCalled()
  })

  it('names label colours in the reader language and says why a reorder was refused', async () => {
    const reorder = vi.fn(async () => {
      throw new Error('catalogue_changed')
    })
    render(
      <LabelCatalogue
        labels={[
          { id: 'l1', name: 'One', color: 'amber', archived: false },
          { id: 'l2', name: 'Two', color: 'red', archived: false },
        ]}
        copy={copy}
        mutations={{ reorder }}
        colorName={(color) =>
          (({ amber: 'Bernstein', red: 'Rot' }) as Record<string, string>)[color] ?? color
        }
        describeError={() => 'Order changed elsewhere; nothing moved.'}
      />
    )
    expect(screen.getByLabelText('One, Bernstein')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0])
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Order changed elsewhere; nothing moved.'
    )
  })

  it('represents page and whole-query selection as explicit intent', () => {
    expect(selectionIntent('page', ['a', 'b'], ['a', 'outside'])).toEqual({
      scope: 'page',
      ids: ['a'],
    })
    expect(selectionIntent('query', ['a'], ['a', 'b'])).toEqual({ scope: 'query', ids: ['a', 'b'] })
    render(
      <ContactsSelection
        pageIds={['a', 'b']}
        selectedIds={['a']}
        total={12}
        scope="page"
        pageLabel="Current page"
        queryLabel="Whole result"
        selectedLabel={(count) => `${count} selected`}
        totalLabel={(total) => `${total} total`}
        onScopeChange={vi.fn()}
        onChange={vi.fn()}
      />
    )
    expect(screen.getByText('12 total')).toBeInTheDocument()
  })

  it('reports Core outcomes exactly and lists every unchanged contact with its reason', async () => {
    const loadProblems = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          {
            contact_id: '00000000-0000-4000-8000-000000000001',
            outcome: 'forbidden',
            reason_code: 'write_not_permitted',
            display_name: 'Ada Lovelace',
          },
        ],
        total: 2,
        has_more: true,
        next_cursor: '00000000-0000-4000-8000-000000000001',
      })
      .mockResolvedValueOnce({
        items: [
          {
            contact_id: '00000000-0000-4000-8000-000000000002',
            outcome: 'missing',
            reason_code: 'contact_merged',
            display_name: null,
          },
        ],
        total: 2,
        has_more: false,
        next_cursor: null,
      })
    const report = bulkJobView({
      id: '00000000-0000-4000-8000-0000000000aa',
      status: 'complete',
      operation: 'favourite_set',
      target_count: 5,
      completed_count: 5,
      outcome_counts: { applied: 3, unchanged: 0, forbidden: 1, missing: 1, failed: 0 },
      // Only a first page is returned; the totals above still count every outcome.
      outcomes: [],
      outcomes_has_more: true,
    })
    render(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        <ContactsBulkReport report={report} loadProblems={loadProblems} onDismiss={vi.fn()} />
      </NextIntlClientProvider>
    )
    // A forbidden or missing outcome is never counted as a success.
    expect(screen.getByRole('status')).toHaveTextContent(
      '3 favourites changed · 1 not permitted · 1 no longer available'
    )
    fireEvent.click(
      screen.getByRole('button', { name: "Show the 2 contacts that weren't changed" })
    )
    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText("your role can't change contacts.")).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show more (1 of 2)' }))
    expect(await screen.findByText('A contact that no longer exists:')).toBeInTheDocument()
    expect(
      screen.getByText("was merged into another contact, so it wasn't changed.")
    ).toBeInTheDocument()
    expect(screen.getByText('All 2 shown.')).toBeInTheDocument()
    expect(loadProblems).toHaveBeenNthCalledWith(1, null)
    expect(loadProblems).toHaveBeenNthCalledWith(2, '00000000-0000-4000-8000-000000000001')
    expect(setFavouriteIntent('a', true)).toEqual({ contactId: 'a', favourite: true })
    expect(setFavouriteIntent('a', false)).toEqual({ contactId: 'a', favourite: false })
  })

  it('offers to continue an unfinished job and never guesses totals it was not given', () => {
    const onResume = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        <ContactsBulkReport
          report={bulkJobView({
            id: '00000000-0000-4000-8000-0000000000aa',
            status: 'running',
            operation: 'trash',
            target_count: 250,
            completed_count: 100,
            outcomes: [],
            outcomes_has_more: true,
          })}
          loadProblems={vi.fn()}
          onResume={onResume}
          onDismiss={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Not finished: 100 of 250 contacts processed so far.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onResume).toHaveBeenCalled()
  })

  it('asks before moving contacts to the trash and names how many', async () => {
    const onApply = vi.fn(async () => undefined)
    render(
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        <ContactsBulkActions selectedCount={3} actionLabel="Apply" destructive onApply={onApply} />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(onApply).not.toHaveBeenCalled()
    expect(screen.getByText(/Move 3 contacts to the trash\?/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1))
  })

  it('wires export scope, progress, and download without fetching in the component', async () => {
    const start = vi.fn(async () => ({ jobId: 'job-1' }))
    const readProgress = vi
      .fn()
      .mockResolvedValueOnce({ status: 'running', completed: 1, total: 2 })
      .mockResolvedValueOnce({
        status: 'complete',
        completed: 2,
        total: 2,
        downloadUrl: '/exports/job-1.csv',
      })
    render(
      <ContactsExport
        scope="query"
        selectedIds={[]}
        total={2}
        start={start}
        readProgress={readProgress}
        formatLabel="Format"
        exportLabel="Export"
        downloadLabel="Download"
        progressLabel={(completed, total) => `${completed}/${total}`}
        errorLabel="Export failed"
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
        'href',
        '/exports/job-1.csv'
      )
    )
    expect(start).toHaveBeenCalledWith({ format: 'csv', scope: 'query', ids: [] })
  })
})
