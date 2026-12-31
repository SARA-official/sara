import { getAdmittedMailSourceDetails } from '../../../../db/repositories/emailMessage'
import { sql } from 'kysely'
import type { Database } from '../../../../config/database'
import type { Kysely } from 'kysely'
import { mailboxReadSourcePredicate } from '../../../../services/MailboxReadAccess'
import {
  emailMessageCorrespondencePredicate,
  emailMessageDirectionSql,
} from '../../../../services/MailIdentityService'
import {
  segmentEmail,
  type EmailThreadSegment,
  type EmailSegmentLink,
} from '../../../../services/EmailThreadSegmenter'

export type MailComposeAddressRoles = ReadonlyMap<string, 'own' | 'test_sender'>
export type MailComposeUserProfile = {
  full_name: string | null
  display_name: string | null
  email: string | null
  linkedin_profile_url: string | null
  personal_website: string | null
  other_personal_links: unknown
  default_signature_template: string | null
  base_communication_tone: string | null
  language: string | null
}
export type AdmittedMailSource = {
  id: string
  source_account_id: string
  thread_id: string | null
  from_email_norm: string | null
  from_name: string | null
  direction: string | null
  sent_at: Date | string | null
  body_html: string | null
  body_text: string | null
  message_id_header: string | null
  in_reply_to: string | null
  references: string[] | null
}
export type OwnedComposeLink = EmailSegmentLink & {
  owner: { role: 'me' | 'counterpart'; email: string | null; name: string | null }
}

const normalize = (value: string | null | undefined) => value?.trim().toLowerCase() || null
export const composeAddressRole = (
  email: string | null | undefined,
  roles: MailComposeAddressRoles
) =>
  !normalize(email)
    ? null
    : roles.get(normalize(email)!) === 'own'
      ? ('me' as const)
      : ('counterpart' as const)

/** Supplemental source projection only AFTER the canonical Broker admitted these exact messages.
 * Recheck the same live correspondence, mailbox and AI-usage boundaries; never discover source IDs here.
 */
export async function loadAdmittedMailSources(
  input: { tenantId: string; userId: string },
  refs: readonly string[],
  db: Kysely<Database>
): Promise<AdmittedMailSource[]> {
  const ids = [
    ...new Set(
      refs
        .filter((ref) => /^email_message:[0-9a-f-]{36}$/i.test(ref))
        .map((ref) => ref.slice('email_message:'.length))
    ),
  ]
  if (!ids.length) return []
  return getAdmittedMailSourceDetails({ tenantId: input.tenantId, trx: db }, input.userId, ids)
}

/** Full reader segments and compact thread metadata have distinct contracts. Never treat lean
 * ranges as text: the existing detail read is their complete text access path. */
export function readerComposeSegments(value: unknown): EmailThreadSegment[] | null {
  if (!Array.isArray(value) || value.some(segment => !segment || typeof segment.text !== 'string' || !segment.author)) return null
  return value.map(segment => ({ ...segment, source_text: segment.source_text ?? '',
    source_start: segment.source_start ?? segment.start_char ?? 0,
    source_end: segment.source_end ?? segment.end_char ?? segment.text.length,
    links: Array.isArray(segment.links) ? segment.links : [],
    quoted: segment.quoted ?? ['quoted','quoted_signature','quote_header','unattributed_quote'].includes(segment.kind),
    attribution_method: segment.attribution_method ?? (segment.via === 'header' ? 'html' : segment.via ?? 'history'),
    attribution_confidence: segment.attribution_confidence ?? segment.confidence,
    original_message_id: segment.original_message_id ?? segment.orig_message_id ?? undefined,
  }))
}

