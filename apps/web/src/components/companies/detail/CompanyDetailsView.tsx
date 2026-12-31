'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Avatar,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EditableValue,
  PageHeader,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  StateNotice,
} from '@/design-system'
import { DeleteCompanyDialog } from '../DeleteCompanyDialog'
import { EditCompanyDialog } from '../EditCompanyDialog'
import { CompanyContactsList } from '../CompanyContactsList'
import { CompanyLabelsRow } from './CompanyLabelsRow'
import { CompanyMark } from './CompanyMark'
import { CompanyProfilePanel } from './CompanyProfilePanel'
import { CompanyAssignmentsPanel } from './CompanyAssignmentsPanel'
import { CompanyLastEmails } from './CompanyLastEmails'
import type { CompanyProfile } from '@/lib/api/company-profile'
import type { CompanyWorkspaceCompany, CompanyWorkspaceContact } from './CompanyWorkspace'
import {
  getCompanyClassification,
  getCompanyClassificationHistory,
  undoCompanyClassificationHistory,
  updateCompanyClassification,
  type CompanyClassification,
  type CompanyClassificationHistoryEntry,
  type CompanyCanonicalPlanGoal,
  type CompanyOrganisationKind,
  type CompanyRelationshipType,
} from '@/lib/api/companies'
import {
  CompanySetupBanner,
  CompanySetupFactActions,
  CompanySetupFieldReview,
  type CompanySetupInlineModel,
} from './CompanySetupInline'
import { CountedTitle, PanelLoading } from './PanelParts'
import panelStyles from './detail-panels.module.css'
import styles from './company-details.module.css'

type Editor = 'profile' | 'contacts' | null

const copy = {
  de: {
    active: 'Aktiv',
    write: 'Schreiben',
    writeTo: 'An {name} schreiben',
    more: 'Weitere Aktionen',
    company: 'Firma',
    people: 'Kontakte hier',
    lastEmails: 'Letzte E-Mails',
    allEmails: 'Alle E-Mails',
    vat: 'UID-Nr.',
    billing: 'Rechnungsadresse',
    labels: 'Labels',
    record: 'Datensatz',
    created: 'Erstellt',
    updated: 'aktualisiert',
    editProfile: 'Firmendaten bearbeiten',
    manageContacts: 'Kontakte verwalten',
    definition: 'Definition',
    source: 'Quelle',
    clientSince: 'Kunde seit',
    industry: 'Branche',
    accountOwner: 'Account Owner',
    aiLead: 'AI Lead',
    contractUntil: 'Vertrag bis',
    volume: 'Volumen',
    retainer: 'Retainer',
    unknown: 'Unbekannt',
    how: 'Wie wir mit {company} arbeiten',
    howDescription: 'Verantwortung, Ziele, Abhängigkeiten und gemeinsamer Kontext für SARA',
    noContacts: 'Keine Kontakte verknüpft.',
    primary: 'Primärkontakt',
    close: 'Schließen',
    unavailable: 'Nicht verfügbar',
    goals: 'Ziele',
    goalsDescription: 'Messbare Ergebnisse aus dem verknüpften Plan.',
    noGoals: 'Für diese Firma sind keine messbaren Ziele verknüpft.',
    setupCompany: 'Firma einlesen',
  },
  en: {
    active: 'Active',
    write: 'Write',
    writeTo: 'Write to {name}',
    more: 'More actions',
    company: 'Company',
    people: 'People here',
    lastEmails: 'Last emails',
    allEmails: 'All emails',
    vat: 'VAT ID',
    billing: 'Billing address',
    labels: 'Labels',
    record: 'Record',
    created: 'Created',
    updated: 'updated',
    editProfile: 'Edit company profile',
    manageContacts: 'Manage contacts',
    definition: 'Definition',
    source: 'Source',
    clientSince: 'Client since',
    industry: 'Industry',
    accountOwner: 'Account owner',
    aiLead: 'AI lead',
    contractUntil: 'Contract until',
    volume: 'Volume',
    retainer: 'Retainer',
    unknown: 'Unknown',
    how: 'How we work with {company}',
    howDescription: 'Ownership, goals, dependencies, and shared context for SARA',
    noContacts: 'No contacts linked.',
    primary: 'Primary contact',
    close: 'Close',
    unavailable: 'Unavailable',
    goals: 'Goals',
    goalsDescription: 'Measurable outcomes from the linked plan.',
    noGoals: 'No measurable goals are linked to this company.',
    setupCompany: 'Set up company',
  },
} as const

