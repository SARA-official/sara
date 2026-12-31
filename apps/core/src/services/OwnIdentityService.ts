/**
 * Workspace own identity: which brands, domains and e-mail addresses are OURS.
 *
 * Decided 2026-10-08 22:04: this is a canonical workspace fact that SARA must know
 * everywhere. This service is the ONE read path. It derives the list from data the workspace
 * already has and applies the manual overrides stored in the registered tenant setting
 * `workspace_own_identity`; a manual entry always wins over derivation and is reversible.
 *
 * Derivation (see docs/progress/workspace-own-identity-2026-10-08.md for the measured numbers):
 *   strong    - domain of a connected mailbox account, an owned mailbox identity or an active
 *               user's e-mail address (identity-backed);
 *             - domain the workspace has sent mail from (From / Reply-To of outbound mail);
 *             - host of a user's `personal_website`;
 *             - company website of a Hat's structured identity (`hat_meta` key
 *               `mandate.identity`), whose legal or brand name becomes the domain's label;
 *             - domain people write TO and whose mail lands in a workspace mailbox, when the
 *               thresholds below hold and at least one identity-backed address exists.
 *   suggested - an inbound recipient domain with evidence below those thresholds.
 * Consumer mail providers are never own DOMAINS; an exact address on one can be own.
 *
 * Privacy: domains and counts are workspace-wide. Addresses are returned only when they belong
 * to the viewer's own mailboxes, account or profile (email_message.user_id /
 * integration_account.user_id / user_profiles.user_id). An address without an owning user is
 * returned to nobody.
 */

import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { withoutDatabaseConnectionScope } from '../config/database-connection-scope'
import { OperationError, ValidationError } from '../utils/errors'
import {
  TenantSettingMutationError,
  tenantSettingsService,
  type TenantSettingsService,
} from './TenantSettingsService'
import { emailHost, isConsumerMailDomain, registrableDomain } from './senderDomainClassification'

export const WORKSPACE_OWN_IDENTITY_SETTING_KEY = 'workspace_own_identity'
/** Visible bound of the manual list. Reaching it is an explicit 409, never a silent drop. */
export const OWN_IDENTITY_MANUAL_ENTRY_LIMIT = 500
export const OWN_IDENTITY_LABEL_MAX_LENGTH = 80
/** tenant.name is varchar(255); a name anybody would read in a switcher is far shorter. */
export const WORKSPACE_NAME_MAX_LENGTH = 120

/** How long one tenant's derived mail evidence is served before it is recomputed. */
export const OWN_IDENTITY_EVIDENCE_TTL_MS = 10 * 60_000

/**
 * Inbound-recipient thresholds, chosen from the Demo owner tenant on 2026-10-08.
 * "Evidence mail" = received mail with exactly one To/Cc recipient that is not a known own address,
 * sent from another domain, without a mailing-list header.
 */
export const OWN_IDENTITY_THRESHOLDS = {
  /** Evidence mails to the domain needed for `strong`. */
  inbound_strong_min_messages: 20,
  /** Different sender domains writing to ONE address of the domain needed for `strong`. */
  inbound_strong_min_sender_domains_per_address: 10,
  /** The newest evidence mail must not be older than this for `strong`. */
  inbound_strong_max_age_months: 24,
  /** Evidence mails needed to be listed as `suggested`; below it the domain is only counted. */
  inbound_suggest_min_messages: 5,
} as const

export const OWN_IDENTITY_SOURCES = [
  'manual',
  'mailbox_account',
  'mailbox_identity',
  'user_email',
  'outbound_from',
  'personal_website',
  'hat_identity',
  'inbound_recipient',
] as const
export type OwnIdentitySource = (typeof OWN_IDENTITY_SOURCES)[number]
export type OwnIdentityStrength = 'strong' | 'suggested'
export type OwnIdentityEntryKind = 'domain' | 'address'
export type OwnIdentityManualState = 'own' | 'not_own' | 'test_sender'
export type OwnIdentityAddressRole = 'own' | 'test_sender'

/** Sites a personal_website can point at without the site being the user's own domain. */
const PUBLIC_PROFILE_HOSTS: readonly string[] = [
  'linkedin.com',
  'xing.com',
  'facebook.com',
  'instagram.com',
  'x.com',
  'twitter.com',
  'threads.net',
  'tiktok.com',
  'youtube.com',
  'github.com',
  'gitlab.com',
  'medium.com',
  'substack.com',
  'linktr.ee',
  'about.me',
  'calendly.com',
  'notion.site',
  'google.com',
  'wixsite.com',
  'webflow.io',
  'carrd.co',
]

/** RFC 2606 / RFC 6761 names: never a real domain of anybody. */
const RESERVED_TLDS = new Set(['local', 'localhost', 'invalid', 'test', 'example', 'internal'])
const RESERVED_DOMAINS = new Set(['example.com', 'example.net', 'example.org'])

export function isReservedDomain(domain: string): boolean {
  const tld = domain.slice(domain.lastIndexOf('.') + 1)
  return RESERVED_TLDS.has(tld) || RESERVED_DOMAINS.has(domain)
}

function isPublicProfileHost(domain: string): boolean {
  return PUBLIC_PROFILE_HOSTS.some((entry) => domain === entry || domain.endsWith(`.${entry}`))
}

const ADDRESS_PATTERN = /^[^@\s]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/

export function normalizeAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const address = value.trim().toLowerCase()
  return ADDRESS_PATTERN.test(address) && address.length <= 320 ? address : null
}

/** `local+tag@host` -> `local@host`: a plus alias is delivered to the same mailbox. */
export function stripPlusTag(address: string): string {
  const at = address.lastIndexOf('@')
  return `${address.slice(0, at).replace(/\+.*$/, '')}${address.slice(at)}`
}

// ---------------------------------------------------------------------------------------------
// Raw inputs (one snapshot per tenant, cached)
// ---------------------------------------------------------------------------------------------

export interface OwnIdentitySeedRow {
  source: 'mailbox_account' | 'mailbox_identity' | 'user_email' | 'personal_website' | 'hat_identity'
  /** An e-mail address, or the website URL for `personal_website` / `hat_identity`. */
  value: string | null
  /** Whose it is; null = workspace-scoped. */
  user_id: string | null
  /** `hat_identity` only: the company's legal name, else its brand name. */
  label?: string | null
}

export interface OwnIdentityOutboundRow {
  address: string | null
  user_id: string | null
  messages: number
  first_at: Date | string | null
  last_at: Date | string | null
}

export interface OwnIdentityInboundRow {
  /** total = all received mail addressed to the host; evidence / list_mail = see thresholds. */
  kind: 'total' | 'evidence' | 'list_mail'
  host: string
  addr: string | null
  sender_host: string | null
  user_id: string | null
  messages: number
  first_at: Date | string | null
  last_at: Date | string | null
}

type OwnIdentitySources = Pick<OwnIdentityInputs, 'workspaceName' | 'seeds' | 'outbound'>
type OwnIdentitySourceEntry = {
  value?: OwnIdentitySources
  expiresAt: number
  pending?: Promise<OwnIdentitySources>
}
type OwnIdentityLoad = {
  inputs: Promise<OwnIdentityInputs>
  sources?: Promise<OwnIdentitySources>
}

