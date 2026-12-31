import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import type { ObjectWikiPage } from '@sara/contracts'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  ContactRelationships,
  type ContactRelationshipItem,
  type ContactRelationshipsPage,
} from './ContactRelationships'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
// Linked records moved here from the Data tab (REL-13); the section has its own tests.
vi.mock('../data/LinkedRecords', () => ({
  ContactLinkedRecords: () => <section aria-label="linked-records" />,
}))

/** Groups Core has not been asked for yet; every test that is about them passes its own loader. */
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

const contactId = '00000000-0000-4000-8000-000000000001'
const otherId = '00000000-0000-4000-8000-000000000002'
// The identity read reports an unversioned scope; relation reads carry their own revision.
const read = {
  scope: {
    tenant_id: 'tenant-1',
    principal_id: 'actor-1',
    workspace_id: null,
    account_ids: [],
    permission_revision: 'unversioned',
  },
  data: { id: contactId, capability: { read: true } },
  coverage: { quality: 'partial' },
  freshness: { state: 'current' },
} as unknown as ContactsV2DetailRead
const relationScope = {
  tenant_id: 'tenant-1',
  principal_id: 'actor-1',
  permission_revision: 'relation-revision-1',
}

function relation(overrides: Partial<ContactRelationshipItem> = {}): ContactRelationshipItem {
  return {
    relation_id: 'relation-1',
    source_system: 'person',
    authority: 'explicit',
    direction: 'incoming',
    target_ref: { type: 'contact', id: otherId, href: `/contacts/${otherId}` },
    target_name: 'Grace Hopper',
    role: 'introduced_by',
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

function page(
  items: ContactRelationshipItem[],
  cursor: string | null,
  overrides: Partial<ContactRelationshipsPage> = {}
): ContactRelationshipsPage {
  return {
    items,
    count: 2,
    next_cursor: cursor,
    coverage: cursor ? 'partial' : 'complete',
    scope: relationScope,
    sources: ['person_relation'],
    ...overrides,
  }
}

function dossier(overrides: Partial<ObjectWikiPage> = {}): ObjectWikiPage {
  return {
    subject: {
      object_type: 'contact',
      object_id: contactId,
      object_ref_id: 'ref-1',
      display_name: 'X',
    },
    projection: { projection_id: 'projection-1', head_version: 1, unit_set_hash: 'hash' },
    sections: [
      {
        key: 'environment',
        items: [
          {
            item_key: 'wi_1',
            section: 'environment',
            statement: 'A colleague answers when he is out.',
            contested: false,
            support_state: 'supported',
            sources: [
              {
                source_ref: 'email_message:00000000-0000-4000-8000-00000000000a',
                object_type: 'email_message',
                label: 'Email · Out of office',
                observed_at: null,
                href: null,
              },
            ],
          },
        ],
      },
    ],
    coverage: { complete: true },
    ...overrides,
  } as unknown as ObjectWikiPage
}

/** The dossier read never settles unless a test is about it. */
const pendingDossier = () => new Promise<ObjectWikiPage>(() => {})

function renderWithClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (child: ReactNode) => (
    <QueryClientProvider client={client}>{child}</QueryClientProvider>
  )
  const result = render(wrap(node))
  return { ...result, rerender: (next: ReactNode) => result.rerender(wrap(next)) }
}

describe('ContactRelationships', () => {
  it('keeps recorded and derived people apart and follows Core continuation', async () => {
    const loadPage = vi
      .fn()
      .mockResolvedValueOnce(page([relation()], 'next'))
      .mockResolvedValueOnce(
        page(
          [
            relation({
              relation_id: 'graph-1',
              source_system: 'graph',
              authority: 'derived',
              direction: 'undirected',
              role: null,
              target_name: 'Alan Turing',
            }),
          ],
          null
        )
      )
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    const contacts = await screen.findByRole('region', { name: 'sections.contacts' })
    expect(
      within(contacts).getByText('rel.relationshipRole.introduced_by.incoming')
    ).toBeInTheDocument()
    expect(screen.getByText('rel.summaryPartial')).toBeInTheDocument()
    const graph = screen.getByRole('region', { name: 'sections.graph' })
    // Nothing derived was loaded yet: that is "none so far", not "none".
    expect(within(graph).getByText('notLoadedYet')).toBeInTheDocument()
    expect(within(graph).queryByText('noNetwork')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'rel.loadMore' }))
    expect(await within(graph).findByText('Alan Turing')).toBeInTheDocument()
    expect(within(graph).getByText('rel.derived')).toBeInTheDocument()
    expect(within(contacts).queryByText('Alan Turing')).not.toBeInTheDocument()
    expect(loadPage).toHaveBeenLastCalledWith(
      contactId,
      { limit: 30, cursor: 'next' },
      expect.objectContaining({ signal: expect.anything() })
    )
    expect(screen.getByText('rel.summaryComplete')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete|remove/i })).not.toBeInTheDocument()
  })

  it('states the count Core measured per section, not the rows it happens to hold', async () => {
    // The page is a continuation, so the browser holds one company row of three. Counting what is
    // on screen would print "1"; Core counted the whole collection, so the section says 3 (C070).
    const loadPage = vi.fn().mockResolvedValue(
      page(
        [
          relation({
            relation_id: 'company-1',
            source_system: 'company',
            direction: 'outgoing',
            target_ref: { type: 'company', id: otherId, href: `/companies/${otherId}` },
            target_name: 'Acme Corporation',
            role: 'CTO',
            is_current: true,
          }),
        ],
        'cursor-1',
        { count: 9, count_by_source: { company: 3, hat: 6 } }
      )
    )
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    const companies = await screen.findByRole('region', { name: 'sections.companies' })
    expect(within(companies).getByText('3')).toBeInTheDocument()
  })

  it('partitions belongings, keeps legacy projects apart and states empty sections', async () => {
    const loadPage = vi.fn().mockResolvedValue(
      page(
        [
          relation({
            relation_id: 'company-1',
            source_system: 'company',
            direction: 'outgoing',
            target_ref: { type: 'company', id: otherId, href: `/companies/${otherId}` },
            target_name: 'Acme Corporation',
            role: 'CTO',
            is_primary: true,
            is_current: true,
            valid_from: '2024-01-05T00:00:00.000Z',
          }),
          relation({
            relation_id: 'project-1',
            source_system: 'project',
            direction: 'outgoing',
            target_ref: { type: 'project', id: otherId, href: `/projects/${otherId}` },
            target_name: 'Studio move',
            role: 'stakeholder',
          }),
        ],
        null
      )
    )
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    const companies = await screen.findByRole('region', { name: 'sections.companies' })
    expect(within(companies).getByRole('link', { name: 'Acme Corporation' })).toHaveAttribute(
      'href',
      `/companies/${otherId}`
    )
    expect(within(companies).getByText('CTO')).toBeInTheDocument()
    expect(within(companies).getByText('rel.primary')).toBeInTheDocument()
    expect(within(companies).getByText('since')).toBeInTheDocument()
    const projects = screen.getByRole('region', { name: 'sections.projects' })
    expect(within(projects).getByText('Studio move')).toBeInTheDocument()
    expect(within(projects).getByText('rel.projectRole.stakeholder')).toBeInTheDocument()
    expect(within(projects).getByText('projectsLegacyNote')).toBeInTheDocument()
    // The chain is complete, so an empty section is a verified "none", counted as 0.
    const hats = screen.getByRole('region', { name: 'sections.hats' })
    expect(within(hats).getByText('noneRecorded')).toBeInTheDocument()
    expect(within(hats).getByText('0')).toBeInTheDocument()
    const groups = await screen.findByRole('region', { name: 'sections.groups' })
    // Groups are a later migration: "not set up yet", never a counted zero.
    expect(within(groups).getByText('groups.pending')).toBeInTheDocument()
    expect(within(groups).queryByText('0')).not.toBeInTheDocument()
    // REL-13: the linked records live beside the relationships now.
    expect(screen.getByRole('region', { name: 'linked-records' })).toBeInTheDocument()
  })

  it('does not display data from a different authorized principal', async () => {
    const loadPage = vi
      .fn()
      .mockResolvedValue(
        page([relation()], null, { scope: { ...relationScope, principal_id: 'other-actor' } })
      )
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    expect(await screen.findByText('scopeChanged')).toBeInTheDocument()
    expect(screen.queryByText('Grace Hopper')).not.toBeInTheDocument()
  })

  it('stops a continuation whose relation revision changed', async () => {
    const loadPage = vi
      .fn()
      .mockResolvedValueOnce(page([relation()], 'next'))
      .mockResolvedValueOnce(
        page([relation({ relation_id: 'two', target_name: 'Alan Turing' })], null, {
          scope: { ...relationScope, permission_revision: 'relation-revision-2' },
        })
      )
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    fireEvent.click(await screen.findByRole('button', { name: 'rel.loadMore' }))
    expect(await screen.findByText(/rel\.revisionChanged/)).toBeInTheDocument()
    expect(screen.queryByText('Alan Turing')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'rel.loadMore' })).not.toBeInTheDocument()
  })

  it('inverts the remaining directed relationship vocabulary without exposing evidence IDs', async () => {
    const loadPage = vi.fn().mockResolvedValue(
      page(
        [
          relation({
            relation_id: 'one',
            role: 'dislikes',
            evidence_refs: ['interaction:private-id'],
          }),
          relation({ relation_id: 'two', role: 'gatekeeper_for', direction: 'outgoing' }),
          relation({ relation_id: 'three', role: 'collaborator', direction: 'undirected' }),
        ],
        null
      )
    )
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    expect(await screen.findByText('rel.relationshipRole.dislikes.incoming')).toBeInTheDocument()
    expect(screen.getByText('rel.relationshipRole.gatekeeper_for.outgoing')).toBeInTheDocument()
    expect(screen.getByText('rel.relationshipRole.collaborator.outgoing')).toBeInTheDocument()
    expect(screen.queryByText(/private-id/)).not.toBeInTheDocument()
    expect(screen.getByText('rel.evidence')).toBeInTheDocument()
  })

  it('hides previously loaded names immediately when the actor changes', async () => {
    const loadPage = vi.fn().mockResolvedValue(page([relation()], null))
    const { rerender } = renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    expect(await screen.findByText('Grace Hopper')).toBeInTheDocument()
    rerender(
      <ContactRelationships
        read={{ ...read, scope: { ...read.scope, principal_id: 'other-actor' } }}
        loadPage={loadPage}
        loadDossier={pendingDossier}
      />
    )
    expect(screen.queryByText('Grace Hopper')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('scopeChanged')).toBeInTheDocument())
  })

  it('does not claim empty data while the first page is loading', () => {
    const loadPage = vi.fn(() => new Promise<ContactRelationshipsPage>(() => {}))
    renderWithClient(
      <ContactRelationships
        read={read}
        loadPage={loadPage}
        loadDossier={pendingDossier}
        loadGroups={noGroups}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('loading')
    expect(screen.queryByText('rel.none')).not.toBeInTheDocument()
    expect(screen.queryByText('noneRecorded')).not.toBeInTheDocument()
  })

  it('shows what the dossier says about people around them as its own block', async () => {
    const loadPage = vi.fn().mockResolvedValue(page([relation()], null))
    const loadDossier = vi.fn().mockResolvedValue(dossier())
    renderWithClient(
      <ContactRelationships read={read} loadPage={loadPage} loadDossier={loadDossier} />
    )
    const block = await screen.findByRole('region', { name: 'dossierTitle' })
    expect(
      await within(block).findByText('A colleague answers when he is out.')
    ).toBeInTheDocument()
    expect(within(block).getByText('environmentCaveat')).toBeInTheDocument()
    expect(within(block).getByRole('button', { name: 'sourceChip' })).toHaveTextContent('#1')
    // SARA's reading never lands among the recorded relationships.
    const contacts = screen.getByRole('region', { name: 'sections.contacts' })
    expect(within(contacts).queryByText('A colleague answers when he is out.')).toBeNull()
    expect(loadDossier).toHaveBeenCalledWith({
      objectType: 'contact',
      objectId: contactId,
      language: 'en',
    })
  })

  it('refuses a dossier page that belongs to another contact', async () => {
    const loadPage = vi.fn().mockResolvedValue(page([relation()], null))
    const loadDossier = vi.fn().mockResolvedValue(
      dossier({
        subject: {
          object_type: 'contact',
          object_id: otherId,
          object_ref_id: 'ref-2',
          display_name: 'Someone else',
        },
      })
    )
    renderWithClient(
      <ContactRelationships read={read} loadPage={loadPage} loadDossier={loadDossier} />
    )
    expect(await screen.findByText('dossierWrongSubject')).toBeInTheDocument()
    expect(screen.queryByText('A colleague answers when he is out.')).not.toBeInTheDocument()
  })
})
