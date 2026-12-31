import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObjectWikiPage } from '@sara/contracts'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  ContactRelationWriteError,
  type ContactRelationshipItem,
  type ContactRelationshipsPage,
} from '@/lib/api/contacts-relations'
import { ContactRelationships } from './ContactRelationships'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
// Radix Checkbox measures itself; jsdom has no ResizeObserver.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

const writes = vi.hoisted(() => ({
  assignContactCompany: vi.fn(),
  editContactCompanyLink: vi.fn(),
  endContactCompanyLink: vi.fn(),
  removeContactCompanyLink: vi.fn(),
  assignContactHat: vi.fn(),
  editContactHat: vi.fn(),
  removeContactHat: vi.fn(),
  recordContactRelation: vi.fn(),
  editContactRelation: vi.fn(),
  deleteContactRelation: vi.fn(),
  removeContactProject: vi.fn(),
  editContactInitiativeParticipation: vi.fn(),
  removeContactInitiativeParticipation: vi.fn(),
}))
const invalidate = vi.hoisted(() => vi.fn())
// Linked records and the group section have their own tests; this file is about relation writes.
vi.mock('../data/LinkedRecords', () => ({ ContactLinkedRecords: () => null }))
const noGroups = () =>
  Promise.resolve({
    availability: 'schema_pending' as const,
    reason_code: 'contact_group_schema_pending',
    items: [],
    count: { value: null, relation: 'unknown' as const },
    page: 1,
    page_size: 25,
    has_more: false,
    actions: [],
  })