export interface OwnIdentityInputs {
  computedAt: Date
  /** False while the received-mail evidence is still being computed (identity + sent mail only). */
  inboundComplete: boolean
  workspaceName: string | null
  seeds: OwnIdentitySeedRow[]
  outbound: OwnIdentityOutboundRow[]
  inbound: OwnIdentityInboundRow[]
}

export interface StoredOwnIdentityEntry {
  kind: OwnIdentityEntryKind
  value: string
  state: OwnIdentityManualState
  label: string | null
  /** Address entries belong to one user; domain entries are workspace-wide (null). */
  user_id: string | null
  changed_at: string
  changed_by: string | null
}

interface StoredOwnIdentitySettings {
  entries?: StoredOwnIdentityEntry[]
}

// ---------------------------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------------------------

export interface OwnIdentityEvidence {
  source: OwnIdentitySource
  /** Mails behind this source; null when the source is not mail (account, profile, manual). */
  messages: number | null
  /** inbound_recipient only: evidence mails as defined by the thresholds. */
  evidence_messages: number | null
  /** inbound_recipient only: most different sender domains writing to one address. */
  sender_domains: number | null
  /** Own addresses on the domain known from this source (a count, never the addresses). */
  addresses: number | null
  first_seen: string | null
  last_seen: string | null
}

export interface OwnIdentityDomain {
  domain: string
  /** The strongest source; `evidence` lists every source. */
  source: OwnIdentitySource
  strength: OwnIdentityStrength
  manual: boolean
  label: string | null
  evidence: OwnIdentityEvidence[]
  first_seen: string | null
  last_seen: string | null
}

export interface OwnIdentityAddress {
  address: string
  source: OwnIdentitySource
  strength: OwnIdentityStrength
  manual: boolean
  messages: number | null
}

export interface OwnIdentity {
  workspace_name: string | null
  /** Applied: SARA and every consumer treat these as ours. */
  domains: OwnIdentityDomain[]
  /** Not applied: shown for one-click adoption. */
  suggested: OwnIdentityDomain[]
  /** Manual exclusions, with what derivation would have said. */
  removed: Array<{
    kind: OwnIdentityEntryKind
    value: string
    removed_at: string
    derived_strength: OwnIdentityStrength | null
  }>
  /** The viewer's own addresses only (see the privacy note in the file header). */
  addresses: OwnIdentityAddress[]
  suggested_addresses: OwnIdentityAddress[]
  /** Exact viewer addresses explicitly treated as external, even on an own domain. */
  test_sender_addresses: string[]
  address_scope: 'viewer' | 'none'
  /** At least one connected mailbox, owned identity or active user address exists. */
  identity_seed_present: boolean
  /** Inbound recipient domains with evidence below `inbound_suggest_min_messages`: counted only. */
  below_suggestion_threshold: number
  thresholds: typeof OWN_IDENTITY_THRESHOLDS
  manual_entries: number
  manual_entry_limit: number
  revision: number
  /** False: the received-mail evidence was not ready; inbound-only domains may still be missing. */
  inbound_evidence_complete: boolean
  computed_at: string
}

