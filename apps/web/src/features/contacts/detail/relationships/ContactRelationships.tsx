'use client'

import { useState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button, StateNotice } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactRelationshipItem } from '@/lib/api/contacts-relations'
import {
  sameRevision,
  useContactRelationships,
  type ContactRelationshipsLoader,
} from '@/lib/queries/contacts-relations'
import { contactTabHref } from '../../model/url-state'
import { ReadStatus } from '../data/LinkedSection'
import { DetailCard, type DetailCount, TextAction } from '../DetailBlocks'
import { BelongingRow, ContactRow, RowMenu, SubSection } from './RelationshipItems'
import { PeopleInDossier, type DossierPageLoader } from './PeopleInDossier'
import {
  CompanyLinkSheet,
  HatLinkSheet,
  InitiativeParticipationSheet,
  ContactRelationSheet,
  RelationConfirmDialog,
} from './RelationshipForms'
import { ContactGroups } from './ContactGroups'
import type { ContactGroupsLoader, GroupsOfContactLoader } from '@/lib/queries/contacts-groups'
import { ContactLinkedRecords } from '../data/LinkedRecords'
import type { RelationEditor } from './relationshipEditing'
import styles from '../detail.module.css'
import local from './relationships.module.css'

export type {
  ContactRelationshipItem,
  ContactRelationshipsPage,
} from '@/lib/api/contacts-relations'

export interface ContactRelationshipsProps {
  read: ContactsV2DetailRead
  /** Test seam; production reads `GET /api/contacts/:id/relationships`. */
  loadPage?: ContactRelationshipsLoader
  /** Test seam; production reads the stored dossier, `GET /api/knowledge/wiki/contact/:id`. */
  loadDossier?: DossierPageLoader
  /** Test seams; production reads `GET /api/contacts/:id/groups` and `/api/contacts/groups`. */
  loadGroups?: GroupsOfContactLoader
  loadGroupCatalogue?: ContactGroupsLoader
}

type SourceKey = ContactRelationshipItem['source_system']

/** Rows shown before "Show all N"; the derived network can run long, so it starts shorter. */
const FIRST_SHOWN: Record<SourceKey, number> = {
  company: 8,
  hat: 8,
  initiative: 8,
  project: 8,
  person: 8,
  graph: 6,
}

/**
 * SingleContact v3, Relationships: "Where they belong" (companies, hats, initiatives, legacy
 * projects, maintained groups) beside "People around them" (recorded contact relationships, the
 * derived communication network, and — separately — what SARA's dossier says about them).
 *
 * Core owns relation order, totals, and authorization and pages all sources as one chain; this
 * component only partitions the rows it returned. A section count is exact only once the chain is
 * complete, otherwise it is a lower bound ("3+"); a source Core cannot read counts as unknown.
 *
 * Writes: a section's `+` and a row's menu appear only when the contact is writable
 * (`detail.capability.write`) and Core offers the action (page `actions`, row `capabilities`).
 * Each opens one form or confirmation; after success the reads are refetched, nothing optimistic.
 */