/** Reuse richer canonical reader segments when present; legacy admitted sources use the one segmenter. */
export function composeSourceSegments(
  source: AdmittedMailSource,
  sources: readonly AdmittedMailSource[],
  roles: MailComposeAddressRoles
): EmailThreadSegment[] {
  const sourceTime = source.sent_at ? new Date(source.sent_at).getTime() : Infinity
  const ownOriginals = sources.filter(
    (row) =>
      row.id !== source.id &&
      row.source_account_id === source.source_account_id &&
      row.direction === 'outbound' &&
      composeAddressRole(row.from_email_norm, roles) === 'me' &&
      (!row.sent_at || new Date(row.sent_at).getTime() <= sourceTime)
  )
  const messageId = (value: string | null | undefined) =>
    value?.trim().replace(/^<|>$/g, '').toLowerCase()
  const references = new Set(
    [source.in_reply_to, ...(source.references ?? [])].map(messageId).filter(Boolean)
  )
  const linked = ownOriginals.filter((row) => references.has(messageId(row.message_id_header)))
  const linkedIds = new Set(linked.map((row) => row.id))
  const candidates = [
    ...linked,
    ...ownOriginals.filter(
      (row) => source.thread_id && row.thread_id === source.thread_id && !linkedIds.has(row.id)
    ),
  ].sort(
    (a, b) =>
      Number(linkedIds.has(b.id)) - Number(linkedIds.has(a.id)) ||
      (b.sent_at ? new Date(b.sent_at).getTime() : 0) -
        (a.sent_at ? new Date(a.sent_at).getTime() : 0)
  )
  const seen = new Set<string>()
  const originals = candidates.filter((row) => {
    const key = messageId(row.message_id_header) || row.id
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return segmentEmail({
    bodyHtml: source.body_html,
    bodyText: source.body_text,
    from: { email: source.from_email_norm, name: source.from_name },
    sentAt: source.sent_at ? new Date(source.sent_at).toISOString() : null,
    originals: originals.map((row) => ({
      id: row.id,
      author: { email: row.from_email_norm, name: row.from_name },
      sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
      bodyHtml: row.body_html,
      bodyText: row.body_text,
    })),
  }).segments
}

export function ownedComposeLinks(
  segments: readonly EmailThreadSegment[],
  email: string,
  roles: MailComposeAddressRoles
): OwnedComposeLink[] {
  const expected = normalize(email)
  const links = new Map<string, OwnedComposeLink>()
  for (const segment of segments) {
    if (normalize(segment.author.email) !== expected || segment.confidence !== 'high') continue
    const role = composeAddressRole(segment.author.email, roles)
    if (!role) continue
    for (const link of segment.links)
      links.set(link.url, { ...link, owner: { ...segment.author, role } })
  }
  return [...links.values()]
}

export type MailComposeSignatureIdentity = Partial<MailComposeUserProfile> & {
  companyNames?: readonly string[]
}

const identityWords = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []

/** One inferred-signature rule for Sent segments and the already authorized participant card.
 * Author metadata proves ownership; actual name/company/contact text proves it is a signature.
 */
export function cleanOwnComposeSignatureText(
  text: string,
  author: { email: string | null; name: string | null },
  roles: MailComposeAddressRoles,
  identity: MailComposeSignatureIdentity = {},
  deviceFooterLines: ReadonlySet<string> = new Set()
): string | null {
  if (composeAddressRole(author.email, roles) !== 'me') return null
  const cleaned = text
    .split(/\r?\n/)
    .filter((line) => !deviceFooterLines.has(line.trim()))
    .join('\n')
    .trim()
  if (!cleaned) return null
  const words = ' ' + identityWords(cleaned).join(' ') + ' '
  const names = [
    author.name,
    identity.full_name,
    identity.display_name,
    ...(identity.companyNames ?? []),
  ].filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
  const named = names.some((name) => {
    const tokens = identityWords(name)
    return (
      tokens.length > 0 &&
      (words.includes(' ' + tokens.join(' ') + ' ') ||
        cleaned.split(/\r?\n/).some((line) => {
          const lineWords = identityWords(line)
          return lineWords.length === 1 && tokens.includes(lineWords[0])
        }))
    )
  })
  const addresses =
    cleaned.match(/[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+/gi) ?? []
  const ownAddress = addresses.some((address) => composeAddressRole(address, roles) === 'me')
  const contact =
    /\bhttps?:\/\/[^\s<>]+|\bwww\.[^\s<>]+|(?:\b(?:tel(?:ephone|efon)?|phone|mobile|mobil|fax)\s*[:.]?\s*|\+)\d[\d\s().\/-]{5,}\d/iu.test(
      cleaned
    )
  const company =
    /\p{L}[\p{L}\p{N}& .'-]+\s(?:gmbh|ltd|limited|inc|llc|corp|corporation|kg|og|ag)\b/iu.test(
      cleaned
    )
  return named || ownAddress || contact || company ? cleaned : null
}

export function ownComposeSignatureCandidates(
  segments: readonly EmailThreadSegment[],
  roles: MailComposeAddressRoles
) {
  const authors = new Map<
    string,
    { author: { email: string | null; name: string | null }; texts: string[] }
  >()
  for (const segment of segments) {
    if (
      segment.kind !== 'signature' ||
      segment.quoted ||
      segment.confidence !== 'high' ||
      composeAddressRole(segment.author.email, roles) !== 'me'
    )
      continue
    const key = normalize(segment.author.email)!,
      group = authors.get(key) ?? { author: segment.author, texts: [] }
    group.texts.push(segment.text)
    authors.set(key, group)
  }
  return [...authors.values()].map(({ author, texts }) => ({ author, text: texts.join('') }))
}

export function ownComposeSignature(
  segments: readonly EmailThreadSegment[],
  roles: MailComposeAddressRoles,
  identity: MailComposeSignatureIdentity = {},
  deviceFooterLines: ReadonlySet<string> = new Set()
): string | null {
  const text = ownComposeSignatureCandidates(segments, roles)
    .map(({ text, author }) =>
      cleanOwnComposeSignatureText(text, author, roles, identity, deviceFooterLines)
    )
    .filter((signature): signature is string => signature !== null)
    .join('\n')
    .trim()
  return text || null
}
export type OwnComposeSignatureContext = {
  text: string | null
  segments: EmailThreadSegment[]
  message_ref: string | null
  links?: OwnedComposeLink[]
  source?:
    | 'latest_authorized_own_signature'
    | 'selected_context_own_signature'
    | 'selected_context_participant_signature'
    | 'unavailable'
    | 'not_found'
    | 'own_identity_unknown'
  lookup?: {
    global_status: 'complete' | 'unavailable' | 'not_attempted'
    scope: string
    receipts?: unknown[]
    reason?: string
  }
}

export function ownComposeHead(
  userId: string,
  profile: Partial<MailComposeUserProfile>,
  roles: MailComposeAddressRoles,
  fallback: OwnComposeSignatureContext | null
) {
  const addresses = [...roles.entries()]
    .filter(([, role]) => role === 'own')
    .map(([address]) => address)
    .sort()
  const email = composeAddressRole(profile.email, roles) === 'me' ? normalize(profile.email) : null
  const name = profile.full_name?.trim() || profile.display_name?.trim() || null
  const template = profile.default_signature_template?.trim() || null
  const profileUrls = [
    profile.linkedin_profile_url,
    profile.personal_website,
    ...(Array.isArray(profile.other_personal_links)
      ? profile.other_personal_links.filter((url): url is string => typeof url === 'string')
      : []),
  ].filter((url): url is string => typeof url === 'string' && Boolean(url.trim()))
  const profileSegments = segmentEmail({
    bodyText: profileUrls.join('\n'),
    from: { email, name },
  }).segments
  const links = new Map<string, OwnedComposeLink>()
  for (const segment of profileSegments)
    for (const link of segment.links)
      links.set(link.url, { ...link, owner: { role: 'me', email, name } })
  const signatureSegments = template
    ? segmentEmail({
        ...(/<(?:div|p|br|span|a)\b/i.test(template)
          ? { bodyHtml: template }
          : { bodyText: template }),
        from: { email, name },
      }).segments
    : (fallback?.segments ?? [])
  for (const segment of signatureSegments) {
    if (
      !template &&
      (segment.kind !== 'signature' ||
        segment.quoted ||
        composeAddressRole(segment.author.email, roles) !== 'me')
    )
      continue
    for (const link of segment.links)
      links.set(link.url, {
        ...link,
        owner: { role: 'me', email: segment.author.email, name: segment.author.name ?? name },
      })
  }
  if (!template) for (const link of fallback?.links ?? [])
    if (composeAddressRole(link.owner.email, roles) === 'me') links.set(link.url, { ...link, owner: { ...link.owner, role: 'me' } })
  const ownedLinks = [...links.values()]
  return {
    role: 'me' as const,
    user_id: userId,
    name,
    display_name: profile.display_name?.trim() || name,
    email,
    addresses,
    links: ownedLinks,
    signature: template ?? fallback?.text ?? null,
    signature_source: template
      ? 'user_profile_template'
      : (fallback?.source ??
        (fallback?.text
          ? 'latest_authorized_own_signature'
          : addresses.length
            ? 'not_found'
            : 'own_identity_unknown')),
    signature_message_ref: template ? null : (fallback?.message_ref ?? null),
    signature_lookup: template
      ? { global_status: 'not_attempted', scope: 'user_profile_template' }
      : (fallback?.lookup ?? {
          global_status: addresses.length ? 'complete' : 'not_attempted',
          scope: addresses.length ? 'authorized_sent' : 'own_identity_unknown',
        }),
    booking_links: ownedLinks.filter((link) => link.kind === 'booking'),
  }
}

/** Writer input carries attributed visible spans, never a second serialized copy of raw HTML. */
export function composeSpeakerSegments(
  segments: readonly EmailThreadSegment[],
  roles: MailComposeAddressRoles
) {
  return segments.map((segment) => ({
    kind: segment.kind,
    text: segment.text,
    author: { ...segment.author, role: composeAddressRole(segment.author.email, roles) },
    sent_at: segment.sent_at,
    confidence: segment.confidence,
    attribution_method: segment.attribution_method,
    quoted: segment.quoted,
    source_start: segment.source_start,
    source_end: segment.source_end,
    ...(segment.original_message_id ? { original_message_id: segment.original_message_id } : {}),
    ...(segment.reply_to_segment !== undefined
      ? { reply_to_segment: segment.reply_to_segment }
      : {}),
    ...(segment.edit ? { edit: segment.edit } : {}),
    links: segment.links.map((link) => ({
      ...link,
      owner: { ...segment.author, role: composeAddressRole(segment.author.email, roles) },
    })),
  }))
}

/** The writer receives each visible mail span once, with its author, instead of a second flat blob
 * whose outer From field would wrongly own every historical sentence and link. */
export function composeWriterMessage(
  item: Record<string, any>,
  segments: readonly EmailThreadSegment[],
  roles: MailComposeAddressRoles
) {
  const metadata = { ...item }
  for (const key of [
    'body_text',
    'body_preview',
    'source_links',
    'segments',
    'speaker_text',
    'body_source',
    'quoted_text_removed',
  ])
    delete metadata[key]
  if (
    (item.body_source === 'speaker_view' && typeof item.body_text === 'string') ||
    typeof item.speaker_text === 'string'
  ) {
    return {
      ...metadata,
      speaker_text: item.speaker_text ?? item.body_text,
      speaker_context_source: 'canonical_speaker_view',
    }
  }
  const visible = composeSpeakerSegments(segments, roles)
  if (visible.some((segment) => segment.text.trim())) {
    return { ...metadata, segments: visible, speaker_context_source: 'attributed_segments' }
  }
  const text =
    typeof item.body_preview === 'string'
      ? item.body_preview
      : typeof item.body_text === 'string'
        ? item.body_text
        : ''
  return {
    ...metadata,
    speaker_context_source: text ? 'unattributed_legacy_content' : 'empty',
    segments: text
      ? [
          {
            kind: 'unattributed_quote',
            text,
            author: { email: null, name: null, role: null },
            confidence: 'low',
            quoted: true,
            links: [],
          },
        ]
      : [],
  }
}