/** One line, no markup characters, bounded: labels and names end up in a model prompt. */
export function cleanLabel(value: unknown, maxLength: number = OWN_IDENTITY_LABEL_MAX_LENGTH): string | null {
  if (typeof value !== 'string') return null
  const label = value
    .replace(/[<>\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim()
  return label || null
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function minIso(left: string | null, right: string | null): string | null {
  if (!left) return right
  if (!right) return left
  return left < right ? left : right
}

function maxIso(left: string | null, right: string | null): string | null {
  if (!left) return right
  if (!right) return left
  return left > right ? left : right
}

interface DomainWork {
  evidence: Map<OwnIdentitySource, OwnIdentityEvidence & { addressSet: Set<string> }>
}

interface AddressWork {
  source: OwnIdentitySource
  strength: OwnIdentityStrength
  messages: number | null
  /** The users it belongs to; null = no owning user, shown to nobody (its domain still counts). */
  users: Set<string> | null
}

const SOURCE_RANK = new Map<OwnIdentitySource, number>(
  OWN_IDENTITY_SOURCES.map((source, index) => [source, index])
)

function touchEvidence(
  work: Map<string, DomainWork>,
  domain: string,
  source: OwnIdentitySource
): OwnIdentityEvidence & { addressSet: Set<string> } {
  let entry = work.get(domain)
  if (!entry) {
    entry = { evidence: new Map() }
    work.set(domain, entry)
  }
  let evidence = entry.evidence.get(source)
  if (!evidence) {
    evidence = {
      source,
      messages: null,
      evidence_messages: null,
      sender_domains: null,
      addresses: null,
      first_seen: null,
      last_seen: null,
      addressSet: new Set(),
    }
    entry.evidence.set(source, evidence)
  }
  return evidence
}

function noteAddress(
  map: Map<string, AddressWork>,
  address: string,
  next: { source: OwnIdentitySource; strength: OwnIdentityStrength; messages: number | null },
  userId: string | null
) {
  const current = map.get(address)
  if (!current) {
    map.set(address, { ...next, users: userId ? new Set([userId]) : null })
    return
  }
  if (current.users) {
    if (userId) current.users.add(userId)
    else current.users = null
  }
  if (next.messages !== null) current.messages = (current.messages ?? 0) + next.messages
  const stronger =
    (next.strength === 'strong' && current.strength !== 'strong') ||
    (next.strength === current.strength &&
      (SOURCE_RANK.get(next.source) ?? 99) < (SOURCE_RANK.get(current.source) ?? 99))
  if (stronger) {
    current.source = next.source
    current.strength = next.strength
  }
}

/**
 * Pure derivation: raw inputs + manual entries -> the own identity one viewer may see.
 * `viewerUserId` null = no address is returned (domains only).
 */
export function deriveOwnIdentity(input: {
  inputs: OwnIdentityInputs
  entries: StoredOwnIdentityEntry[]
  revision: number
  viewerUserId: string | null
  now?: Date
}): OwnIdentity {
  const { inputs, entries, viewerUserId } = input
  const now = input.now ?? new Date()
  const thresholds = OWN_IDENTITY_THRESHOLDS
  const domainWork = new Map<string, DomainWork>()
  const ownAddresses = new Map<string, AddressWork>()
  const suggestedAddresses = new Map<string, AddressWork>()
  const derivedLabels = new Map<string, string>()
  let identitySeedPresent = false

  // 1. Identity-backed seeds and the profile website.
  for (const seed of inputs.seeds) {
    if (seed.source === 'hat_identity') {
      // A Hat names a company the workspace acts as: its website is ours, its name labels it.
      const domain = registrableDomain(seed.value)
      if (!domain || isReservedDomain(domain)) continue
      if (isConsumerMailDomain(domain) || isPublicProfileHost(domain)) continue
      touchEvidence(domainWork, domain, 'hat_identity')
      const label = cleanLabel(seed.label)
      if (label && !derivedLabels.has(domain)) derivedLabels.set(domain, label)
      continue
    }
    if (seed.source === 'personal_website') {
      const domain = registrableDomain(seed.value)
      if (!domain || isReservedDomain(domain)) continue
      if (isConsumerMailDomain(domain) || isPublicProfileHost(domain)) continue
      touchEvidence(domainWork, domain, 'personal_website')
      continue
    }
    const address = normalizeAddress(seed.value)
    const domain = address ? registrableDomain(emailHost(address)) : null
    if (!address || !domain || isReservedDomain(domain)) continue
    identitySeedPresent = true
    noteAddress(
      ownAddresses,
      address,
      { source: seed.source, strength: 'strong', messages: null },
      seed.user_id
    )
    if (isConsumerMailDomain(domain)) continue
    const evidence = touchEvidence(domainWork, domain, seed.source)
    evidence.addressSet.add(address)
  }

  // 2. Outbound From / Reply-To.
  for (const row of inputs.outbound) {
    const address = normalizeAddress(row.address)
    const domain = address ? registrableDomain(emailHost(address)) : null
    if (!address || !domain || isReservedDomain(domain)) continue
    const messages = Number(row.messages) || 0
    noteAddress(
      ownAddresses,
      address,
      { source: 'outbound_from', strength: 'strong', messages },
      row.user_id
    )
    if (isConsumerMailDomain(domain)) continue
    const evidence = touchEvidence(domainWork, domain, 'outbound_from')
    evidence.messages = (evidence.messages ?? 0) + messages
    evidence.addressSet.add(address)
    evidence.first_seen = minIso(evidence.first_seen, toIso(row.first_at))
    evidence.last_seen = maxIso(evidence.last_seen, toIso(row.last_at))
  }

  // 3. Inbound recipients, folded from hosts to registrable domains.
  interface InboundAddress {
    messages: number
    senders: Set<string>
    users: Set<string>
  }
  interface InboundDomain {
    total: number
    evidenceMessages: number
    addresses: Map<string, InboundAddress>
    first: string | null
    last: string | null
    evidenceLast: string | null
  }
  const inbound = new Map<string, InboundDomain>()
  const inboundOf = (domain: string): InboundDomain => {
    let entry = inbound.get(domain)
    if (!entry) {
      entry = {
        total: 0,
        evidenceMessages: 0,
        addresses: new Map(),
        first: null,
        last: null,
        evidenceLast: null,
      }
      inbound.set(domain, entry)
    }
    return entry
  }
  for (const row of inputs.inbound) {
    const domain = registrableDomain(row.host)
    if (!domain || isReservedDomain(domain)) continue
    const messages = Number(row.messages) || 0
    const entry = inboundOf(domain)
    if (row.kind === 'total') {
      entry.total += messages
      entry.first = minIso(entry.first, toIso(row.first_at))
      entry.last = maxIso(entry.last, toIso(row.last_at))
      continue
    }
    if (row.kind !== 'evidence' || !row.addr) continue
    const senderDomain = registrableDomain(row.sender_host)
    // Mail a domain sends to itself (a newsletter addressed to its own list address, internal
    // mail) says nothing about who else owns an address there.
    if (!senderDomain || senderDomain === domain) continue
    entry.evidenceMessages += messages
    entry.evidenceLast = maxIso(entry.evidenceLast, toIso(row.last_at))
    let address = entry.addresses.get(row.addr)
    if (!address) {
      address = { messages: 0, senders: new Set(), users: new Set() }
      entry.addresses.set(row.addr, address)
    }
    address.messages += messages
    address.senders.add(senderDomain)
    if (row.user_id) address.users.add(row.user_id)
  }

  const strongCutoff = new Date(now)
  strongCutoff.setUTCMonth(strongCutoff.getUTCMonth() - thresholds.inbound_strong_max_age_months)
  const strongCutoffIso = strongCutoff.toISOString()

  const manualDomains = new Map<string, StoredOwnIdentityEntry>()
  const manualAddresses = new Map<string, StoredOwnIdentityEntry>()
  for (const entry of entries) {
    if (entry.kind === 'domain') manualDomains.set(entry.value, entry)
    else if (viewerUserId && (entry.user_id === null || entry.user_id === viewerUserId)) {
      manualAddresses.set(entry.value, entry)
    }
  }

  const inboundStrength = new Map<string, OwnIdentityStrength>()
  let belowSuggestionThreshold = 0
  for (const [domain, entry] of inbound) {
    const consumer = isConsumerMailDomain(domain)
    const knownOwn = domainWork.has(domain)
    let maxSenders = 0
    for (const address of entry.addresses.values()) {
      maxSenders = Math.max(maxSenders, address.senders.size)
    }
    const strong =
      !consumer &&
      identitySeedPresent &&
      entry.evidenceMessages >= thresholds.inbound_strong_min_messages &&
      maxSenders >= thresholds.inbound_strong_min_sender_domains_per_address &&
      entry.evidenceLast !== null &&
      entry.evidenceLast >= strongCutoffIso
    const suggested = entry.evidenceMessages >= thresholds.inbound_suggest_min_messages

    if (consumer) {
      // Never a domain. An address there that the outside world writes to is offered by address.
      for (const [addr, address] of entry.addresses) {
        if (address.messages < thresholds.inbound_suggest_min_messages) continue
        for (const userId of address.users) {
          noteAddress(
            suggestedAddresses,
            addr,
            { source: 'inbound_recipient', strength: 'suggested', messages: address.messages },
            userId
          )
        }
      }
      continue
    }
    if (!knownOwn && !strong && !suggested) {
      if (entry.evidenceMessages > 0 && !manualDomains.has(domain)) belowSuggestionThreshold += 1
      if (!manualDomains.has(domain)) continue
    }
    if (strong || knownOwn || suggested) {
      inboundStrength.set(domain, strong || knownOwn ? 'strong' : 'suggested')
    }
    if (entry.total === 0 && entry.evidenceMessages === 0) continue
    const evidence = touchEvidence(domainWork, domain, 'inbound_recipient')
    evidence.messages = entry.total
    evidence.evidence_messages = entry.evidenceMessages
    evidence.sender_domains = maxSenders
    evidence.first_seen = entry.first
    evidence.last_seen = entry.last
    for (const addr of entry.addresses.keys()) evidence.addressSet.add(addr)
  }

  // 4. Classify, then let the manual entries win.
  const domains: OwnIdentityDomain[] = []
  const suggestedDomains: OwnIdentityDomain[] = []
  const removed: OwnIdentity['removed'] = []

  for (const domain of manualDomains.keys()) {
    if (!domainWork.has(domain)) domainWork.set(domain, { evidence: new Map() })
  }
  for (const [domain, work] of domainWork) {
    const manual = manualDomains.get(domain) ?? null
    const derivedSources = [...work.evidence.keys()]
    const onlyInbound = derivedSources.length === 1 && derivedSources[0] === 'inbound_recipient'
    const derivedStrength: OwnIdentityStrength | null =
      derivedSources.length === 0
        ? null
        : onlyInbound
          ? (inboundStrength.get(domain) ?? null)
          : 'strong'

    if (manual?.state === 'not_own') {
      removed.push({
        kind: 'domain',
        value: domain,
        removed_at: manual.changed_at,
        derived_strength: derivedStrength,
      })
      continue
    }
    if (manual?.state === 'own') touchEvidence(domainWork, domain, 'manual')
    const strength: OwnIdentityStrength | null = manual?.state === 'own' ? 'strong' : derivedStrength
    if (!strength) continue

    const evidence = [...work.evidence.values()]
      .sort((left, right) => SOURCE_RANK.get(left.source)! - SOURCE_RANK.get(right.source)!)
      .map(({ addressSet, ...rest }) => ({
        ...rest,
        addresses: addressSet.size > 0 ? addressSet.size : null,
      }))
    const item: OwnIdentityDomain = {
      domain,
      source: evidence[0]!.source,
      strength,
      manual: manual?.state === 'own',
      // A label typed by hand wins over the one a Hat provides.
      label: (manual?.state === 'own' ? manual.label : null) ?? derivedLabels.get(domain) ?? null,
      evidence,
      first_seen: evidence.reduce<string | null>((acc, e) => minIso(acc, e.first_seen), null),
      last_seen: evidence.reduce<string | null>((acc, e) => maxIso(acc, e.last_seen), null),
    }
    if (strength === 'strong') {
      domains.push(item)
    } else {
      suggestedDomains.push(item)
    }
  }

  const messagesOf = (item: OwnIdentityDomain) =>
    item.evidence.reduce((sum, e) => sum + (e.messages ?? 0), 0)
  const order = (left: OwnIdentityDomain, right: OwnIdentityDomain) =>
    SOURCE_RANK.get(left.source)! - SOURCE_RANK.get(right.source)! ||
    messagesOf(right) - messagesOf(left) ||
    left.domain.localeCompare(right.domain)
  domains.sort(order)
  suggestedDomains.sort(
    (left, right) => messagesOf(right) - messagesOf(left) || left.domain.localeCompare(right.domain)
  )

  // 5. Receiving mail at an address never proves that the viewer owns it.
  // A colleague on an own domain remains a contact unless an identity-backed source proves ownership.
  for (const entry of inbound.values()) {
    for (const [addr, address] of entry.addresses) {
      if (address.messages < thresholds.inbound_suggest_min_messages) continue
      for (const userId of address.users) {
        noteAddress(
          suggestedAddresses,
          addr,
          { source: 'inbound_recipient', strength: 'suggested', messages: address.messages },
          userId
        )
      }
    }
  }

  // 6. Addresses: only the viewer's own, then the manual address entries.
  // Same rule as every mail read (MailIdentityService, "Mailbox owner scope"): an address is
  // shown to the user who owns it and to nobody else. An address without an owning user (a
  // workspace-scoped connector account) still makes its DOMAIN own, but is shown to no one.
  const visible = (work: AddressWork) =>
    viewerUserId !== null && work.users !== null && work.users.has(viewerUserId)
  const toAddress = (address: string, work: AddressWork, manual = false): OwnIdentityAddress => ({
    address,
    source: work.source,
    strength: work.strength,
    manual,
    messages: work.messages,
  })
  const addresses: OwnIdentityAddress[] = []
  const suggestedAddressList: OwnIdentityAddress[] = []
  for (const [address, work] of ownAddresses) {
    if (!visible(work)) continue
    const manual = manualAddresses.get(address)
    if (manual?.state === 'not_own' || manual?.state === 'test_sender') continue
    addresses.push(toAddress(address, work, manual?.state === 'own'))
  }
  for (const [address, work] of suggestedAddresses) {
    if (!visible(work) || ownAddresses.has(address)) continue
    // A plus alias of an own address is the same mailbox.
    const baseAddress = stripPlusTag(address)
    const baseRole = manualAddresses.get(baseAddress)?.state
    const base = baseRole === 'not_own' || baseRole === 'test_sender'
      ? undefined : ownAddresses.get(baseAddress)
    const manual = manualAddresses.get(address)
    if (manual?.state === 'not_own' || manual?.state === 'test_sender') continue
    if (manual?.state === 'own' || (base && visible(base))) {
      addresses.push(toAddress(address, { ...work, strength: 'strong' }, manual?.state === 'own'))
    } else {
      suggestedAddressList.push(toAddress(address, work))
    }
  }
  for (const [address, manual] of manualAddresses) {
    if (manual.state === 'not_own' || manual.state === 'test_sender') {
      const derived = ownAddresses.get(address) ?? suggestedAddresses.get(address) ?? null
      removed.push({
        kind: 'address',
        value: address,
        removed_at: manual.changed_at,
        derived_strength: derived ? derived.strength : null,
      })
    } else if (!addresses.some((entry) => entry.address === address)) {
      addresses.push({ address, source: 'manual', strength: 'strong', manual: true, messages: null })
    }
  }
  const addressOrder = (left: OwnIdentityAddress, right: OwnIdentityAddress) =>
    SOURCE_RANK.get(left.source)! - SOURCE_RANK.get(right.source)! ||
    (right.messages ?? 0) - (left.messages ?? 0) ||
    left.address.localeCompare(right.address)
  addresses.sort(addressOrder)
  suggestedAddressList.sort(addressOrder)
  removed.sort((left, right) => right.removed_at.localeCompare(left.removed_at))

  return {
    workspace_name: inputs.workspaceName,
    domains,
    suggested: suggestedDomains,
    removed,
    addresses,
    suggested_addresses: suggestedAddressList,
    test_sender_addresses: [...manualAddresses]
      .filter(([, entry]) => entry.state === 'test_sender')
      .map(([address]) => address).sort(),
    address_scope: viewerUserId ? 'viewer' : 'none',
    identity_seed_present: identitySeedPresent,
    below_suggestion_threshold: belowSuggestionThreshold,
    thresholds,
    manual_entries: entries.length,
    manual_entry_limit: OWN_IDENTITY_MANUAL_ENTRY_LIMIT,
    revision: input.revision,
    inbound_evidence_complete: inputs.inboundComplete,
    computed_at: inputs.computedAt.toISOString(),
  }
}

// ---------------------------------------------------------------------------------------------
// SARA's context block
// ---------------------------------------------------------------------------------------------

/** Hard byte budget of the workspace-identity block in an agent's context. */
export const WORKSPACE_IDENTITY_BLOCK_MAX_BYTES = 1200
/** Longest a chat turn waits for a not-yet-cached evidence snapshot before going on without it. */
export const WORKSPACE_IDENTITY_BLOCK_MAX_WAIT_MS = 1500

/**
 * The few lines every agent turn is told about "us". Never silently shortened: when the lists do
 * not fit the budget the block says how many entries are missing and where the full list is.
 * Returns null when nothing is known, so no empty block is injected.
 */
export function buildWorkspaceIdentityBlock(
  identity: Pick<OwnIdentity, 'workspace_name' | 'domains' | 'addresses'> &
    Partial<Pick<OwnIdentity, 'inbound_evidence_complete'>>,
  maxBytes: number = WORKSPACE_IDENTITY_BLOCK_MAX_BYTES
): string | null {
  if (identity.domains.length === 0 && identity.addresses.length === 0) return null
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8')
  // The name and the labels are typed by users: keep them from closing or forging a tag.
  const plain = (text: string) => text.replace(/[<>\r\n]+/g, ' ').trim()
  const head = [
    '<workspace_identity>',
    'Workspace brands are not people. Only the exact addresses below identify this user; colleagues remain contacts.',
    `Workspace name: ${plain(identity.workspace_name ?? '') || '?'}`,
  ]
  const tail = [
    ...(identity.inbound_evidence_complete === false
      ? ['Incomplete: received-mail evidence is still being computed; further own domains may exist.']
      : []),
    '</workspace_identity>',
  ]
  const render = (domainCount: number, addressCount: number) => {
    const domainParts = identity.domains
      .slice(0, domainCount)
      .map((entry) => {
        const label = entry.label ? plain(entry.label) : ''
        return label ? `${label} (${entry.domain})` : entry.domain
      })
    const missingDomains = identity.domains.length - domainCount
    const addressParts = identity.addresses.slice(0, addressCount).map((entry) => entry.address)
    const missingAddresses = identity.addresses.length - addressCount
    const more = (missing: number) =>
      missing > 0 ? ` (+${missing} more, full list: Settings > Workspace)` : ''
    return [
      ...head,
      `Our domains (${identity.domains.length}): ${domainParts.join(', ') || '?'}${more(missingDomains)}`,
      `This user's own addresses (${identity.addresses.length}): ${addressParts.join(', ') || '?'}${more(missingAddresses)}`,
      ...tail,
    ].join('\n')
  }
  let domainCount = identity.domains.length
  let addressCount = identity.addresses.length
  let block = render(domainCount, addressCount)
  // The complete exact address list remains available through the own-identity read path.
  while (bytes(block) > maxBytes && (addressCount > 0 || domainCount > 0)) {
    if (addressCount > 0) addressCount -= 1
    else domainCount -= 1
    block = render(domainCount, addressCount)
  }
  return block
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

const LIST_MAIL_HEADER_PATH =
  '$[*] ? ((@.name like_regex "^list-id$" flag "i") || (@.name like_regex "^precedence$" flag "i" && @.value like_regex "^ *list *$" flag "i"))'

export class OwnIdentityService {
  private readonly cache = new Map<string, OwnIdentityInputs>()
  private readonly loading = new Map<string, OwnIdentityLoad>()
  private readonly identitySources = new Map<string, OwnIdentitySourceEntry>()

  constructor(
    private readonly settings: Pick<
      TenantSettingsService,
      'getSettingRecord' | 'upsertSetting'
    > = tenantSettingsService,
    private readonly loadInputsImpl?: (tenantId: string) => Promise<OwnIdentityInputs>
  ) {}

  /** Workspace identity rows and outbound address evidence. */
  private async queryIdentity(
    tenantId: string
  ): Promise<OwnIdentitySources> {
    const db = getDatabase()

    // Columns: tenant.name; integration_account (account_email, user_id, deleted_at);
    // mailbox_identity_profile (identity_email_norm, is_owned_reply_identity, source_account_id);
    // user_profiles (email, personal_website, user_id, is_active) -- database/schema-v1/schema.sql.
    const [tenantRow, seedResult, outboundResult] = await Promise.all([
      sql<{ name: string | null }>`
        SELECT t.name FROM public.tenant t WHERE t.id = ${tenantId}::uuid
      `.execute(db),
      sql<OwnIdentitySeedRow>`
        SELECT 'mailbox_account'::text AS source, ia.account_email AS value, ia.user_id,
               NULL::text AS label
          FROM public.integration_account ia
         WHERE ia.tenant_id = ${tenantId}::uuid
           AND ia.account_email IS NOT NULL
           AND ia.deleted_at IS NULL
        UNION ALL
        SELECT 'mailbox_identity', mip.identity_email_norm, ia.user_id, NULL::text
          FROM public.mailbox_identity_profile mip
          LEFT JOIN public.integration_account ia
            ON ia.id = mip.source_account_id AND ia.tenant_id = mip.tenant_id
         WHERE mip.tenant_id = ${tenantId}::uuid
           AND mip.is_owned_reply_identity IS TRUE
        UNION ALL
        SELECT 'user_email', up.email, up.user_id, NULL::text
          FROM public.user_profiles up
         WHERE up.tenant_id = ${tenantId}::uuid
           AND up.is_active IS NOT FALSE
        UNION ALL
        SELECT 'personal_website', up.personal_website, up.user_id, NULL::text
          FROM public.user_profiles up
         WHERE up.tenant_id = ${tenantId}::uuid
           AND up.is_active IS NOT FALSE
           AND NULLIF(btrim(up.personal_website), '') IS NOT NULL
        UNION ALL
        -- hats (id, tenant_id); hat_meta (hat_id, key, value_json, created_at): the newest
        -- 'mandate.identity' per Hat, value_json.company.{website, legal_name, brand_name}.
        SELECT 'hat_identity',
               m.value_json #>> '{company,website}',
               NULL::uuid,
               COALESCE(
                 NULLIF(btrim(m.value_json #>> '{company,legal_name}'), ''),
                 NULLIF(btrim(m.value_json #>> '{company,brand_name}'), '')
               )
          FROM public.hats h
         CROSS JOIN LATERAL (
                SELECT hm.value_json
                  FROM public.hat_meta hm
                 WHERE hm.tenant_id = h.tenant_id
                   AND hm.hat_id = h.id
                   AND hm.key = 'mandate.identity'
                 ORDER BY hm.created_at DESC
                 LIMIT 1
              ) m
         WHERE h.tenant_id = ${tenantId}::uuid
           AND NULLIF(btrim(m.value_json #>> '{company,website}'), '') IS NOT NULL
      `.execute(db),
      // Columns: email_message (tenant_id, direction, deleted_at, user_id, from_email_norm,
      // reply_to_addrs [{name,email}], sent_at, received_at, ingested_at).
      sql<OwnIdentityOutboundRow>`
        WITH outbound AS (
          SELECT o.user_id,
                 o.from_email_norm,
                 o.id, o.recipient_projection_complete, o.reply_to_addrs,
                 COALESCE(o.sent_at, o.received_at, o.ingested_at) AS mail_at
            FROM public.email_message o
           WHERE o.tenant_id = ${tenantId}::uuid
             AND o.direction = 'outbound'
             AND o.deleted_at IS NULL
        ), sender AS (
          SELECT o.user_id, o.from_email_norm AS address, o.mail_at
            FROM outbound o
           WHERE o.from_email_norm IS NOT NULL
          UNION ALL
          SELECT o.user_id, r.address, o.mail_at
            FROM outbound o
            JOIN public.email_message_recipient_v1 r
              ON r.tenant_id = ${tenantId}::uuid AND r.message_id = o.id AND r.role = 'reply_to'
           WHERE o.recipient_projection_complete IS TRUE
             AND r.address IS DISTINCT FROM o.from_email_norm
          UNION ALL
          SELECT o.user_id, lower(btrim(e.value ->> 'email')), o.mail_at
            FROM outbound o
           CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN jsonb_typeof(o.reply_to_addrs) = 'array'
                        THEN o.reply_to_addrs ELSE '[]'::jsonb END
                 ) AS e(value)
           WHERE o.recipient_projection_complete IS NOT TRUE
             AND jsonb_typeof(e.value) = 'object'
             AND lower(btrim(e.value ->> 'email')) IS DISTINCT FROM o.from_email_norm
        )
        SELECT s.address,
               s.user_id,
               count(*)::int AS messages,
               min(s.mail_at) AS first_at,
               max(s.mail_at) AS last_at
          FROM sender s
         WHERE s.address IS NOT NULL
         GROUP BY s.address, s.user_id
      `.execute(db),
    ])

    return {
      workspaceName: tenantRow.rows[0]?.name ?? null,
      seeds: seedResult.rows,
      outbound: outboundResult.rows,
    }
  }

  /**
   * Received-mail evidence is cached. Cold chat contexts wait at most maxWaitMs for it;
   * loads and refreshes own their leases and never reserve the triggering turn's connection.
   */
  private async queryInbound(
    tenantId: string,
    identity: Pick<OwnIdentityInputs, 'seeds' | 'outbound'>
  ): Promise<OwnIdentityInboundRow[]> {
    const db = getDatabase()
    // Known own addresses: mail addressed to one of them proves nothing about a further domain.
    const known = new Set<string>()
    for (const seed of identity.seeds) {
      if (seed.source === 'personal_website' || seed.source === 'hat_identity') continue
      const address = normalizeAddress(seed.value)
      if (address) known.add(stripPlusTag(address))
    }
    for (const row of identity.outbound) {
      const address = normalizeAddress(row.address)
      if (address) known.add(stripPlusTag(address))
    }

    // Columns: email_message (to_addrs / cc_addrs [{name,email}], from_email_norm, raw_headers
    // [{name,value}], list_mail, user_id). to_emails_norm is NOT used: it is empty on 7,657 of
    // 17,626 received mails on Demo. The typed list_mail flag travels with the first scan; the
    // raw_headers TOAST is read again only for rows that have no flag (historical rows).
    const inboundResult = await sql<OwnIdentityInboundRow>`
      /* own_identity_inbound_list_mail_v2 */
      WITH visible_inbound AS MATERIALIZED (
        SELECT m.id, m.tenant_id, m.user_id,
               split_part(m.from_email_norm, '@', 2) AS sender_host,
               COALESCE(m.received_at, m.sent_at, m.ingested_at) AS mail_at,
               m.recipient_projection_complete,
               m.list_mail,
               CASE WHEN m.recipient_projection_complete IS NOT TRUE THEN m.to_addrs END AS to_addrs,
               CASE WHEN m.recipient_projection_complete IS NOT TRUE THEN m.cc_addrs END AS cc_addrs
          FROM public.email_message m
         WHERE m.tenant_id = ${tenantId}::uuid
           AND m.direction = 'inbound' AND m.deleted_at IS NULL
      ), projected AS MATERIALIZED (
        SELECT message_id, tenant_id, address
          FROM public.email_message_recipient_v1
         WHERE tenant_id = ${tenantId}::uuid
           AND role IN ('to', 'cc')
           AND address ~ '^[^@[:space:]]+@[a-z0-9-]+([.][a-z0-9-]+)+$'
      ), recipients AS MATERIALIZED (
        SELECT m.id, m.user_id, m.sender_host, m.mail_at, m.list_mail,
               r.address AS addr
          FROM visible_inbound m
          JOIN projected r ON r.tenant_id = m.tenant_id AND r.message_id = m.id
         WHERE m.recipient_projection_complete IS TRUE
        UNION ALL
        SELECT m.id, m.user_id, m.sender_host, m.mail_at, m.list_mail,
               lower(btrim(e.value ->> 'email')) AS addr
          FROM visible_inbound m
         CROSS JOIN LATERAL jsonb_array_elements(
                 (CASE WHEN jsonb_typeof(m.to_addrs) = 'array'
                       THEN m.to_addrs ELSE '[]'::jsonb END) ||
                 (CASE WHEN jsonb_typeof(m.cc_addrs) = 'array'
                       THEN m.cc_addrs ELSE '[]'::jsonb END)
               ) AS e(value)
         WHERE m.recipient_projection_complete IS NOT TRUE
           AND jsonb_typeof(e.value) = 'object'
           AND lower(btrim(e.value ->> 'email'))
               ~ '^[^@[:space:]]+@[a-z0-9-]+([.][a-z0-9-]+)+$'
      ), candidate AS MATERIALIZED (
        SELECT r.id, r.user_id, r.sender_host, r.mail_at, r.list_mail, min(r.addr) AS addr
          FROM recipients r
         GROUP BY r.id, r.user_id, r.sender_host, r.mail_at, r.list_mail
        HAVING count(DISTINCT r.addr) = 1
           AND NOT (
             regexp_replace(split_part(min(r.addr), '@', 1), '[+].*$', '') || '@' ||
             split_part(min(r.addr), '@', 2) = ANY (${[...known]}::text[])
           )
      ), evidence AS MATERIALIZED (
        SELECT c.*,
               COALESCE(c.list_mail, (
                 SELECT h.raw_headers @? ${LIST_MAIL_HEADER_PATH}::jsonpath
                   FROM public.email_message h
                  WHERE h.id = c.id AND h.tenant_id = ${tenantId}::uuid
               ), false) AS is_list
          FROM candidate c
      )
      SELECT 'total'::text AS kind,
             split_part(msg.addr, '@', 2) AS host,
             NULL::text AS addr,
             NULL::text AS sender_host,
             NULL::uuid AS user_id,
             count(DISTINCT msg.id)::int AS messages,
             min(msg.mail_at) AS first_at,
             max(msg.mail_at) AS last_at
        FROM recipients msg
       GROUP BY split_part(msg.addr, '@', 2)
      UNION ALL
      SELECT CASE WHEN ev.is_list THEN 'list_mail' ELSE 'evidence' END,
             split_part(ev.addr, '@', 2),
             ev.addr,
             ev.sender_host,
             ev.user_id,
             count(*)::int,
             min(ev.mail_at),
             max(ev.mail_at)
        FROM evidence ev
       GROUP BY ev.is_list, ev.addr, ev.sender_host, ev.user_id
    `.execute(db)

    return inboundResult.rows
  }

  /** Share the address evidence independently of the more expensive inbound domain evidence. */
  private loadIdentitySources(
    tenantId: string,
    { refresh = false, allowStale = false }: { refresh?: boolean; allowStale?: boolean } = {},
  ): Promise<OwnIdentitySources> {
    const entry: OwnIdentitySourceEntry = this.identitySources.get(tenantId) ?? { expiresAt: 0 }
    if (entry.value && !refresh && entry.expiresAt > Date.now()) return Promise.resolve(entry.value)

    if (!entry.pending) {
      this.identitySources.set(tenantId, entry)
      entry.pending = withoutDatabaseConnectionScope(() => this.queryIdentity(tenantId))
        .then(value => {
          entry.value = value
          entry.expiresAt = Date.now() + OWN_IDENTITY_EVIDENCE_TTL_MS
          return value
        }).finally(() => {
          entry.pending = undefined
          if (!entry.value) this.identitySources.delete(tenantId)
        })
      if (entry.value && allowStale) {
        void entry.pending.catch(error => console.error('[OwnIdentityService] Address evidence refresh failed', {
          tenantId, error: error instanceof Error ? error.message : String(error),
        }))
      }
    }
    return entry.value && allowStale ? Promise.resolve(entry.value) : entry.pending
  }

  private async queryInputs(
    tenantId: string,
    sources: Promise<OwnIdentitySources>,
  ): Promise<OwnIdentityInputs> {
    const identity = await sources
    const inbound = await this.queryInbound(tenantId, identity)
    return { computedAt: new Date(), inboundComplete: true, ...identity, inbound }
  }

  /** One load per tenant at a time; a stale snapshot is served while the next one is computed. */
  private loadInputs(tenantId: string, refresh: boolean): OwnIdentityLoad {
    const start = (): OwnIdentityLoad => {
      const running = this.loading.get(tenantId)
      if (running) return running
      // Tenant authority is preserved; a cold load or stale-cache refresh must not inherit
      // the requesting turn's connection reservation after its bounded wait has ended.
      const { inputs, sources } = withoutDatabaseConnectionScope((): OwnIdentityLoad => {
        const loadInputs = this.loadInputsImpl
        if (loadInputs) return { inputs: (async () => loadInputs.call(this, tenantId))() }
        const sources = this.loadIdentitySources(tenantId, { refresh })
        return { sources, inputs: this.queryInputs(tenantId, sources) }
      })
      const full = inputs
        .then((inputs) => {
          this.cache.set(tenantId, inputs)
          return inputs
        })
        .finally(() => {
          this.loading.delete(tenantId)
        })
      const load = { inputs: full, sources }
      this.loading.set(tenantId, load)
      return load
    }

    const cached = this.cache.get(tenantId)
    if (!cached || refresh) return start()
    if (Date.now() - cached.computedAt.getTime() >= OWN_IDENTITY_EVIDENCE_TTL_MS) {
      void start().inputs.catch((error) => {
        console.error('[OwnIdentityService] Background refresh failed', {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
    return { inputs: Promise.resolve(cached) }
  }

  private async loadEntries(
    tenantId: string
  ): Promise<{ revision: number; entries: StoredOwnIdentityEntry[] }> {
    const record = await this.settings.getSettingRecord<StoredOwnIdentitySettings>(
      tenantId,
      WORKSPACE_OWN_IDENTITY_SETTING_KEY
    )
    const stored = Array.isArray(record?.value?.entries) ? record!.value.entries! : []
    const entries = stored.filter(
      (entry): entry is StoredOwnIdentityEntry =>
        Boolean(entry) &&
        (entry.kind === 'domain' || entry.kind === 'address') &&
        typeof entry.value === 'string' &&
        (entry.state === 'own' || entry.state === 'not_own' ||
          (entry.kind === 'address' && entry.state === 'test_sender')) &&
        typeof entry.changed_at === 'string'
    )
    return { revision: record?.revision ?? 0, entries }
  }

  /**
   * The workspace name, read on every call (one row): a rename shows on the very next read, in
   * this process and in every other one, without waiting for the cached evidence.
   */
  private async loadWorkspaceName(tenantId: string, fallback: string | null): Promise<string | null> {
    if (this.loadInputsImpl) return fallback
    const row = await sql<{ name: string | null }>`
      SELECT t.name FROM public.tenant t WHERE t.id = ${tenantId}::uuid
    `.execute(getDatabase())
    return row.rows[0]?.name ?? fallback
  }

  /**
   * Rename the workspace (`tenant.name`). Runs in the caller's own database context: the tenant
   * row's UPDATE policy decides, nothing is elevated here. A refusal by that policy updates no row
   * and is reported as such.
   */
  async renameWorkspace(input: { tenantId: string; name: unknown }): Promise<string> {
    const name = cleanLabel(input.name, WORKSPACE_NAME_MAX_LENGTH + 1)
    if (!name) {
      throw new OperationError('The workspace name must not be empty', 'WORKSPACE_NAME_EMPTY', 400)
    }
    if (name.length > WORKSPACE_NAME_MAX_LENGTH) {
      throw new OperationError(
        `The workspace name can have at most ${WORKSPACE_NAME_MAX_LENGTH} characters`,
        'WORKSPACE_NAME_TOO_LONG',
        400,
        { limit: WORKSPACE_NAME_MAX_LENGTH }
      )
    }
    let updated: Array<{ name: string }>
    try {
      const result = await sql<{ name: string }>`
        UPDATE public.tenant
           SET name = ${name}, updated_at = now()
         WHERE id = ${input.tenantId}::uuid
        RETURNING name
      `.execute(getDatabase())
      updated = result.rows
    } catch (error) {
      // tenant.name is unique across the platform (tenant_name_key, tenant_name_normalized_unique).
      if ((error as { code?: string } | null)?.code === '23505') {
        throw new OperationError(
          'This workspace name cannot be used; choose another one',
          'WORKSPACE_NAME_UNAVAILABLE',
          409
        )
      }
      throw error
    }
    if (updated.length === 0) {
      throw new OperationError(
        'This account is not allowed to rename the workspace',
        'WORKSPACE_NAME_NOT_PERMITTED',
        403
      )
    }
    const cached = this.cache.get(input.tenantId)
    if (cached) cached.workspaceName = updated[0]!.name
    return updated[0]!.name
  }

  /**
   * The workspace's own identity as one viewer may see it. Without `viewerUserId` no address is
   * returned. `refresh` recomputes the mail evidence instead of serving the cached snapshot.
   */
  async getOwnIdentity(
    tenantId: string,
    options: { viewerUserId?: string | null; refresh?: boolean } = {}
  ): Promise<OwnIdentity> {
    const [inputs, state] = await Promise.all([
      this.loadInputs(tenantId, options.refresh === true).inputs,
      this.loadEntries(tenantId),
    ])
    const workspaceName = await this.loadWorkspaceName(tenantId, inputs.workspaceName)
    return deriveOwnIdentity({
      inputs: { ...inputs, workspaceName },
      entries: state.entries,
      revision: state.revision,
      viewerUserId: options.viewerUserId ?? null,
    })
  }

  /** One canonical role map for exact viewer addresses; callers must not infer roles from domains. */
  async getAddressRoles(tenantId: string, userId: string): Promise<Map<string, OwnIdentityAddressRole>> {
    // queryInbound excludes evidence for every plus-stripped seed or outbound address.
    // Its suggestions therefore cannot promote an alias of an owned base. Exact manual
    // roles are applied independently by deriveOwnIdentity. Injected inputs can contain
    // evidence outside that SQL contract, so they still use the complete projection.
    const identity = this.loadInputsImpl
      ? await this.getOwnIdentity(tenantId, { viewerUserId: userId })
      : await this.getCanonicalAddressIdentity(tenantId, userId)
    return new Map([
      ...identity.addresses.map((entry) => [entry.address, 'own'] as const),
      ...identity.test_sender_addresses.map((address) => [address, 'test_sender'] as const),
    ])
  }

  /** The addresses of the user, in lower case. */
  async getOwnAddresses(scope: { tenantId: string; userId: string }): Promise<ReadonlySet<string>> {
    return new Set([...await this.getAddressRoles(scope.tenantId, scope.userId)].filter(([, role]) => role === 'own').map(([address]) => address.trim().toLowerCase()))
  }

  private async getCanonicalAddressIdentity(tenantId: string, userId: string): Promise<OwnIdentity> {
    const [sources, state] = await Promise.all([
      this.loadIdentitySources(tenantId, { allowStale: true }), this.loadEntries(tenantId),
    ])
    return deriveOwnIdentity({
      inputs: { ...sources, computedAt: new Date(), inboundComplete: false, inbound: [] },
      entries: state.entries,
      revision: state.revision,
      viewerUserId: userId,
    })
  }

  /** The applied own domains (strong derivation plus manual additions, minus manual removals). */
  async getOwnDomains(tenantId: string): Promise<Set<string>> {
    const identity = await this.getOwnIdentity(tenantId)
    return new Set(identity.domains.map((entry) => entry.domain))
  }

  /**
   * The block for an agent's context, or null when nothing is known. Never throws. A cold
   * snapshot may be awaited for maxWaitMs, using independent leases; then the same address
   * read supplies an explicitly incomplete block while received-mail evidence finishes.
   */
  async getWorkspaceIdentityBlock(
    tenantId: string,
    viewerUserId: string | null,
    maxWaitMs: number = WORKSPACE_IDENTITY_BLOCK_MAX_WAIT_MS
  ): Promise<string | null> {
    return withoutDatabaseConnectionScope(async () => {
      try {
        let timer: NodeJS.Timeout | undefined
        const { inputs: full, sources } = this.loadInputs(tenantId, false)
        const ready = await Promise.race([
          full,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), maxWaitMs)
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        const inputs: OwnIdentityInputs = ready ?? {
          computedAt: new Date(),
          inboundComplete: false,
          ...(await (sources ?? this.loadIdentitySources(tenantId))),
          inbound: [],
        }
        const [state, workspaceName] = await Promise.all([
          this.loadEntries(tenantId),
          this.loadWorkspaceName(tenantId, inputs.workspaceName),
        ])
        return buildWorkspaceIdentityBlock(
          deriveOwnIdentity({
            inputs: { ...inputs, workspaceName },
            entries: state.entries,
            revision: state.revision,
            viewerUserId,
          })
        )
      } catch (error) {
        console.error('[OwnIdentityService] Workspace identity block unavailable', {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        })
        return null
      }
    })
  }

  normalizeEntryValue(kind: OwnIdentityEntryKind, value: unknown): string {
    if (kind === 'address') {
      const address = normalizeAddress(value)
      const domain = address ? registrableDomain(emailHost(address)) : null
      if (!address || !domain || isReservedDomain(domain)) {
        throw new ValidationError('A valid e-mail address is required', 'value')
      }
      return address
    }
    const domain = typeof value === 'string' ? registrableDomain(value) : null
    if (!domain || domain.length > 253 || isReservedDomain(domain)) {
      throw new ValidationError('A valid domain is required', 'value')
    }
    return domain
  }

  /**
   * Set or clear the manual entry for one domain or address.
   *   own      - it is ours (adds it, or adopts a suggestion)
   *   not_own  - it is not ours (removes a derived entry)
   *   test_sender - exact address behaves as an external sender, even on an own domain
   *   derived  - forget the manual entry; derivation decides again (the undo of both)
   */
  async setEntry(input: {
    tenantId: string
    userId: string | null
    kind: OwnIdentityEntryKind
    value: string
    state: OwnIdentityManualState | 'derived'
    label?: string | null
  }): Promise<OwnIdentity> {
    const value = this.normalizeEntryValue(input.kind, input.value)
    if (input.state === 'test_sender' && input.kind !== 'address') {
      throw new ValidationError('The test sender role applies to an exact address only', 'state')
    }
    if (input.kind === 'domain' && input.state === 'own' && isConsumerMailDomain(value)) {
      throw new OperationError(
        'A consumer mail provider cannot be an own domain; add the exact address instead',
        'OWN_IDENTITY_DOMAIN_IS_CONSUMER_MAIL',
        422
      )
    }
    if (input.kind === 'address' && !input.userId) {
      throw new ValidationError('An address entry needs a user', 'value')
    }
    const label =
      typeof input.label === 'string' && input.label.trim()
        ? input.label.trim().replace(/\s+/g, ' ').slice(0, OWN_IDENTITY_LABEL_MAX_LENGTH)
        : null
    const owner = input.kind === 'address' ? input.userId : null
    const same = (entry: StoredOwnIdentityEntry) =>
      entry.kind === input.kind && entry.value === value && entry.user_id === owner

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = await this.loadEntries(input.tenantId)
      const current = state.entries.find(same) ?? null
      let next: StoredOwnIdentityEntry[] | null
      if (input.state === 'derived') {
        next = current ? state.entries.filter((entry) => !same(entry)) : null
      } else if (current && current.state === input.state && current.label === label) {
        next = null
      } else {
        if (!current && state.entries.length >= OWN_IDENTITY_MANUAL_ENTRY_LIMIT) {
          throw new OperationError(
            `The manual own-identity list is full (${OWN_IDENTITY_MANUAL_ENTRY_LIMIT}); undo entries before adding more`,
            'OWN_IDENTITY_ENTRY_LIMIT',
            409,
            { limit: OWN_IDENTITY_MANUAL_ENTRY_LIMIT }
          )
        }
        next = [
          ...state.entries.filter((entry) => !same(entry)),
          {
            kind: input.kind,
            value,
            state: input.state,
            label: input.state === 'own' ? label : null,
            user_id: owner,
            changed_at: new Date().toISOString(),
            changed_by: input.userId,
          },
        ]
      }
      if (!next) break
      try {
        await this.settings.upsertSetting({
          tenantId: input.tenantId,
          key: WORKSPACE_OWN_IDENTITY_SETTING_KEY,
          value: { entries: next },
          actorId: input.userId,
          actorKind: 'user',
          expectedRevision: state.revision,
          reason: `workspace_own_identity_${input.kind}_${input.state}`,
        })
        break
      } catch (error) {
        if (
          error instanceof TenantSettingMutationError &&
          error.code === 'STALE_SETTING_REVISION'
        ) {
          if (attempt < 2) continue
          throw new OperationError(
            'The own-identity list changed concurrently; try again',
            'OWN_IDENTITY_CONFLICT',
            409
          )
        }
        throw error
      }
    }
    return this.getOwnIdentity(input.tenantId, { viewerUserId: input.userId })
  }
}

export const ownIdentityService = new OwnIdentityService()
