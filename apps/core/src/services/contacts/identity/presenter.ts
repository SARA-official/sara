import { createHash } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { ContactTable } from '../../../config/database'
import type { ContactOriginFacts } from './repository'
import { ContactsV2DetailsSchema } from '@sara/contracts'
import type { z } from 'zod'
import { extractLegacyChannels } from '../channels/legacy'
import { normalizeChannel } from '../channels/normalize'
import type { CurrentChannelState } from '../channels/service'

export type ContactIdentityDetails = z.output<typeof ContactsV2DetailsSchema>

/** Lifecycle, labels, and restore decision measured by the repository on the database clock. */
export interface ContactIdentityState {
  /** Recorded origin facts; omitted = not read (the field is then left out). */
  origin?: NonNullable<ContactIdentityDetails['origin']>
  /** `null` = no current company; omitted = not read (the field is then left out). */
  company?: { id: string; name: string; role_title: string | null } | null
  lifecycle?: {
    deleted_at: Date | null
    deleted_by: string | null
    purge_at: Date | null
    restorable: boolean
  }
  labels?: Array<{
    id: string
    name: string
    color_key: string
    sort_order: number
    archived_at: Date | string | null
    version: number
  }>
  /**
   * The contact's current canonical channels; omitted = not read, and the detail then presents
   * the legacy record alone with `source_quality: 'unknown'`, as before the canonical tables.
   */
  channels?: CurrentChannelState
  /** Set when this contact was merged away: where its redirect chain ends, and when. */
  mergedInto?: { id: string; merged_at: Date; state: 'active' | 'trash' | 'missing' }
  /**
   * Whether the principal's tenant role may write contacts (`canWriteContacts`). `false` makes
   * the detail read-only with `reason_code: 'role_read_only'`; omitted = not evaluated (a
   * mutation result, which only a writer receives).
   */
  canWrite?: boolean
}

type LifecyclePresentation = Pick<ContactIdentityDetails, 'lifecycle' | 'capability'>

/**
 * A trashed contact is read-only: identity writes are refused by Core, so `write` is false and
 * the only offered action is `restore`, and only while the database clock is before `purge_at`.
 * Writes need a writing tenant role (`admin` or `user`, the rule contact relation, label and
 * merge writes enforce); a `viewer` reads the contact and is offered no action at all.
 */
function presentLifecycle(
  state: ContactIdentityState['lifecycle'],
  canWrite = true
): LifecyclePresentation {
  if (!canWrite) {
    const lifecycle = presentLifecycle(state).lifecycle
    return {
      lifecycle,
      capability: {
        read: true,
        write: false,
        manage: false,
        reason_code: 'role_read_only',
        binding_state: 'ready',
        action_types: [],
      },
    }
  }
  if (!state?.deleted_at) {
    return {
      lifecycle: { state: 'active', deleted_at: null, deleted_by: null, purge_at: null },
      capability: {
        read: true,
        write: true,
        manage: false,
        reason_code: null,
        binding_state: 'ready',
        action_types: ['patch', 'delete'],
      },
    }
  }
  return {
    lifecycle: {
      state: 'trash',
      deleted_at: state.deleted_at.toISOString(),
      // person_lifecycle_pair guarantees both columns whenever deleted_at is set.
      deleted_by: state.deleted_by as string,
      purge_at: (state.purge_at as Date).toISOString(),
    },
    capability: {
      read: true,
      write: false,
      manage: false,
      reason_code: state.restorable ? 'contact_in_trash' : 'restore_expired',
      binding_state: 'ready',
      action_types: state.restorable ? ['restore'] : [],
    },
  }
}

/**
 * A merged-away contact is history: its redirect names the surviving contact, which is where
 * edits, deletion and new evidence go. It is read-only and offers no action of its own.
 */
function presentMerged(
  state: ContactIdentityState['mergedInto'],
  base: LifecyclePresentation
): LifecyclePresentation {
  if (!state) return base
  return {
    lifecycle: base.lifecycle,
    capability: {
      read: true,
      write: false,
      manage: false,
      reason_code: 'contact_merged',
      binding_state: 'ready',
      action_types: [],
    },
  }
}