vi.mock('@/lib/api/contacts-relations', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...writes,
}))
vi.mock('@/lib/queries/contacts-relations', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invalidateContactRelationships: invalidate,
}))
// The Core-searched picker is covered by its own contract; here it picks a fixed target.
vi.mock('./RelationTargetPicker', () => ({
  RelationTargetPicker: ({
    label,
    onChange,
  }: {
    label: string
    onChange: (value: { id: string; name: string }) => void
  }) => (
    <button type="button" onClick={() => onChange({ id: picked, name: 'Picked target' })}>
      {`pick:${label}`}
    </button>
  ),
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const otherId = '00000000-0000-4000-8000-000000000002'
const companyId = '00000000-0000-4000-8000-000000000003'
const hatId = '00000000-0000-4000-8000-000000000004'
const projectId = '00000000-0000-4000-8000-000000000005'
const initiativeId = '00000000-0000-4000-8000-000000000006'
const picked = '00000000-0000-4000-8000-000000000099'

function detailRead(write = true) {
  return {
    scope: {
      tenant_id: 'tenant-1',
      principal_id: 'actor-1',
      workspace_id: null,
      account_ids: [],
      permission_revision: 'unversioned',
    },
    data: {
      id: contactId,
      display_name: 'Ada Lovelace',
      capability: { read: true, write },
    },
    coverage: { quality: 'partial' },
    freshness: { state: 'current' },
  } as unknown as ContactsV2DetailRead
}

function row(overrides: Partial<ContactRelationshipItem>): ContactRelationshipItem {
  return {
    relation_id: 'relation',
    source_system: 'person',
    authority: 'explicit',
    direction: 'outgoing',
    target_ref: { type: 'contact', id: otherId, href: `/contacts/${otherId}` },
    target_name: 'Target',
    role: null,
    weight: null,
    influence: null,
    notes: null,
    valid_from: null,
    valid_to: null,
    is_current: null,
    is_primary: null,
    confidence: null,
    evidence_refs: [],
    capabilities: [],
    ...overrides,
  }
}

const company = row({
  relation_id: 'link-1',
  source_system: 'company',
  target_ref: { type: 'company', id: companyId, href: `/companies/${companyId}` },
  target_name: 'Meidorn Immobilien',
  role: 'Broker',
  valid_from: '2024-03-01T00:00:00.000Z',
  is_current: true,
  is_primary: true,
  capabilities: ['inspect_source', 'edit', 'end', 'remove'],
  version: 'v1',
  employment: {
    department: null,
    email: 'office@example.com',
    phone: null,
    started_on: '2024-03-01',
    ended_on: null,
  },
})
const hat = row({
  relation_id: hatId,
  source_system: 'hat',
  target_ref: { type: 'hat', id: hatId, href: `/hats/${hatId}` },
  target_name: 'Advisory',
  role: 'Chair',
  is_current: true,
  is_primary: false,
  capabilities: ['inspect_source', 'edit', 'deactivate', 'remove'],
})
const contactRow = row({
  relation_id: 'edge-1',
  direction: 'incoming',
  target_name: 'Grace Hopper',
  role: 'introduced_by',
  notes: null,
  capabilities: ['edit', 'remove'],
  version: 'r1',
})
const initiative = row({
  relation_id: initiativeId,
  source_system: 'initiative',
  target_ref: { type: 'initiative', id: initiativeId, href: `/initiatives/${initiativeId}` },
  target_name: 'Nordstern',
  role: 'Sponsor',
  influence: 4,
  is_current: true,
  capabilities: ['inspect_source', 'edit', 'remove'],
})
const project = row({
  relation_id: 'pp-1',
  source_system: 'project',
  target_ref: { type: 'project', id: projectId, href: `/projects/${projectId}` },
  target_name: 'Studio move',
  role: 'stakeholder',
  capabilities: ['inspect_source', 'remove'],
})

/** A page whose initiative source Core can read and write (the M6-era policy is in place). */
function readablePage(overrides: Partial<ContactRelationshipsPage> = {}): ContactRelationshipsPage {
  return page({
    items: [company, hat, contactRow, project, initiative],
    actions: ['company.assign', 'hat.assign', 'person.create', 'initiative.assign'],
    unreadable_sources: [],
    count: 5,
    ...overrides,
  })
}

function page(overrides: Partial<ContactRelationshipsPage> = {}): ContactRelationshipsPage {
  return {
    items: [company, hat, contactRow, project],
    actions: ['company.assign', 'hat.assign', 'person.create'],
    unreadable_sources: ['initiative_stakeholder'],
    count: 4,
    next_cursor: null,
    coverage: 'complete',
    scope: { tenant_id: 'tenant-1', principal_id: 'actor-1', permission_revision: 'rev-1' },
    sources: [],
    ...overrides,
  }
}

const pendingDossier = () => new Promise<ObjectWikiPage>(() => {})

function renderTab(read = detailRead(), loaded = page()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (child: ReactNode) => (
    <QueryClientProvider client={client}>{child}</QueryClientProvider>
  )
  render(
    wrap(
      <ContactRelationships
        read={read}
        loadPage={vi.fn().mockResolvedValue(loaded)}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
  )
  return client
}

function section(featureId: string): HTMLElement {
  return document.querySelector(`[data-feature-id="contacts.relationships.${featureId}"]`)!
}

async function openRowAction(featureId: string, action: string) {
  const trigger = await waitFor(() =>
    within(section(featureId)).getByRole('button', { name: 'menu.label' })
  )
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('menuitem', { name: action }))
  return screen.findByRole('dialog')
}

describe('ContactRelationships writes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidate.mockResolvedValue(undefined)
  })

  it('offers add and row actions only where Core offers them on a writable contact', async () => {
    renderTab()
    await screen.findByText('Meidorn Immobilien')
    expect(within(section('company')).getByRole('button', { name: 'add.company' })).toBeTruthy()
    expect(within(section('hat')).getByRole('button', { name: 'add.hat' })).toBeTruthy()
    expect(within(section('person')).getByRole('button', { name: 'add.contact' })).toBeTruthy()
    // No write path: legacy projects and initiatives get no `+`, derived network no menu.
    expect(within(section('project')).queryByRole('button', { name: /^add\./ })).toBeNull()
    expect(within(section('initiative')).queryByRole('button', { name: /^add\./ })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'menu.label' })).toHaveLength(4)
  })

  it('shows no write controls for a read-only contact or when Core offers none', async () => {
    renderTab(detailRead(false))
    await screen.findByText('Meidorn Immobilien')
    expect(screen.queryByRole('button', { name: /^add\./ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'menu.label' })).toBeNull()
  })

  it('says initiative participation is unknown instead of "none recorded"', async () => {
    renderTab()
    await screen.findByText('Meidorn Immobilien')
    const initiatives = section('initiative')
    expect(within(initiatives).getByText('initiativesUnreadable')).toBeTruthy()
    expect(within(initiatives).queryByText('noneRecorded')).toBeNull()
    expect(within(initiatives).getByText('?')).toBeTruthy()
  })

  it('ends an employment with its date and row version, then refetches instead of guessing', async () => {
    writes.endContactCompanyLink.mockResolvedValue({})
    const client = renderTab()
    const dialog = await openRowAction('company', 'menu.end')
    expect(within(dialog).getByText('confirm.company.end.title')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('edit.company.endedAt'), {
      target: { value: '2026-09-01' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'confirm.company.end.confirm' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.endContactCompanyLink).toHaveBeenCalledWith(contactId, 'link-1', {
      ended_at: '2026-09-01',
      expected_version: 'v1',
    })
    expect(invalidate).toHaveBeenCalledWith(client, expect.anything(), [contactId])
  })

  it('refuses an end date before the start without calling Core', async () => {
    renderTab()
    const dialog = await openRowAction('company', 'menu.end')
    fireEvent.change(within(dialog).getByLabelText('edit.company.endedAt'), {
      target: { value: '2020-01-01' },
    })
    expect(within(dialog).getByText('errors.invalid_period')).toBeTruthy()
    expect(
      within(dialog).getByRole('button', { name: 'confirm.company.end.confirm' })
    ).toBeDisabled()
    expect(writes.endContactCompanyLink).not.toHaveBeenCalled()
  })

  it('edits only the changed fields and keeps the draft with a reload on a stale conflict', async () => {
    writes.editContactCompanyLink.mockRejectedValue(
      new ContactRelationWriteError(409, 'stale', 'changed')
    )
    renderTab()
    const sheet = await openRowAction('company', 'menu.edit')
    const save = within(sheet).getByRole('button', { name: 'edit.save' })
    expect(save).toBeDisabled()
    const department = within(sheet).getByLabelText('edit.company.department')
    fireEvent.change(department, { target: { value: 'Sales' } })
    fireEvent.click(save)
    expect(await within(sheet).findByText('errors.stale')).toBeTruthy()
    expect(writes.editContactCompanyLink).toHaveBeenCalledWith(contactId, 'link-1', {
      department: 'Sales',
      expected_version: 'v1',
    })
    // The form stays open with the draft; nothing was invalidated as if it had saved.
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect((department as HTMLInputElement).value).toBe('Sales')
    expect(invalidate).not.toHaveBeenCalled()
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.reload' }))
    expect(await within(sheet).findByText('errors.reloaded')).toBeTruthy()
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect((department as HTMLInputElement).value).toBe('Sales')
  })

  it('adds a company only once one is picked and explains a re-join that needs history', async () => {
    writes.assignContactCompany.mockRejectedValue(
      new ContactRelationWriteError(409, 'rejoin_needs_history', 'before', 'link-0')
    )
    renderTab()
    await screen.findByText('Meidorn Immobilien')
    fireEvent.click(within(section('company')).getByRole('button', { name: 'add.company' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.company.add' }))
    expect(within(sheet).getByText('edit.company.pick')).toBeTruthy()
    expect(writes.assignContactCompany).not.toHaveBeenCalled()

    fireEvent.click(within(sheet).getByRole('button', { name: 'pick:edit.company.company' }))
    fireEvent.change(within(sheet).getByLabelText('edit.company.role'), {
      target: { value: '  Partner ' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.company.add' }))
    expect(await within(sheet).findByText('errors.rejoin_needs_history')).toBeTruthy()
    expect(within(sheet).getByRole('button', { name: 'edit.reload' })).toBeTruthy()
    expect(writes.assignContactCompany).toHaveBeenCalledWith(contactId, {
      company_id: picked,
      role: 'Partner',
      department: null,
      email: null,
      phone: null,
      started_at: null,
      is_primary: false,
    })
  })

  it('edits a recorded relationship note on its original edge', async () => {
    writes.editContactRelation.mockResolvedValue({})
    const client = renderTab()
    const sheet = await openRowAction('person', 'menu.edit')
    fireEvent.change(within(sheet).getByLabelText('edit.contact.notes'), {
      target: { value: 'Met at the fair' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.editContactRelation).toHaveBeenCalledWith('edge-1', {
      notes: 'Met at the fair',
      expected_version: 'r1',
    })
    // Both people's relationship reads are refreshed.
    expect(invalidate).toHaveBeenCalledWith(client, expect.anything(), [contactId, otherId])
  })

  it('rates a relationship’s strength, clears it again, and refuses a value outside 0–100', async () => {
    writes.editContactRelation.mockResolvedValue({})
    renderTab()
    let sheet = await openRowAction('person', 'menu.edit')
    const strength = () => within(sheet).getByLabelText('edit.contact.strength')
    fireEvent.change(strength(), { target: { value: '140' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.save' }))
    expect(await within(sheet).findByText('edit.contact.strengthInvalid')).toBeTruthy()
    expect(writes.editContactRelation).not.toHaveBeenCalled()
    fireEvent.change(strength(), { target: { value: '80' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.editContactRelation).toHaveBeenCalledWith('edge-1', {
      weight: 0.8,
      expected_version: 'r1',
    })
  })

  it('deletes a recorded relationship by its original edge id', async () => {
    writes.deleteContactRelation.mockResolvedValue(null)
    renderTab()
    const dialog = await openRowAction('person', 'menu.remove.person')
    fireEvent.click(within(dialog).getByRole('button', { name: 'confirm.person.remove.confirm' }))
    await waitFor(() => expect(writes.deleteContactRelation).toHaveBeenCalledWith('edge-1'))
  })

  it('deactivates a hat and removes a legacy project through their owners', async () => {
    writes.editContactHat.mockResolvedValue({})
    writes.removeContactProject.mockResolvedValue(null)
    renderTab()
    let dialog = await openRowAction('hat', 'menu.deactivate')
    fireEvent.click(within(dialog).getByRole('button', { name: 'confirm.hat.deactivate.confirm' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.editContactHat).toHaveBeenCalledWith(contactId, hatId, { is_active: false })

    dialog = await openRowAction('project', 'menu.remove.project')
    fireEvent.click(within(dialog).getByRole('button', { name: 'confirm.project.remove.confirm' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.removeContactProject).toHaveBeenCalledWith(contactId, projectId)
  })

  it('never closes silently on a failure the user must see', async () => {
    writes.removeContactCompanyLink.mockRejectedValue(
      new ContactRelationWriteError(0, 'network', 'offline')
    )
    renderTab()
    const dialog = await openRowAction('company', 'menu.remove.company')
    expect(within(dialog).getByText('confirm.company.remove.body')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'confirm.company.remove.confirm' }))
    expect(await within(dialog).findByText('errors.network')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(invalidate).not.toHaveBeenCalled()
  })
})

describe('C060 initiative participation from the contact page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidate.mockResolvedValue(undefined)
  })

  it('offers joining, editing and ending only once Core can read and write the source', async () => {
    renderTab(detailRead(), readablePage())
    await screen.findByText('Nordstern')
    const initiatives = section('initiative')
    expect(within(initiatives).getByRole('button', { name: 'add.initiative' })).toBeTruthy()
    // With writes offered the "read-only, set on the initiative" note is gone.
    expect(within(initiatives).queryByText('initiativesReadOnly')).toBeNull()
    expect(within(initiatives).getByText('rel.influence')).toBeTruthy()
  })

  it('keeps the read-only note while Core cannot see the stakeholder source', async () => {
    renderTab()
    await screen.findByText('Meidorn Immobilien')
    const initiatives = section('initiative')
    expect(within(initiatives).queryByRole('button', { name: 'add.initiative' })).toBeNull()
    expect(within(initiatives).getByText('initiativesUnreadable')).toBeTruthy()
  })

  it('edits only this contact\u2019s participation and refetches instead of guessing', async () => {
    writes.editContactInitiativeParticipation.mockResolvedValue({})
    const client = renderTab(detailRead(), readablePage())
    await screen.findByText('Nordstern')
    const trigger = within(section('initiative')).getByRole('button', { name: 'menu.label' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.edit' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('edit.initiative.role'), {
      target: { value: 'Sponsorin' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.save' }))
    await waitFor(() => expect(writes.editContactInitiativeParticipation).toHaveBeenCalled())
    expect(writes.editContactInitiativeParticipation).toHaveBeenCalledWith(
      contactId,
      initiativeId,
      { role: 'Sponsorin', influence: 4, note: null }
    )
    expect(invalidate).toHaveBeenCalledWith(client, expect.anything(), [contactId])
  })

  it('refuses an influence outside 1\u20135 without calling Core', async () => {
    renderTab(detailRead(), readablePage())
    await screen.findByText('Nordstern')
    const trigger = within(section('initiative')).getByRole('button', { name: 'menu.label' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.edit' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('edit.initiative.influence'), {
      target: { value: '9' },
    })
    expect(within(sheet).getByRole('button', { name: 'edit.save' })).toBeDisabled()
    expect(writes.editContactInitiativeParticipation).not.toHaveBeenCalled()
  })

  it('ends a participation through its own write and says what stays', async () => {
    writes.removeContactInitiativeParticipation.mockResolvedValue(null)
    renderTab(detailRead(), readablePage())
    await screen.findByText('Nordstern')
    const trigger = within(section('initiative')).getByRole('button', { name: 'menu.label' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'menu.remove.initiative' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('confirm.initiative.remove.body')).toBeTruthy()
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'confirm.initiative.remove.confirm' })
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.removeContactInitiativeParticipation).toHaveBeenCalledWith(
      contactId,
      initiativeId
    )
  })

  it('explains an archived initiative and keeps the form open', async () => {
    writes.editContactInitiativeParticipation.mockRejectedValue(
      new ContactRelationWriteError(409, 'initiative_archived', 'archived')
    )
    renderTab(detailRead(), readablePage())
    await screen.findByText('Nordstern')
    fireEvent.click(within(section('initiative')).getByRole('button', { name: 'add.initiative' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: 'pick:edit.initiative.initiative' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'edit.initiative.add' }))
    expect(await within(sheet).findByText('errors.initiative_archived')).toBeTruthy()
    expect(writes.editContactInitiativeParticipation).toHaveBeenCalledWith(contactId, picked, {
      role: null,
      influence: null,
      note: null,
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(invalidate).not.toHaveBeenCalled()
  })
})