export function ContactRelationships({
  read,
  loadPage,
  loadDossier,
  loadGroups,
  loadGroupCatalogue,
}: ContactRelationshipsProps) {
  const t = useTranslations('crm.contactsV2.relations2')
  const tr = useTranslations('crm.contactsV2.detail3.relationships')
  const searchParams = useSearchParams()
  const [expanded, setExpanded] = useState<Partial<Record<SourceKey, boolean>>>({})
  const [editor, setEditor] = useState<RelationEditor | null>(null)
  const detail = read.data
  const readable = Boolean(detail?.capability.read)
  const query = useContactRelationships(read, detail?.id ?? '', readable, loadPage)

  if (!detail || !readable) return <StateNotice kind="forbidden" message={t('rel.unavailable')} />

  const all = query.data?.pages ?? []
  const pages = sameRevision(all)
  const revisionChanged = pages.length !== all.length
  const first = pages[0]
  const last = pages[pages.length - 1]
  const items = query.error && !first ? [] : pages.flatMap((page) => page.items)
  const complete = Boolean(last && !last.next_cursor && last.coverage === 'complete')
  const canWrite = Boolean(detail.capability.write)
  const offered = new Set(canWrite ? (first?.actions ?? []) : [])
  const initiativesUnreadable = Boolean(
    first?.unreadable_sources?.includes('initiative_stakeholder')
  )
  const rowsOf = (key: SourceKey) => items.filter((item) => item.source_system === key)
  // Core counts each source over the whole collection; the rows on screen are only what is
  // loaded. Falling back to counting them keeps an older Core honest, as a lower bound (C070).
  const countOf = (key: SourceKey, rows: ContactRelationshipItem[]): DetailCount | null => {
    const counted = first?.count_by_source?.[key]
    if (typeof counted === 'number') return { value: counted, relation: 'exact' }
    return complete
      ? { value: rows.length, relation: 'exact' }
      : rows.length
        ? { value: rows.length, relation: 'lower_bound' }
        : null
  }
  const dossierHref = contactTabHref(
    detail.id,
    'dossier',
    new URLSearchParams(searchParams?.toString() ?? '')
  )

  /**
   * Rows, or a statement that is true for what was loaded: none at all, or none so far. A long
   * section shows its first rows and says how many there are, with a way to show the rest.
   */
  const list = (
    key: SourceKey,
    rows: ContactRelationshipItem[],
    empty: string,
    render: (item: ContactRelationshipItem) => ReactNode
  ) => {
    if (!rows.length) return <p className={local.empty}>{complete ? empty : tr('notLoadedYet')}</p>
    const open = Boolean(expanded[key])
    const limit = FIRST_SHOWN[key]
    return (
      <>
        <ul className={local.items}>{(open ? rows : rows.slice(0, limit)).map(render)}</ul>
        {rows.length > limit ? (
          <TextAction
            className={local.more}
            aria-expanded={open}
            onClick={() => setExpanded((current) => ({ ...current, [key]: !open }))}
          >
            {open
              ? tr('showFewer')
              : tr(complete ? 'showAll' : 'showAllLoaded', { count: rows.length })}
          </TextAction>
        ) : null}
      </>
    )
  }
  const keyOf = (item: ContactRelationshipItem) =>
    `${item.source_system}-${item.relation_id}-${item.direction}`
  const menu = (item: ContactRelationshipItem) =>
    canWrite ? <RowMenu item={item} onAction={(action) => setEditor({ action, item })} /> : null
  const belonging = (item: ContactRelationshipItem) => (
    <BelongingRow key={keyOf(item)} item={item} menu={menu(item)} />
  )
  const contactRow = (item: ContactRelationshipItem) => (
    <ContactRow key={keyOf(item)} item={item} menu={menu(item)} />
  )
  const add = (kind: 'company' | 'hat' | 'person' | 'initiative', action: string, label: string) =>
    offered.has(action) ? (
      <Button
        type="button"
        size="xs"
        variant="secondary"
        iconOnly
        icon="action.create"
        aria-label={label}
        onClick={() => setEditor({ action: 'add', kind })}
      />
    ) : null
  /** The entry an open form is about, as the latest read has it (null once it is gone). */
  const opened = editor && editor.action !== 'add' ? editor.item : null
  const current = opened ? (items.find((item) => keyOf(item) === keyOf(opened)) ?? null) : null
  const close = () => setEditor(null)
  const formProps = { read, contactId: detail.id, current, onClose: close }

  const companies = rowsOf('company')
  const hats = rowsOf('hat')
  const initiatives = rowsOf('initiative')
  const projects = rowsOf('project')
  const contacts = rowsOf('person')
  const network = rowsOf('graph')

  return (
    <div
      className={local.root}
      data-testid="contact-relationships"
      data-feature-id="contacts.relationships"
    >
      {first ? null : <ReadStatus query={query} hasData={false} />}
      {revisionChanged ? (
        <StateNotice
          kind="error"
          message={t('rel.revisionChanged')}
          action={{ label: t('reload'), onAction: () => void query.refetch() }}
        />
      ) : null}
      {first ? (
        <div className={styles.grid}>
          <div className={styles.column}>
            <DetailCard title={tr('belongTitle')}>
              <SubSection
                label={tr('sections.companies')}
                count={countOf('company', companies)}
                action={add('company', 'company.assign', tr('add.company'))}
                featureId="contacts.relationships.company"
              >
                {list('company', companies, tr('noneRecorded'), belonging)}
              </SubSection>
              <SubSection
                label={tr('sections.hats')}
                count={countOf('hat', hats)}
                action={add('hat', 'hat.assign', tr('add.hat'))}
                featureId="contacts.relationships.hat"
              >
                {list('hat', hats, tr('noneRecorded'), belonging)}
              </SubSection>
              <SubSection
                label={tr('sections.initiatives')}
                count={
                  initiativesUnreadable && !initiatives.length
                    ? { value: null, relation: 'unknown' }
                    : countOf('initiative', initiatives)
                }
                countReason={initiativesUnreadable ? tr('initiativesUnreadableCount') : undefined}
                action={add('initiative', 'initiative.assign', tr('add.initiative'))}
                note={
                  canWrite && !initiativesUnreadable && !offered.has('initiative.assign')
                    ? tr('initiativesReadOnly')
                    : undefined
                }
                featureId="contacts.relationships.initiative"
              >
                {initiativesUnreadable && !initiatives.length ? (
                  <p className={local.empty}>{tr('initiativesUnreadable')}</p>
                ) : (
                  list('initiative', initiatives, tr('noneRecorded'), belonging)
                )}
              </SubSection>
              {/* Legacy projects keep their own section and IDs until a tested migration exists. */}
              {projects.length || !complete ? (
                <SubSection
                  label={tr('sections.projects')}
                  count={countOf('project', projects)}
                  note={tr('projectsLegacyNote')}
                  featureId="contacts.relationships.project"
                >
                  {list('project', projects, tr('noneRecorded'), belonging)}
                </SubSection>
              ) : null}
              <ContactGroups
                read={read}
                contactId={detail.id}
                contactName={detail.display_name}
                loadGroups={loadGroups}
                loadCatalogue={loadGroupCatalogue}
              />
            </DetailCard>
          </div>
          <div className={styles.column}>
            <DetailCard title={tr('humansTitle')}>
              <SubSection
                label={tr('sections.contacts')}
                count={countOf('person', contacts)}
                action={add('person', 'person.create', tr('add.contact'))}
                featureId="contacts.relationships.person"
              >
                {list('person', contacts, tr('noContacts'), contactRow)}
              </SubSection>
              <SubSection
                label={tr('sections.graph')}
                count={countOf('graph', network)}
                note={t('rel.derived')}
                featureId="contacts.relationships.graph"
              >
                {list('graph', network, tr('noNetwork'), contactRow)}
              </SubSection>
            </DetailCard>
            <PeopleInDossier
              read={read}
              contactId={detail.id}
              dossierHref={dossierHref}
              loadPage={loadDossier}
            />
            {/* REL-13: linked records belong beside the relationships, not on the Data tab. */}
            <ContactLinkedRecords read={read} />
          </div>
        </div>
      ) : null}
      {first ? (
        <div className={local.footer}>
          <ReadStatus query={query} hasData />
          <span className={styles.muted}>
            {complete
              ? first.count === 0
                ? initiativesUnreadable
                  ? tr('noneReadable')
                  : t('rel.none')
                : t('rel.summaryComplete', { count: first.count })
              : t('rel.summaryPartial', { shown: items.length, count: first.count })}
            {initiativesUnreadable && !(complete && first.count === 0)
              ? ` · ${tr('summaryUnreadable')}`
              : null}
          </span>
          {query.hasNextPage && !revisionChanged ? (
            <Button
              variant="neutral"
              size="sm"
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {t('rel.loadMore')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {editor?.action === 'add' && editor.kind === 'company' ? (
        <CompanyLinkSheet {...formProps} opened={null} />
      ) : null}
      {editor?.action === 'add' && editor.kind === 'hat' ? (
        <HatLinkSheet {...formProps} opened={null} />
      ) : null}
      {editor?.action === 'add' && editor.kind === 'person' ? (
        <ContactRelationSheet {...formProps} opened={null} contactName={detail.display_name} />
      ) : null}
      {editor?.action === 'add' && editor.kind === 'initiative' ? (
        <InitiativeParticipationSheet {...formProps} opened={null} />
      ) : null}
      {editor?.action === 'edit' && editor.item.source_system === 'company' ? (
        <CompanyLinkSheet {...formProps} opened={editor.item} />
      ) : null}
      {editor?.action === 'edit' && editor.item.source_system === 'hat' ? (
        <HatLinkSheet {...formProps} opened={editor.item} />
      ) : null}
      {editor?.action === 'edit' && editor.item.source_system === 'initiative' ? (
        <InitiativeParticipationSheet {...formProps} opened={editor.item} />
      ) : null}
      {editor?.action === 'edit' && editor.item.source_system === 'person' ? (
        <ContactRelationSheet
          {...formProps}
          opened={editor.item}
          contactName={detail.display_name}
        />
      ) : null}
      {editor && editor.action !== 'add' && editor.action !== 'edit' ? (
        <RelationConfirmDialog {...formProps} action={editor.action} opened={editor.item} />
      ) : null}
    </div>
  )
}