function stableLegacyChannelId(contactId: string, type: string, value: string): string {
  const hex = createHash('sha256').update(`${contactId}\0${type}\0${value}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function channelValues(value: unknown): Array<{ value: string; label: string | null }> {
  if (typeof value === 'string') return value.trim() ? [{ value: value.trim(), label: null }] : []
  if (Array.isArray(value)) return value.flatMap(channelValues)
  if (!value || typeof value !== 'object') return []
  const row = value as Record<string, unknown>
  const raw =
    row.value ??
    row.email ??
    row.address ??
    row.phone ??
    row.number ??
    row.display ??
    row.raw ??
    row.formatted
  return typeof raw === 'string' && raw.trim()
    ? [{ value: raw.trim(), label: typeof row.label === 'string' ? row.label : null }]
    : []
}

type OriginEntry = NonNullable<ContactIdentityDetails['origin']>['entries'][number]

const viennaMailDate = new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna',
  dateStyle: 'medium',
  timeStyle: 'short',
})

function iso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string' && value && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString()
  }
  return null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * The record's origin, only from what was recorded: how it was created (metadata `source`, the
 * address candidate, a provider import), merges, where the picture came from, provider links.
 * Nothing recorded about the creation → quality `unknown`, never a plausible-sounding sentence.
 */
export function presentOrigin(
  person: Selectable<ContactTable>,
  facts: ContactOriginFacts,
  picture?: { file: string | null; sentAt: Date | null } | null
): NonNullable<ContactIdentityDetails['origin']> {
  const metadata = (person.metadata ?? {}) as Record<string, unknown>
  const created = iso(person.created_at)
  const entries: OriginEntry[] = []
  const source = text(metadata.source)
  const imported =
    metadata.integration_import && typeof metadata.integration_import === 'object'
      ? (metadata.integration_import as Record<string, unknown>)
      : null
  if (source === 'canonical-agent') {
    entries.push({ code: 'other', at: created, facts: { source, agent_id: text(metadata.agent_id),
      run_id: text(metadata.run_id), step_id: text(metadata.step_id), turn_id: text(metadata.chat_turn_id) } })
  } else if (source === 'research' || source === 'document') {
    const origin = metadata.auto_creation_source && typeof metadata.auto_creation_source === 'object'
      ? metadata.auto_creation_source as Record<string, unknown> : {}
    entries.push({ code: source, at: created,
      facts: { source_url: text(origin.sourceUrl), source_ref: text(origin.sourceRef), run_id: text(origin.runId) } })
  } else if (source === 'chat_question' || source === 'chat_contact_request') {
    entries.push({ code: 'chat_question', at: created,
      facts: { turn_id: text(metadata.chat_turn_id), thread_id: text(metadata.chat_thread_id) } })
  } else if (source === 'email_contact_import') {
    entries.push({ code: 'mail_candidate', at: created,
      facts: { candidate_id: text(metadata.candidate_id) } })
  } else if (source === 'sent_contact_candidate') {
    entries.push({
      code: 'sent_mail_candidate',
      at: iso(facts.candidate?.created_at) ?? created,
      facts: {
        address: facts.candidate?.email_norm ?? null,
        sent: facts.candidate?.outbound_count ?? null,
        received: facts.candidate?.inbound_count ?? null,
      },
    })
  } else if (source === 'file_import') {
    entries.push({
      code: 'file_import',
      at: created,
      facts: { row: typeof metadata.import_row === 'number' ? metadata.import_row : null },
    })
  } else if (imported) {
    entries.push({
      code: 'provider_import',
      at: iso(imported.imported_at) ?? created,
      facts: {
        provider: text(imported.source_provider),
        organisation: text(imported.source_org_name),
        mode: text(imported.mode),
      },
    })
  } else if (source === 'linkedin') {
    entries.push({ code: 'linkedin', at: created, facts: {} })
  } else if (source === 'manual') {
    entries.push({ code: 'manual', at: created, facts: {} })
  } else if (source) {
    entries.push({ code: 'other', at: created, facts: { source } })
  }
  const creationRecorded = entries.length > 0
  // Exact source metadata is separate from human notes and never changes the recorded creator.
  if (Array.isArray(metadata.source_evidence)) {
    for (const item of metadata.source_evidence) {
      if (!item || typeof item !== 'object') continue
      const evidence = item as Record<string, unknown>
      if (!text(evidence.source_url)) continue
      entries.push({ code: 'other', at: null, facts: { source: 'source_tool',
        source_url: text(evidence.source_url), source_ref: text(evidence.source_ref),
        run_id: text(evidence.run_id), step_id: text(evidence.step_id),
        write_step_id: text(evidence.write_step_id), evidence_level: text(evidence.evidence_level) } })
    }
  }
  if (Array.isArray(metadata.merge_history)) {
    for (const merge of metadata.merge_history as Array<Record<string, unknown>>) {
      if (!merge || typeof merge !== 'object') continue
      entries.push({
        code: 'merge',
        at: iso(merge.at),
        facts: { name: text(merge.source_name), address: text(merge.source_email) },
      })
    }
  }
  const pictureSource = text(metadata.avatar_source)
  if (pictureSource === 'mail') {
    entries.push({
      code: 'picture_mail',
      at: iso(metadata.avatar_updated_at),
      facts: {
        file: text(picture?.file),
        mail_date: picture?.sentAt ? `${viennaMailDate.format(picture.sentAt)} Vienna` : null,
      },
    })
  } else if (pictureSource === 'dam') {
    entries.push({
      code: 'picture_file',
      at: iso(metadata.avatar_updated_at),
      facts: { file: text(picture?.file) },
    })
  } else if (pictureSource) {
    entries.push({
      code: 'picture_web_search',
      at: iso(metadata.avatar_updated_at),
      facts: { service: pictureSource },
    })
  } else if (person.avatar_uploaded_at) {
    entries.push({ code: 'picture_upload', at: iso(person.avatar_uploaded_at), facts: {} })
  }
  for (const link of facts.links) {
    entries.push({
      code: 'provider_link',
      at: iso(link.linked_at),
      facts: { provider: link.source_provider, name_quality: link.name_quality },
    })
  }
  return { quality: creationRecorded ? 'complete' : 'unknown', entries }
}

type Channel = ContactIdentityDetails['channels'][number]
type LegacyEntry = Channel & { key: string }

/** What the legacy record says, exactly as the detail has always read it. */
function legacyChannelEntries(person: Selectable<ContactTable>): LegacyEntry[] {
  const contacts = person.contacts ?? {}
  const entries: LegacyEntry[] = []
  const seen = new Set<string>()
  const push = (entry: Channel) =>
    entries.push({
      ...entry,
      // The same normalization the canonical rows were written with, so both sides meet.
      key: `${entry.type}:${normalizeChannel(entry.type, entry.value) ?? entry.normalized_value}`,
    })
  for (const [type, keys] of [
    ['email', ['email', 'emails']],
    ['phone', ['phone', 'phones', 'mobile']],
    ['url', ['website', 'websites', 'urls']],
  ] as const) {
    for (const key of keys) {
      for (const entry of channelValues(contacts[key])) {
        const normalized = type === 'email' ? entry.value.toLowerCase() : entry.value
        const identity = `${type}:${normalized}`
        if (seen.has(identity)) continue
        seen.add(identity)
        push({
          id: stableLegacyChannelId(person.id, type, normalized),
          type,
          value: entry.value,
          normalized_value: normalized,
          label: entry.label,
          primary: key === type,
          source: 'legacy_contacts_json',
          verified: null,
          ambiguous: false,
        })
      }
    }
  }
  for (const entry of channelValues(person.metadata?.website)) {
    const normalized = entry.value.toLowerCase()
    if (seen.has(`url:${normalized}`)) continue
    seen.add(`url:${normalized}`)
    push({
      id: stableLegacyChannelId(person.id, 'url', normalized),
      type: 'url',
      value: entry.value,
      normalized_value: normalized,
      label: entry.label,
      primary: false,
      source: 'legacy_metadata',
      verified: null,
      ambiguous: false,
    })
  }
  return entries
}

type CanonicalLink = CurrentChannelState['links'][number]

/** Where a canonical row came from, in the detail's `source` vocabulary. */
function canonicalSource(link: CanonicalLink): string {
  if (link.origin === 'legacy_import')
    return link.legacy_field_path?.startsWith('metadata.')
      ? 'legacy_metadata'
      : 'legacy_contacts_json'
  if (link.origin === 'unrecorded') return 'contact_channel_link'
  return link.origin
}

/**
 * The record's channels while two stores exist. The legacy record is still what every older
 * writer (identity edit, import, sync, merge) updates, so each of its values is shown, and a
 * canonical row for the same value lends it its identity, verification and ambiguity. Canonical
 * rows the record does not carry are added — unless the backfill copied them from the record
 * and the record has since dropped them: that value was replaced, and stays as history in
 * `/channels`. The record's primary wins wherever it names one.
 */
function presentChannels(
  person: Selectable<ContactTable>,
  state: CurrentChannelState | undefined
): {
  channels: Channel[]
  postalAddresses: string[]
  sourceQuality: NonNullable<ContactIdentityDetails['source_quality']>
} {
  const legacy = legacyChannelEntries(person)
  const legacyAddresses = channelValues((person.contacts ?? {}).addresses).map(
    (entry) => entry.value
  )
  const strip = (entry: LegacyEntry): Channel => {
    const { key, ...channel } = entry
    void key
    return channel
  }
  if (!state)
    return {
      channels: legacy.map(strip),
      postalAddresses: legacyAddresses,
      sourceQuality: 'unknown',
    }
  const extracted = extractLegacyChannels(person)
  const carried = new Set([
    ...legacy.map((entry) => entry.key),
    ...extracted.channels.map((entry) => `${entry.type}:${entry.normalized}`),
  ])
  const byKey = new Map<string, CanonicalLink>()
  for (const link of state.links) {
    const key = `${link.type}:${link.value_norm}`
    if (!byKey.has(key)) byKey.set(key, link)
  }
  const recordPrimary = new Set(legacy.filter((entry) => entry.primary).map((entry) => entry.type))
  const used = new Set<string>()
  const channels: Channel[] = []
  for (const type of ['email', 'phone', 'url'] as const) {
    for (const entry of legacy.filter((item) => item.type === type)) {
      const link = byKey.get(entry.key)
      if (!link || used.has(link.id)) {
        channels.push(strip(entry))
        continue
      }
      used.add(link.id)
      channels.push({
        id: link.id,
        type,
        value: entry.value,
        normalized_value: link.value_norm,
        label: link.label ?? entry.label,
        primary: recordPrimary.has(type) ? entry.primary : link.primary,
        source: canonicalSource(link),
        verified: link.verified,
        ambiguous: link.ambiguous,
      })
    }
    for (const link of state.links) {
      if (link.type !== type || used.has(link.id)) continue
      if (link.origin === 'legacy_import' && !carried.has(`${link.type}:${link.value_norm}`))
        continue
      used.add(link.id)
      channels.push({
        id: link.id,
        type,
        value: link.value_raw.trim() || link.value_raw,
        normalized_value: link.value_norm,
        label: link.label,
        primary: !recordPrimary.has(type) && link.primary,
        source: canonicalSource(link),
        verified: link.verified,
        ambiguous: link.ambiguous,
      })
    }
  }
  const shown = new Set(legacyAddresses.map((value) => value.trim()))
  const carriedAddresses = new Set([
    ...shown,
    ...extracted.addresses.map((entry) => entry.raw.trim()),
  ])
  const postalAddresses = [...legacyAddresses]
  for (const address of state.addresses) {
    const value = address.value_raw.trim()
    if (!value || shown.has(value)) continue
    if (address.origin === 'legacy_import' && !carriedAddresses.has(value)) continue
    shown.add(value)
    postalAddresses.push(value)
  }
  return { channels, postalAddresses, sourceQuality: state.quality }
}

export function presentContactIdentity(
  person: Selectable<ContactTable>,
  relationshipSummaries: ContactIdentityDetails['relationship_summaries'] = [],
  state: ContactIdentityState = {}
): ContactIdentityDetails {
  const contacts = person.contacts ?? {}
  const { channels, postalAddresses, sourceQuality } = presentChannels(person, state.channels)

  const displayName =
    [person.title_before, person.first_name, person.last_name, person.title_after]
      .filter((value) => typeof value === 'string' && value.trim())
      .join(' ')
      .trim() ||
    person.nickname?.trim() ||
    (typeof contacts.email === 'string' ? contacts.email : '') ||
    person.id

  return ContactsV2DetailsSchema.parse({
    id: person.id,
    record_kind: 'contact',
    is_active: person.is_active,
    record_version: person.record_version,
    first_name: person.first_name,
    last_name: person.last_name,
    display_name: displayName,
    title_before: person.title_before ?? null,
    title_after: person.title_after ?? null,
    nickname: person.nickname ?? null,
    gender: person.gender ?? null,
    avatar_url: person.avatar_url ?? null,
    linkedin_url: person.linkedin_url ?? null,
    role: typeof contacts.role === 'string' ? contacts.role : null,
    ...(state.company !== undefined ? { primary_company: state.company } : {}),
    ...(state.origin ? { origin: state.origin } : {}),
    notes: person.notes ?? null,
    preferred_language: person.preferred_language ?? null,
    formality: person.formality ?? null,
    channels,
    postal_addresses: postalAddresses,
    sources: [],
    source_quality: sourceQuality,
    labels: (state.labels ?? []).map((label) => ({
      id: label.id,
      name: label.name,
      color_key: label.color_key,
      sort_order: label.sort_order,
      archived_at:
        label.archived_at instanceof Date ? label.archived_at.toISOString() : label.archived_at,
      version: label.version,
    })),
    tags: person.tags ?? {},
    relationship_summaries: relationshipSummaries,
    waiting: {
      quality: 'unknown',
      value: null,
      counts: null,
      reason_code: 'communication_unbound',
    },
    ...(state.mergedInto
      ? {
          merged_into: {
            id: state.mergedInto.id,
            merged_at: state.mergedInto.merged_at.toISOString(),
            state: state.mergedInto.state,
          },
        }
      : {}),
    ...presentMerged(state.mergedInto, presentLifecycle(state.lifecycle, state.canWrite)),
    created_at: person.created_at.toISOString(),
    updated_at: person.updated_at.toISOString(),
  })
}