interface CompanyDetailsViewProps {
  company: CompanyWorkspaceCompany
  profile: CompanyProfile
  tenantId: string
  contacts: CompanyWorkspaceContact[]
  contactOptions: Array<{
    id: string
    first_name: string
    last_name: string
    email?: string | null
  }>
  onProfileChanged: () => void
  onCompanyChanged: () => void
  onDeleted: (companyId: string) => void
  goals: CompanyCanonicalPlanGoal[]
  setupModel: CompanySetupInlineModel
}

function personName(contact: CompanyWorkspaceContact) {
  return [contact.first_name, contact.last_name].filter(Boolean).join(' ')
}

function companyDomain(websiteHref: string | null): string | null {
  if (!websiteHref) return null
  try {
    return new URL(websiteHref).hostname || null
  } catch {
    return null
  }
}

const NOT_RECORDED_VALUE = '__not_recorded__'

const relationshipTypes: CompanyRelationshipType[] = [
  'customer',
  'supplier',
  'partner',
  'private',
  'unclear',
]

const organisationKinds: CompanyOrganisationKind[] = [
  'company',
  'association',
  'political_party',
  'public_authority',
  'foundation',
  'other',
]

const optionTranslationKeys: Record<CompanyRelationshipType | CompanyOrganisationKind, string> = {
  customer: 'customer',
  supplier: 'supplier',
  partner: 'partner',
  private: 'private',
  unclear: 'unclear',
  company: 'company',
  association: 'association',
  political_party: 'politicalParty',
  public_authority: 'publicAuthority',
  foundation: 'foundation',
  other: 'other',
}

const classificationFields = [
  { key: 'relationship_type', label: 'relationship' },
  { key: 'organisation_kind', label: 'organisationKind' },
] as const

function hasOwnKey(value: object, key: PropertyKey) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function classificationValueLabel(
  value: CompanyRelationshipType | CompanyOrganisationKind | null,
  option: (key: string) => string,
  notRecorded: string
) {
  return value === null ? notRecorded : option(optionTranslationKeys[value])
}

function isConflict(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'status' in error && error.status === 409)
}

