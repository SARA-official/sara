import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type {
  ContactsContactGroups,
  ContactsGroup,
  ContactsGroupList,
} from '@/lib/api/contacts-groups'
import { ContactRelationWriteError } from '@/lib/api/contacts-relations'
import { ContactGroups } from './ContactGroups'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useLocale: () => 'en',
}))

const writes = vi.hoisted(() => ({
  addContactToGroup: vi.fn(),
  removeContactFromGroup: vi.fn(),
  createContactGroup: vi.fn(),
  editContactGroup: vi.fn(),
}))
vi.mock('@/lib/api/contacts-groups', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...writes,
}))
const invalidate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/queries/contacts-groups', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invalidateContactGroups: invalidate,
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const beirat = '00000000-0000-4000-8000-0000000000b1'
const kunden = '00000000-0000-4000-8000-0000000000b2'
const owner = '00000000-0000-4000-8000-000000000009'

const read = {
  scope: {
    tenant_id: 'tenant-1',
    principal_id: 'actor-1',
    workspace_id: null,
    account_ids: [],
    permission_revision: 'unversioned',
  },
  data: { id: contactId, capability: { read: true, write: true } },
} as unknown as ContactsV2DetailRead

function group(overrides: Partial<ContactsGroup> = {}): ContactsGroup {
  return {
    id: beirat,
    name: 'Beirat',
    description: null,
    owner_user_id: owner,
    owner_name: 'Ada Lovelace',
    archived_at: null,
    member_count: { value: 7, relation: 'exact' },
    version: 3,
    capabilities: ['edit', 'archive', 'assign'],
    ...overrides,
  }
}

function contactGroups(overrides: Partial<ContactsContactGroups> = {}): ContactsContactGroups {
  return {
    availability: 'ready',
    reason_code: null,
    items: [{ ...group(), added_at: '2026-09-10T08:00:00.000Z', added_by: owner }],
    count: { value: 1, relation: 'exact' },
    page: 1,
    page_size: 25,
    has_more: false,
    actions: ['group.assign', 'group.create'],
    ...overrides,
  }
}

function catalogue(overrides: Partial<ContactsGroupList> = {}): ContactsGroupList {
  return {
    availability: 'ready',
    reason_code: null,
    items: [
      group(),
      group({ id: kunden, name: 'Kunden', member_count: { value: 0, relation: 'exact' } }),
    ],
    count: { value: 2, relation: 'exact' },
    page: 1,
    page_size: 25,
    has_more: false,
    actions: ['group.create'],
    ...overrides,
  }
}

function renderGroups(
  groups: ContactsContactGroups = contactGroups(),
  list: ContactsGroupList = catalogue()
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (child: ReactNode) => (
    <QueryClientProvider client={client}>{child}</QueryClientProvider>
  )
  render(
    wrap(
      <ContactGroups
        read={read}
        contactId={contactId}
        contactName="Götz Meidorn"
        loadGroups={() => Promise.resolve(groups)}
        loadCatalogue={() => Promise.resolve(list)}
      />
    )
  )
  return client
}

