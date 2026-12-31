import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ContactsV2ListItem, ContactsV2ListRead } from '@/lib/api/contacts'
import { ContactsTable } from './ContactsTable'

const push = vi.fn()
const prefetch = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, prefetch }) }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values?.name ? `${key}:${values.name}` : values?.date ? `${key}:${values.date}` : key,
  useFormatter: () => ({ dateTime: (value?: Date) => (value ? '2024-04-21' : 'exact-date') }),
}))

const id1 = '00000000-0000-4000-8000-000000000001'
const id2 = '00000000-0000-4000-8000-000000000002'
const serverNow = '2026-09-19T12:00:00.000Z'
function item(id: string, patch: Partial<ContactsV2ListItem> = {}): ContactsV2ListItem {
  return {
    id,
    record_kind: 'contact',
    display_name: 'Same Name',
    initials: 'SN',
    primary_channel: 'contact@example.test',
    primary_email: 'contact@example.test',
    primary_phone: '+43 1 234',
    company_name: null,
    label_ids: [],
    waiting: { quality: 'unknown', value: null, counts: null, reason_code: 'not_measured' },
    updated_at: '2026-09-17T00:00:00Z',
    record_version: 3,
    group_key: 'S',
    group_label: 'S',
    ...patch,
  }
}
function dataOf(items: ContactsV2ListItem[]) {
  return {
    items,
    page_info: {
      mode: 'page',
      page: 1,
      page_size: 25,
      dataset_revision: 'v1',
      has_more: false,
      next_cursor: null,
      full_view_href: null,
    },
    count: { value: null, relation: 'unknown' },
    applied_filters: {},
    adjustments: [],
  } as NonNullable<ContactsV2ListRead['data']>
}
const data = dataOf([item(id2), item(id1)])
const base = {
  structure: 'favourites' as const,
  sort: 'name' as const,
  order: 'asc' as const,
  serverNow,
}
const contactRows = () =>
  screen.getAllByRole('row').filter((row) => row.hasAttribute('data-contact-id'))