function CompanyClassificationFields({ companyId }: { companyId: string }) {
  const t = useTranslations('crm.companiesWorkspace')
  const tc = useTranslations('crm.companiesWorkspace.classification')
  const format = useFormatter()
  const [classification, setClassification] = useState<CompanyClassification | null>(null)
  const [relationship, setRelationship] = useState<CompanyRelationshipType | null>(null)
  const [organisationKind, setOrganisationKind] = useState<CompanyOrganisationKind | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<'failed' | 'stale' | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyItems, setHistoryItems] = useState<CompanyClassificationHistoryEntry[]>([])
  const [historyPage, setHistoryPage] = useState(0)
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false)
  const [historyError, setHistoryError] = useState<'failed' | null>(null)
  const [undoError, setUndoError] = useState<'failed' | 'stale' | null>(null)
  const [undoingId, setUndoingId] = useState<string | null>(null)

  const applyClassification = useCallback((value: CompanyClassification) => {
    setClassification(value)
    setRelationship(value.relationship_type)
    setOrganisationKind(value.organisation_kind)
    setSaveError(null)
  }, [])

  const reloadClassification = useCallback(async () => {
    setLoading(true)
    setLoadFailed(false)
    try {
      applyClassification(await getCompanyClassification(companyId))
    } catch {
      setLoadFailed(true)
    } finally {
      setLoading(false)
    }
  }, [applyClassification, companyId])

  useEffect(() => {
    let active = true
    setClassification(null)
    setRelationship(null)
    setOrganisationKind(null)
    setLoading(true)
    setLoadFailed(false)
    setSaveError(null)
    setHistoryOpen(false)
    setHistoryItems([])
    setHistoryPage(0)
    setHistoryHasMore(false)
    setHistoryLoaded(false)
    setHistoryError(null)
    setUndoError(null)
    void getCompanyClassification(companyId)
      .then((value) => {
        if (active) applyClassification(value)
      })
      .catch(() => {
        if (active) setLoadFailed(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [applyClassification, companyId])

  const loadHistoryPage = useCallback(
    async (page: number, replace: boolean) => {
      if (replace) setHistoryLoading(true)
      else setHistoryLoadingMore(true)
      setHistoryError(null)
      try {
        const result = await getCompanyClassificationHistory(companyId, page)
        setHistoryItems((current) => {
          if (replace) return result.items
          const seen = new Set(current.map((item) => item.id))
          return [...current, ...result.items.filter((item) => !seen.has(item.id))]
        })
        setHistoryPage(result.page)
        setHistoryHasMore(result.has_more)
        setHistoryLoaded(true)
      } catch {
        setHistoryError('failed')
      } finally {
        setHistoryLoading(false)
        setHistoryLoadingMore(false)
      }
    },
    [companyId]
  )

  const changedRelationship =
    classification !== null && relationship !== classification.relationship_type
  const changedOrganisationKind =
    classification !== null && organisationKind !== classification.organisation_kind
  const hasChanges = changedRelationship || changedOrganisationKind
  const canSave =
    classification !== null &&
    !loading &&
    !loadFailed &&
    !saving &&
    undoingId === null &&
    hasChanges &&
    saveError !== 'stale'

  const save = async () => {
    if (!classification || !canSave) return
    setSaving(true)
    setSaveError(null)
    const changes: {
      relationship_type?: CompanyRelationshipType | null
      organisation_kind?: CompanyOrganisationKind | null
      expected_version: string | null
    } = { expected_version: classification.version }
    if (changedRelationship) changes.relationship_type = relationship
    if (changedOrganisationKind) changes.organisation_kind = organisationKind
    try {
      applyClassification(await updateCompanyClassification(companyId, changes))
      if (historyOpen) await loadHistoryPage(1, true)
    } catch (error) {
      setSaveError(isConflict(error) ? 'stale' : 'failed')
    } finally {
      setSaving(false)
    }
  }

  const onHistoryToggle = (open: boolean) => {
    setHistoryOpen(open)
    if (open && !historyLoaded && !historyLoading) {
      setUndoError(null)
      void loadHistoryPage(1, true)
    }
  }

  const undo = async (entry: CompanyClassificationHistoryEntry) => {
    if (
      !classification ||
      entry.id !== classification.version ||
      entry.source !== 'company.classification.manual'
    )
      return
    setUndoingId(entry.id)
    setHistoryError(null)
    setUndoError(null)
    try {
      applyClassification(
        await undoCompanyClassificationHistory(companyId, entry.id, classification.version)
      )
      await loadHistoryPage(1, true)
    } catch (error) {
      if (isConflict(error)) {
        setUndoError('stale')
        await reloadClassification()
        await loadHistoryPage(1, true)
      } else {
        setUndoError('failed')
      }
    } finally {
      setUndoingId(null)
    }
  }

  const fieldChanges = (entry: CompanyClassificationHistoryEntry) =>
    classificationFields.flatMap(({ key, label }) => {
      if (!hasOwnKey(entry.after, key)) return []
      const after = entry.after[key]
      const beforeWasRecorded = hasOwnKey(entry.before, key)
      const afterLabel = classificationValueLabel(
        after ?? null,
        (key) => tc(`options.${key}`),
        t('facts.notRecorded')
      )
      const beforeLabel = classificationValueLabel(
        beforeWasRecorded ? (entry.before[key] ?? null) : null,
        (key) => tc(`options.${key}`),
        t('facts.notRecorded')
      )
      return [
        <span key={key}>
          {tc(label)}: {beforeWasRecorded ? `${beforeLabel} → ` : ''}
          {afterLabel}
        </span>,
      ]
    })

  return (
    <>
      <div>
        <dt>{tc('relationship')}</dt>
        <dd>
          <Select
            value={
              loading || loadFailed ? NOT_RECORDED_VALUE : (relationship ?? NOT_RECORDED_VALUE)
            }
            loading={loading}
            disabled={loadFailed || saving || undoingId !== null}
            onValueChange={(value) => {
              setRelationship(
                value === NOT_RECORDED_VALUE ? null : (value as CompanyRelationshipType)
              )
              setSaveError(null)
            }}
          >
            <SelectTrigger aria-label={tc('relationship')} size="sm" fill>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NOT_RECORDED_VALUE}>
                {loading ? tc('loading') : loadFailed ? tc('loadFailed') : t('facts.notRecorded')}
              </SelectItem>
              {relationshipTypes.map((value) => (
                <SelectItem key={value} value={value}>
                  {tc(`options.${optionTranslationKeys[value]}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </dd>
      </div>
      <div>
        <dt>{tc('organisationKind')}</dt>
        <dd>
          <Select
            value={
              loading || loadFailed ? NOT_RECORDED_VALUE : (organisationKind ?? NOT_RECORDED_VALUE)
            }
            loading={loading}
            disabled={loadFailed || saving || undoingId !== null}
            onValueChange={(value) => {
              setOrganisationKind(
                value === NOT_RECORDED_VALUE ? null : (value as CompanyOrganisationKind)
              )
              setSaveError(null)
            }}
          >
            <SelectTrigger aria-label={tc('organisationKind')} size="sm" fill>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NOT_RECORDED_VALUE}>
                {loading ? tc('loading') : loadFailed ? tc('loadFailed') : t('facts.notRecorded')}
              </SelectItem>
              {organisationKinds.map((value) => (
                <SelectItem key={value} value={value}>
                  {tc(`options.${optionTranslationKeys[value]}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {loadFailed ? (
            <StateNotice
              kind="error"
              message={tc('loadFailed')}
              action={{ label: t('actions.retry'), onAction: () => void reloadClassification() }}
            />
          ) : null}
          {saveError ? (
            <StateNotice
              kind="error"
              message={saveError === 'stale' ? tc('stale') : tc('saveFailed')}
              action={
                saveError === 'stale'
                  ? { label: tc('reload'), onAction: () => void reloadClassification() }
                  : null
              }
            />
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!canSave}
            loading={saving}
            onClick={() => void save()}
          >
            {tc('save')}
          </Button>
        </dd>
      </div>
      <div>
        <dt>{tc('historyTitle')}</dt>
        <dd>
          <Accordion
            type="single"
            collapsible
            variant="plain"
            onValueChange={(value) => onHistoryToggle(value === 'history')}
          >
            <AccordionItem value="history">
              <AccordionTrigger>
                {historyOpen ? tc('historyClose') : tc('historyOpen')}
              </AccordionTrigger>
              <AccordionContent>
                {historyLoading && historyItems.length === 0 ? (
                  <PanelLoading label={tc('loading')} rows={2} />
                ) : null}
                {undoError ? (
                  <Alert
                    tone="danger"
                    density="compact"
                    description={undoError === 'stale' ? tc('undoStale') : tc('undoFailed')}
                  />
                ) : null}
                {historyError ? (
                  <StateNotice
                    kind="error"
                    message={tc('historyLoadFailed')}
                    action={{
                      label: t('actions.retry'),
                      onAction: () => void loadHistoryPage(1, true),
                    }}
                  />
                ) : null}
                {historyLoaded && historyItems.length === 0 && !historyError ? (
                  <StateNotice kind="empty" message={tc('historyEmpty')} />
                ) : null}
                {historyItems.length ? (
                  <ul className={styles.historyRows}>
                    {historyItems.map((entry) => {
                      const actorKey =
                        entry.actor_type === 'ai_employee' ? 'ai_employee' : entry.actor_type
                      const sourceKey =
                        entry.source === 'company.classification.manual'
                          ? 'manual'
                          : entry.source === 'company.classification.undo'
                            ? 'undo'
                            : 'unknown'
                      const isLatestManual =
                        entry.id === classification?.version &&
                        entry.source === 'company.classification.manual'
                      return (
                        <li key={entry.id}>
                          <div>
                            <span>{fieldChanges(entry)}</span>
                            <small>
                              {format.dateTime(new Date(entry.created_at), {
                                dateStyle: 'medium',
                                timeStyle: 'short',
                              })}
                              {' · '}
                              {tc(`actors.${actorKey}`)}
                              {' · '}
                              {tc(`sources.${sourceKey}`)}
                            </small>
                          </div>
                          {isLatestManual ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={
                                undoingId !== null ||
                                saving ||
                                classification === null ||
                                hasChanges
                              }
                              loading={undoingId === entry.id}
                              onClick={() => void undo(entry)}
                            >
                              {tc('undo')}
                            </Button>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
                {historyHasMore ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={historyLoadingMore}
                    onClick={() => void loadHistoryPage(historyPage + 1, false)}
                  >
                    {tc('loadMoreHistory')}
                  </Button>
                ) : null}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </dd>
      </div>
    </>
  )
}

export function CompanyDetailsView({
  company,
  profile,
  tenantId,
  contacts,
  contactOptions,
  onProfileChanged,
  onCompanyChanged,
  onDeleted,
  goals,
  setupModel,
}: CompanyDetailsViewProps) {
  const locale = useLocale().toLowerCase().startsWith('de') ? 'de' : 'en'
  const c = copy[locale]
  const t = useTranslations('crm.companiesWorkspace')
  const format = useFormatter()
  const [editor, setEditor] = useState<Editor>(null)
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [mailOpen, setMailOpen] = useState(false)
  const primaryAddress =
    profile.addresses.find((row) => row.valid_to === null && row.primary) ??
    profile.addresses.find((row) => row.valid_to === null)
  const primaryPhone =
    profile.phones.find((row) => row.valid_to === null && row.primary) ??
    profile.phones.find((row) => row.valid_to === null)
  const primaryContact = contacts.find((contact) => contact.is_primary) ?? null
  const missingSetupFields = [
    company.website,
    company.industry,
    company.size,
    primaryAddress?.value_raw,
    primaryPhone?.value_raw,
    profile.logo_asset?.id,
  ].filter((value) => !value).length
  const primaryContactName = primaryContact
    ? primaryContact.first_name.trim() || personName(primaryContact)
    : null
  const websiteHref = company.website
    ? /^https?:\/\//i.test(company.website)
      ? company.website
      : `https://${company.website}`
    : null
  const created = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(company.created_at)),
    [company.created_at, locale]
  )
  const updated = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(company.updated_at)),
    [company.updated_at, locale]
  )
  const subtitle = [company.industry, primaryAddress?.locality].filter((value): value is string =>
    Boolean(value)
  )
  const logoButton = (
    <button // design-guard-allow: the company logo itself opens the company data; no canonical control draws an image alone
      type="button"
      className={styles.logoButton}
      aria-label={c.editProfile}
      title={c.editProfile}
      onClick={() => setEditor('profile')}
    >
      <CompanyMark name={company.name} logo={profile.logo_asset} />
    </button>
  )
  const editAction = (
    <span className={panelStyles.headAction}>
      <Button variant="ghost" size="xs" onClick={() => setEditor('profile')}>
        {c.editProfile}
      </Button>
    </span>
  )
  const peopleAction = (
    <span className={panelStyles.headAction}>
      <Button variant="ghost" size="xs" onClick={() => setEditor('contacts')}>
        {c.manageContacts}
      </Button>
    </span>
  )
  const unknown = (
    <span className={styles.unknown} title={c.unknown}>
      ?
    </span>
  )

  return (
    <div className={styles.detailsRoot}>
      <div className={panelStyles.header}>
        <PageHeader
          title={company.name}
          titleAside={
            <Badge size="xs" tone="success">
              {c.active}
            </Badge>
          }
          description={subtitle.length ? subtitle.join(' · ') : undefined}
          leading={logoButton}
          actions={
            <>
              {primaryContact?.email && primaryContactName ? (
                <Button asChild size="sm" leadingIcon="action.send">
                  <Link
                    href={`/contacts/${encodeURIComponent(primaryContact.id)}?tab=communication&compose=new`}
                  >
                    {c.writeTo.replace('{name}', primaryContactName)}
                  </Link>
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="neutral"
                  leadingIcon="field.email"
                  disabled
                  title={c.unavailable}
                >
                  {c.write}
                </Button>
              )}
              <Button size="sm" variant="neutral" onClick={() => setMailOpen(true)}>
                {c.allEmails}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    iconOnly
                    icon="action.more"
                    size="sm"
                    variant="neutral"
                    aria-label={c.more}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem icon="action.edit" onSelect={() => setEditing(true)}>
                    {t('actions.edit')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    icon="action.companySetup"
                    disabled={
                      setupModel.running || setupModel.loading || setupModel.pendingId !== null
                    }
                    onSelect={() => void setupModel.start()}
                  >
                    <span className={styles.menuCopy}>
                      {setupModel.status?.run ? t('setupInline.runAgain') : t('actions.setup')}
                      {setupModel.status?.run?.started_at ? (
                        <small>
                          {t('setupInline.lastRun', {
                            datetime: format.dateTime(new Date(setupModel.status.run.started_at), {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            }),
                          })}
                        </small>
                      ) : null}
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="danger" onSelect={() => setDeleting(true)}>
                    {t('actions.delete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          }
        />
      </div>

      <CompanySetupBanner
        model={setupModel}
        onJumpToReview={() =>
          document.querySelector<HTMLElement>('[data-setup-review-field]')?.scrollIntoView({
            behavior: 'smooth',
            block: 'center',
          })
        }
      />
      <CompanySetupFieldReview field="name" model={setupModel} />
      <CompanySetupFieldReview field="logo" model={setupModel} />

      <div className={styles.primaryGrid}>
        <PanelCard
          title={c.company}
          titleId="company-facts-title"
          aria-labelledby="company-facts-title"
          icon="entity.company"
          actions={editAction}
        >
          <CompanySetupFactActions
            model={setupModel}
            showStart={!setupModel.running && (!websiteHref || missingSetupFields >= 4)}
          />
          <dl className={styles.facts}>
            <div>
              <dt>{t('facts.website')}</dt>
              <dd>
                {websiteHref ? (
                  <a href={websiteHref} target="_blank" rel="noreferrer">
                    {company.website}
                  </a>
                ) : (
                  unknown
                )}
                <CompanySetupFieldReview field="website" model={setupModel} />
              </dd>
            </div>
            <div>
              <dt>{t('facts.address')}</dt>
              <dd>
                <span className={styles.editableFact}>
                  <EditableValue onClick={() => setEditor('profile')}>
                    {primaryAddress?.value_raw || '?'}
                  </EditableValue>
                </span>
                <CompanySetupFieldReview field="address" model={setupModel} />
              </dd>
            </div>
            <div>
              <dt>{t('facts.companyPhone')}</dt>
              <dd>
                <span className={styles.editableFact}>
                  <EditableValue onClick={() => setEditor('profile')}>
                    {primaryPhone?.value_raw || '?'}
                  </EditableValue>
                </span>
                <CompanySetupFieldReview field="phone" model={setupModel} />
              </dd>
            </div>
            <div>
              <dt>{t('facts.industry')}</dt>
              <dd>
                {company.industry || unknown}
                {company.size ? ` · ${company.size}` : ''}
                <CompanySetupFieldReview field="industry" model={setupModel} />
                <CompanySetupFieldReview field="size" model={setupModel} />
              </dd>
            </div>
            <div>
              <dt>{c.vat}</dt>
              <dd>{unknown}</dd>
            </div>
            <div>
              <dt>{c.billing}</dt>
              <dd>{unknown}</dd>
            </div>
            <div>
              <dt>{c.labels}</dt>
              <dd>
                <CompanyLabelsRow companyId={company.id} />
              </dd>
            </div>
            <div>
              <dt>{c.record}</dt>
              <dd>
                {c.created} {created} · {updated} {c.updated}
              </dd>
            </div>
          </dl>
        </PanelCard>

        <div className={styles.rightColumn}>
          <PanelCard
            title={
              contacts.length > 0 ? (
                <CountedTitle title={c.people} count={contacts.length} />
              ) : (
                c.people
              )
            }
            titleId="people-here-title"
            aria-labelledby="people-here-title"
            icon="entity.contact"
            actions={peopleAction}
          >
            {contacts.length ? (
              <ul className={panelStyles.rows}>
                {contacts.map((contact) => (
                  <li key={contact.id} className={styles.personRow}>
                    <Avatar size="xs" name={personName(contact)} decorative />
                    <span className={panelStyles.copy}>
                      <Link
                        className={panelStyles.rowLink}
                        href={`/contacts/${encodeURIComponent(contact.id)}`}
                        title={personName(contact)}
                        aria-label={personName(contact)}
                      >
                        {personName(contact)}
                      </Link>
                      <span className={panelStyles.rowMeta}>
                        {contact.role_title ||
                          contact.department ||
                          (contact.is_primary ? c.primary : c.unknown)}
                      </span>
                    </span>
                    <span className={panelStyles.rowMeta} title={c.unknown}>
                      ?
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <StateNotice kind="empty" message={c.noContacts} />
            )}
          </PanelCard>

          <CompanyLastEmails companyId={company.id} open={mailOpen} onOpenChange={setMailOpen} />
        </div>
      </div>

      <section className={styles.definitionSection} aria-labelledby="company-definition-title">
        <header className={styles.definitionHeader}>
          <h2 id="company-definition-title">{c.how.replace('{company}', company.name)}</h2>
          <p>{c.howDescription}</p>
        </header>
        <PanelCard title={c.definition} icon="entity.article" aside={`${c.source}: ?`}>
          <p className={styles.definitionText}>?</p>
          <dl className={styles.definitionFacts}>
            <div>
              <dt>{c.accountOwner}</dt>
              <dd>?</dd>
            </div>
            <div>
              <dt>{c.aiLead}</dt>
              <dd>?</dd>
            </div>
            <div>
              <dt>{c.industry}</dt>
              <dd>{company.industry || '?'}</dd>
            </div>
            <CompanyClassificationFields key={company.id} companyId={company.id} />
            <div>
              <dt>{c.clientSince}</dt>
              <dd>?</dd>
            </div>
            <div>
              <dt>{c.contractUntil}</dt>
              <dd>?</dd>
            </div>
            <div>
              <dt>{c.volume}</dt>
              <dd>?</dd>
            </div>
            <div>
              <dt>{c.retainer}</dt>
              <dd>?</dd>
            </div>
          </dl>
        </PanelCard>
        <div className={styles.lowerCards}>
          <PanelCard
            title={c.goals}
            as="h3"
            icon="entity.goal"
            aside={goals.length || undefined}
            description={c.goalsDescription}
          >
            {goals.length ? (
              <ul className={panelStyles.rows}>
                {goals.map((goal) => (
                  <li key={goal.id} className={styles.goalRow}>
                    <span>{goal.title}</span>
                    <Badge size="xs" icon={false}>
                      {goal.status}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <StateNotice kind="empty" message={c.noGoals} />
            )}
          </PanelCard>
          <CompanyAssignmentsPanel companyId={company.id} />
        </div>
      </section>

      <Sheet
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null)
        }}
      >
        <SheetContent
          side="right"
          size="lg"
          title={editor === 'profile' ? c.editProfile : c.manageContacts}
          closeLabel={c.close}
        >
          {editor === 'profile' ? (
            <CompanyProfilePanel
              companyId={company.id}
              profile={profile}
              onChanged={onProfileChanged}
            />
          ) : null}
          {editor === 'contacts' ? (
            <CompanyContactsList
              companyId={company.id}
              companyName={company.name}
              companyDomain={companyDomain(websiteHref)}
              contacts={contacts}
              allContacts={contactOptions}
              tenantId={tenantId}
            />
          ) : null}
        </SheetContent>
      </Sheet>
      <EditCompanyDialog
        company={
          editing
            ? {
                id: company.id,
                tenant_id: tenantId,
                name: company.name,
                website: company.website,
                industry: company.industry,
                size: company.size,
              }
            : null
        }
        onOpenChange={setEditing}
        onSaved={onCompanyChanged}
      />
      <DeleteCompanyDialog
        company={deleting ? { id: company.id, name: company.name } : null}
        onOpenChange={setDeleting}
        onDeleted={(deleted) => onDeleted(deleted.id)}
      />
    </div>
  )
}