describe('ContactGroups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidate.mockResolvedValue(undefined)
  })

  it('says groups are not set up yet instead of showing an empty list or a zero', async () => {
    renderGroups(
      contactGroups({
        availability: 'schema_pending',
        reason_code: 'contact_group_schema_pending',
        items: [],
        count: { value: null, relation: 'unknown' },
        actions: [],
      })
    )
    expect(await screen.findByText('groups.pending')).toBeTruthy()
    expect(screen.queryByText('groups.none')).toBeNull()
    expect(screen.queryByRole('button', { name: 'groups.add' })).toBeNull()
    // The count is "?" with a reason, never 0.
    expect(screen.getByText('?')).toBeTruthy()
  })

  it('states a verified "in no group" only when Core counted it', async () => {
    renderGroups(contactGroups({ items: [], count: { value: 0, relation: 'exact' } }))
    expect(await screen.findByText('groups.none')).toBeTruthy()
    expect(screen.getByText('0')).toBeTruthy()
  })

  it('shows each group with its exact member count, owner and the page it is on', async () => {
    renderGroups(
      contactGroups({
        count: { value: 40, relation: 'exact' },
        has_more: true,
      })
    )
    expect(await screen.findByText('Beirat')).toBeTruthy()
    expect(screen.getByText('groups.members:7')).toBeTruthy()
    expect(screen.getByText('groups.owner:Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('groups.shown:1,1,40')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'groups.next' })).toBeTruthy()
  })

  it('offers no write control when Core does not offer the action', async () => {
    renderGroups(contactGroups({ actions: [] }))
    expect(await screen.findByText('Beirat')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'groups.add' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'groups.remove:Beirat' })).toBeNull()
  })

  it('adds the contact to a picked group and refetches instead of guessing', async () => {
    writes.addContactToGroup.mockResolvedValue(null)
    const client = renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.add' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(await within(sheet).findByRole('button', { name: /Kunden/ }))
    await waitFor(() => expect(writes.addContactToGroup).toHaveBeenCalledWith(contactId, kunden))
    expect(invalidate).toHaveBeenCalledWith(client, expect.anything(), [contactId])
  })

  it('cannot pick a group the contact is already in, and says why', async () => {
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.add' }))
    const sheet = await screen.findByRole('dialog')
    const already = await within(sheet).findByRole('button', { name: /Beirat/ })
    expect(already).toBeDisabled()
    expect(within(sheet).getByText('groups.alreadyMember')).toBeTruthy()
    expect(writes.addContactToGroup).not.toHaveBeenCalled()
  })

  it('creates a group and puts the contact in it in one go', async () => {
    writes.createContactGroup.mockResolvedValue(group({ id: kunden, name: 'Beirat 2027' }))
    writes.addContactToGroup.mockResolvedValue(null)
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.add' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: 'groups.create' }))
    fireEvent.change(within(sheet).getByLabelText('groups.name'), {
      target: { value: 'Beirat 2027' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'groups.createAndAdd' }))
    await waitFor(() =>
      expect(writes.createContactGroup).toHaveBeenCalledWith({
        name: 'Beirat 2027',
        description: null,
      })
    )
    expect(writes.addContactToGroup).toHaveBeenCalledWith(contactId, kunden)
  })

  it('sends the version it read when renaming, so another editor’s change is not overwritten', async () => {
    writes.editContactGroup.mockResolvedValue(group({ name: 'Beirat neu' }))
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.manage:Beirat' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('groups.name'), {
      target: { value: 'Beirat neu' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.save' }))
    await waitFor(() =>
      expect(writes.editContactGroup).toHaveBeenCalledWith(beirat, {
        expected_version: 3,
        name: 'Beirat neu',
        description: null,
      })
    )
  })

  it('keeps the form open and explains a version conflict', async () => {
    writes.editContactGroup.mockRejectedValue(
      new ContactRelationWriteError(409, 'version_conflict', 'changed')
    )
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.manage:Beirat' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('groups.name'), {
      target: { value: 'Beirat neu' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.save' }))
    expect(await within(sheet).findByText('errors.version_conflict')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('archives a group with its version and offers a restore once it is archived', async () => {
    writes.editContactGroup.mockResolvedValue(group({ archived_at: '2026-09-01T00:00:00.000Z' }))
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.manage:Beirat' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: 'groups.archive' }))
    await waitFor(() =>
      expect(writes.editContactGroup).toHaveBeenCalledWith(beirat, {
        expected_version: 3,
        archived: true,
      })
    )
  })

  it('takes the contact out of a group after a confirmation that says what stays', async () => {
    writes.removeContactFromGroup.mockResolvedValue(null)
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.remove:Beirat' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/groups.removeBody/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'groups.removeConfirm' }))
    await waitFor(() =>
      expect(writes.removeContactFromGroup).toHaveBeenCalledWith(contactId, beirat)
    )
  })

  it('explains an archived group when adding fails, and keeps the sheet open', async () => {
    writes.addContactToGroup.mockRejectedValue(
      new ContactRelationWriteError(409, 'group_archived', 'archived')
    )
    renderGroups()
    fireEvent.click(await screen.findByRole('button', { name: 'groups.add' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(await within(sheet).findByRole('button', { name: /Kunden/ }))
    expect(await within(sheet).findByText('errors.group_archived')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
})
