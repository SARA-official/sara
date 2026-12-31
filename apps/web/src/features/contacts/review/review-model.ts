import {
  CONTACTS_MERGE_FIELD_PATHS,
  type ContactsMergeFieldPath,
  type ContactsMergePreviewRead,
} from '@/lib/api/contacts-review'

export type ReviewTab = 'unmatched' | 'hats' | 'merge' | 'import'
export const REVIEW_TABS: readonly ReviewTab[] = ['unmatched', 'hats', 'merge', 'import']

/** `?tab=` is the canonical deep link (the Contacts rail links to `unmatched` and `merge`). */
export function readReviewTab(value: string | null | undefined, fallback: ReviewTab): ReviewTab {
  return REVIEW_TABS.includes(value as ReviewTab) ? (value as ReviewTab) : fallback
}

export function reviewTabHref(tab: ReviewTab): string {
  return `/contacts/review?tab=${tab}`
}

/** Short, stable stand-in when a contact's name cannot be read. Never the full UUID. */
export function shortContactRef(id: string): string {
  return id.replace(/-/g, '').slice(0, 6)
}

/**
 * A first guess for the name fields, taken from the display name the mail source carried. The user
 * still confirms both fields before Core creates anyone; Core rejects a create without them.
 */
export function splitSourceName(displayName: string | null | undefined): {
  first: string
  last: string
} {
  const cleaned = (displayName ?? '')
    .replace(/["'“”„‚‘’]/g, '')
    .replace(/\(.*?\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || cleaned.includes('@')) return { first: '', last: '' }
  if (cleaned.includes(',')) {
    const [last, ...rest] = cleaned.split(',')
    return { first: rest.join(' ').trim(), last: (last ?? '').trim() }
  }
  const parts = cleaned.split(' ')
  if (parts.length === 1) return { first: parts[0] ?? '', last: '' }
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] ?? '' }
}

export function formatMergeValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Conflicts in Core's field order, so the picker reads like a contact card. */
export function orderedConflicts(preview: ContactsMergePreviewRead) {
  return [...preview.field_conflicts].sort(
    (a, b) =>
      CONTACTS_MERGE_FIELD_PATHS.indexOf(a.field) - CONTACTS_MERGE_FIELD_PATHS.indexOf(b.field)
  )
}

/**
 * The kept contact's value is the starting choice for each conflict, visibly selected and
 * changeable. A conflict where the kept contact has no value starts unchosen and blocks confirm.
 */
export function defaultFieldChoices(
  preview: ContactsMergePreviewRead
): Partial<Record<ContactsMergeFieldPath, string>> {
  const targetId = preview.target_contact.id
  const choices: Partial<Record<ContactsMergeFieldPath, string>> = {}
  for (const conflict of preview.field_conflicts) {
    if (conflict.values.some((entry) => entry.contact_id === targetId))
      choices[conflict.field] = targetId
  }
  return choices
}

export function unresolvedConflicts(
  preview: ContactsMergePreviewRead,
  choices: Partial<Record<ContactsMergeFieldPath, string>>
): ContactsMergeFieldPath[] {
  return preview.field_conflicts
    .filter(
      (conflict) => !conflict.values.some((entry) => entry.contact_id === choices[conflict.field])
    )
    .map((conflict) => conflict.field)
}

/** What the kept contact gains, counted from Core's plan rather than guessed in the browser. */
export function mergeCarryOver(preview: ContactsMergePreviewRead) {
  const sources = new Set(preview.source_contacts.map((contact) => contact.id))
  return {
    channels: preview.channels.filter((channel) => sources.has(channel.contact_id)).length,
    labels: preview.labels.filter((label) => sources.has(label.contact_id)).length,
    relationships: preview.relationships.filter(
      (relation) => sources.has(relation.contact_id) || sources.has(relation.related_contact_id)
    ).length,
    // Core's own total; the fallback adds up the per-table rows of this same preview, which is
    // the whole inventory, so it stays exact (C070).
    references:
      preview.reference_total?.value ??
      preview.reference_impact.reduce((sum, impact) => sum + impact.count, 0),
  }
}

export function mergeContactName(contact: { first_name: string; last_name: string }): string {
  return [contact.first_name, contact.last_name].filter(Boolean).join(' ').trim()
}

/**
 * Core's import row messages are English sentences (`rowError` and `preview` in
 * apps/core/src/services/contacts/imports/service.ts, `csv`/`vcard` in ./parser.ts); known ones get
 * localized copy keys. An unknown message is shown verbatim, never dropped.
 */
const IMPORT_MESSAGE_KEYS: Record<string, string> = {
  'First and last name are required': 'nameRequired',
  'Email or phone is required': 'channelRequired',
  'Invalid email address': 'invalidEmail',
  'Duplicate in file': 'duplicateInFile',
  'Existing contact has this channel': 'existingChannel',
  'Invalid LinkedIn URL': 'invalidLinkedin',
  'Nested vCard': 'nestedCard',
  'Unexpected END:VCARD': 'unexpectedEnd',
  'Malformed vCard property': 'malformedProperty',
  'Unsupported vCard property encoding': 'unsupportedEncoding',
  'Unclosed vCard': 'unclosedCard',
}
export function importMessage(
  message: string | null | undefined
): { key: string; values?: Record<string, number> } | null {
  if (!message) return null
  const key = IMPORT_MESSAGE_KEYS[message]
  if (key) return { key }
  const fields = /^Expected (\d+) fields, got (\d+)$/.exec(message)
  if (fields)
    return { key: 'fieldCount', values: { expected: Number(fields[1]), got: Number(fields[2]) } }
  return null
}
export function importMessageKey(message: string | null | undefined): string | null {
  return importMessage(message)?.key ?? null
}

/**
 * `ALLOWED` in apps/core/src/services/contacts/imports/service.ts, in Core's own order. Every
 * field Core accepts is offered here: a mapping the user made is never dropped on the way back.
 */
export const IMPORT_TARGETS = [
  'first_name',
  'last_name',
  'title_before',
  'title_after',
  'nickname',
  'email',
  'phone',
  'organization',
  'department',
  'role',
  'linkedin_url',
  'website',
  'notes',
] as const
export type ImportTarget = (typeof IMPORT_TARGETS)[number]

/** `MULTI` in the same file: several columns may feed these two, in file order. */
export const IMPORT_MULTI_TARGETS = ['email', 'phone'] as const
export type ImportMultiTarget = (typeof IMPORT_MULTI_TARGETS)[number]
export function isMultiTarget(target: string): target is ImportMultiTarget {
  return (IMPORT_MULTI_TARGETS as readonly string[]).includes(target)
}
export function isKnownTarget(target: string): target is ImportTarget {
  return (IMPORT_TARGETS as readonly string[]).includes(target)
}

/**
 * The targets a column may be mapped to: everything Core accepts, plus any target already in the
 * job's mapping that this build does not know. An unknown target stays selectable and is sent back
 * unchanged, so a newer Core's field is never silently removed by an older page.
 */
export function importTargetOptions(mapping: Record<string, string> | undefined): string[] {
  const extra = Object.values(mapping ?? {}).filter((target) => target && !isKnownTarget(target))
  return [...IMPORT_TARGETS, ...new Set(extra)]
}

/**
 * The columns the preview table shows: every field the previewed mapping actually feeds, in Core's
 * order, unknown targets last. Derived from the mapping Core stored with the preview, not from the
 * editor's current state.
 */
export function previewTargets(mapping: Record<string, string> | undefined): string[] {
  const used = new Set(Object.values(mapping ?? {}).filter(Boolean))
  return importTargetOptions(mapping).filter((target) => used.has(target))
}

/**
 * Every value Core mapped into one field of a row: `email`/`phone` carry the further values as
 * `email_2`, `phone_3`, … (`channelValues` in the Core import service); every other field has one.
 */
export function importFieldValues(
  fields: Record<string, string | undefined> | undefined,
  target: string
): string[] {
  if (!fields) return []
  if (!isMultiTarget(target)) {
    const value = fields[target]
    return value ? [value] : []
  }
  return Object.keys(fields)
    .filter((key) => key === target || new RegExp(`^${target}_\\d+$`).test(key))
    .sort((a, b) =>
      a === target ? -1 : b === target ? 1 : Number(a.split('_')[1]) - Number(b.split('_')[1])
    )
    .map((key) => fields[key] ?? '')
    .filter(Boolean)
}

/**
 * A refused import request, as one precise sentence key plus the values it needs. Core's codes
 * come from `apps/core/src/services/contacts/imports/service.ts` and the `IMPORT_FILE_UNREADABLE`
 * reasons from its `parser.ts`; anything this build does not know keeps Core's own sentence
 * instead of being flattened into "something went wrong".
 */
export interface ImportFailure {
  key: string
  values?: Record<string, string | number>
}

const IMPORT_FILE_REASONS: Record<string, string> = {
  file_size: 'fileSize',
  encoding: 'fileEncoding',
  csv_syntax: 'csvSyntax',
  csv_headings: 'csvHeadings',
  too_many_rows: 'tooManyRows',
  no_vcards: 'noCards',
}
const IMPORT_CODE_KEYS: Record<string, string> = {
  IMPORT_FILE_TYPE: 'fileType',
  IMPORT_MAPPING_DUPLICATE: 'mappingDuplicate',
  IMPORT_MAPPING_UNKNOWN_FIELD: 'mappingInvalid',
  IMPORT_MAPPING_UNKNOWN_COLUMN: 'mappingInvalid',
  IMPORT_ALREADY_CONFIRMED: 'jobChanged',
  IMPORT_JOB_CLAIMED: 'jobChanged',
  IMPORT_PREVIEW_REQUIRED: 'previewRequired',
  IMPORT_JOB_NOT_FOUND: 'jobMissing',
}

export function importFailure(
  error: { status?: number; code?: string | null; detail?: string | null; body?: unknown },
  fallback: string
): ImportFailure {
  const status = error.status ?? 0
  const body = (error.body ?? null) as { error?: Record<string, unknown> } | null
  const detail = error.detail ?? null
  if (error.code === 'IMPORT_FILE_UNREADABLE') {
    const reason = String(body?.error?.reason ?? '')
    const line = Number(body?.error?.line ?? 0)
    const key = IMPORT_FILE_REASONS[reason]
    if (key === 'csvSyntax' && line > 0) return { key, values: { line } }
    if (key) return { key }
    return { key: 'fileUnreadable', values: { detail: detail ?? '' } }
  }
  if (error.code && IMPORT_CODE_KEYS[error.code]) return { key: IMPORT_CODE_KEYS[error.code]! }
  if (status === 413) return { key: 'tooLarge' }
  if (status === 404) return { key: 'jobMissing' }
  if (status === 403) return { key: 'forbidden' }
  if (status === 401) return { key: 'signedOut' }
  if (status === 409) return { key: 'jobChanged' }
  // A 400 without a code Core named: its own sentence beats a vague one.
  if (status === 400 && detail) return { key: 'fileUnreadable', values: { detail } }
  return { key: fallback }
}