describe('ContactsTable', () => {
  it('renders Core-provided sections in the supplied row order', () => {
    render(
      <ContactsTable
        {...base}
        data={dataOf([
          item(id2, { group_key: 'favourites', group_label: 'Favourites', is_favourite: true }),
          item(id1, { group_key: 'S', group_label: 'S' }),
        ])}
        groups={[
          {
            key: 'favourites',
            label: 'Favourites',
            item_ids: [id2],
            count: { value: 1, relation: 'exact' },
          },
          { key: 'S', label: 'S', item_ids: [id1], count: { value: 1, relation: 'exact' } },
        ]}
        mode="details"
        returnHref="/contacts"
      />
    )
    const sections = screen
      .getAllByRole('row')
      .filter((row) => !row.hasAttribute('data-contact-id'))
      .slice(1)
      .map((row) => row.textContent?.replace(/\s+/g, ' ').trim())
    expect(sections).toEqual(['sections.favourites 1', 'S'])
    expect(contactRows().map((row) => row.getAttribute('data-contact-id'))).toEqual([id2, id1])
  })

  it('W03-A3-T03 keeps server order and stable IDs for equal names, with a keyboard link per contact', () => {
    render(<ContactsTable {...base} data={data} mode="details" returnHref="/contacts?page=2" />)
    expect(contactRows().map((row) => row.getAttribute('data-contact-id'))).toEqual([id2, id1])
    expect(
      screen.getAllByRole('link', { name: 'Same Name' }).map((link) => link.getAttribute('href'))
    ).toEqual([id2, id1].map((id) => `/contacts/${id}?return=%2Fcontacts%3Fpage%3D2`))
  })

  it('keeps row, selection, and peek clicks to one intent each', () => {
    const onSelect = vi.fn()
    const onQuickPeek = vi.fn()
    push.mockClear()
    render(
      <ContactsTable
        {...base}
        data={data}
        mode="details"
        returnHref="/contacts"
        onSelect={onSelect}
        onQuickPeek={onQuickPeek}
      />
    )
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'select:Same Name' })[0])
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect).toHaveBeenCalledWith(id2, true)
    expect(push).not.toHaveBeenCalled()
    fireEvent.pointerEnter(contactRows()[0])
    fireEvent.click(screen.getByRole('button', { name: 'peek' }))
    expect(onQuickPeek).toHaveBeenCalledWith(id2)
    expect(push).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('rowheader')[0])
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith(`/contacts/${id2}?return=%2Fcontacts`)
  })

  it('W09-A2-T01 makes row actions keyboard reachable', async () => {
    const user = userEvent.setup()
    const onQuickPeek = vi.fn()
    render(
      <ContactsTable
        {...base}
        data={data}
        mode="details"
        returnHref="/contacts"
        onQuickPeek={onQuickPeek}
      />
    )
    expect(screen.getByRole('table', { name: 'railMain' })).toBeInTheDocument()
    // Focus inside a row reveals its actions; they are reachable and operable from the keyboard.
    screen.getAllByRole('link', { name: 'Same Name' })[0].focus()
    const peek = await screen.findByRole('button', { name: 'peek' })
    peek.focus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onQuickPeek).toHaveBeenCalledTimes(2)
    expect(onQuickPeek).toHaveBeenNthCalledWith(1, id2)
    expect(screen.getAllByRole('link', { name: 'Same Name' })).toHaveLength(2)
  })

  it('shows unknown metrics without zero or local regrouping', () => {
    render(<ContactsTable {...base} data={data} mode="relationships" returnHref="/contacts" />)
    expect(screen.getAllByText('relationshipUnknown')).toHaveLength(2)
    expect(screen.queryByText('0')).not.toBeInTheDocument()
    expect(screen.queryByText('noOpenWork')).not.toBeInTheDocument()
  })

  it('keeps the mail cells empty until the full answer arrives', () => {
    const props = {
      ...base,
      data: dataOf([item(id1)]),
      mode: 'relationships' as const,
      returnHref: '/contacts',
    }
    const { rerender } = render(<ContactsTable {...props} mailPending />)
    const row = contactRows()[0]!
    const cells = row.querySelectorAll('[role="cell"]')
    const relationship = cells[0]!
    const last = cells[2]!

    for (const cell of [relationship, last]) {
      expect(cell).toBeEmptyDOMElement()
      expect(cell).not.toHaveAttribute('title')
    }

    rerender(<ContactsTable {...props} />)
    expect(relationship).toHaveTextContent('relationshipUnknown')
    expect(last).toHaveTextContent('?')
    expect(last).toHaveAttribute('title', 'unknownMail')
  })

  it('shows the Core relationship sentence and never judges the principal against themself', () => {
    render(
      <ContactsTable
        {...base}
        data={dataOf([
          item(id2, {
            traffic: {
              inbound: { value: 30, relation: 'exact' },
              outbound: { value: 5, relation: 'exact' },
              total: { value: 35, relation: 'exact' },
              last_sender: 'inbound',
            },
            relationship: { phrase: 'writes_far_more', tone: 'plain', volume_bps: 10_000 },
            open_work: { quality: 'complete', count: 0, items: [] },
          }),
          item(id1, { is_self: true, relationship: null }),
        ])}
        mode="relationships"
        returnHref="/contacts"
      />
    )
    expect(screen.getByText('relationshipWithCount')).toBeInTheDocument()
    expect(screen.getByText('noOpenWork')).toBeInTheDocument()
    expect(screen.getAllByText('selfRelationship').length).toBeGreaterThan(0)
  })

  it('keeps mail and call actions from opening the row', () => {
    push.mockClear()
    render(<ContactsTable {...base} data={data} mode="details" returnHref="/contacts" />)
    fireEvent.pointerEnter(contactRows()[0])
    const call = screen.getByRole('link', { name: 'call' })
    expect(call).toHaveAttribute('href', 'tel:+431234')
    fireEvent.click(call)
    fireEvent.click(screen.getByRole('link', { name: 'write:Same Name' }))
    expect(push).not.toHaveBeenCalled()
  })

  // Decision D2: the table's mail numbers name the period they were counted over, in a line of
  // their own above the table, where no column width can cut it off.
  it('states the mail window above the table', () => {
    render(
      <ContactsTable
        {...base}
        data={data}
        mode="relationships"
        returnHref="/contacts"
        mail={{
          quality: 'complete_since',
          since: '2024-04-21T07:45:14.000Z',
          reason_code: null,
          accounts: [
            {
              account_id: 'a',
              provider: 'google',
              quality: 'complete_since',
              since: '2024-04-21T07:45:14.000Z',
              last_sync_at: '2026-09-20T10:00:00.000Z',
            },
          ],
        }}
      />
    )
    expect(screen.getByText(/^since/)).toBeInTheDocument()
    // The heads keep their plain names; the window is not squeezed into a resizable column.
    const heads = screen.getAllByRole('columnheader').map((cell) => cell.textContent)
    expect(heads).toContain('columns.name')
    expect(heads).toContain('columns.relationship')
  })

  it('says nothing about a window while no read has answered', () => {
    render(<ContactsTable {...base} data={data} mode="relationships" returnHref="/contacts" />)
    expect(screen.queryByText(/^since/)).toBeNull()
    expect(screen.queryByText('partialShort')).toBeNull()
  })
})
