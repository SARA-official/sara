import type { ContactsRelationType } from '@sara/contracts'
import {
  ContactRelationWriteError,
  type ContactRelationshipItem,
} from '@/lib/api/contacts-relations'

/** What the Relationships tab is editing right now; at most one form or dialog is open. */
export type RelationEditor =
  | { action: 'add'; kind: 'company' | 'hat' | 'person' | 'initiative' }
  | { action: 'edit'; item: ContactRelationshipItem }
  | {
      action: 'end' | 'remove' | 'deactivate' | 'reactivate'
      item: ContactRelationshipItem
    }

/** Row actions Core may offer (`item.capabilities`), in menu order. */
export const ROW_ACTIONS = ['edit', 'end', 'deactivate', 'reactivate', 'remove'] as const
export type RowAction = (typeof ROW_ACTIONS)[number]

export function rowActions(item: ContactRelationshipItem): RowAction[] {
  return ROW_ACTIONS.filter((action) => item.capabilities.includes(action))
}

/**
 * A contact relationship as seen from this contact: the stored type plus whether this contact is the
 * one the type is said of (`outgoing`: "this contact was introduced by X") or the other one
 * (`incoming`: "this contact introduced X"). `collaborator` reads the same both ways.
 */
export interface ContactChoice {
  value: string
  type: ContactsRelationType
  direction: 'outgoing' | 'incoming'
}

export const CONTACT_RELATION_CHOICES: readonly ContactChoice[] = [
  { value: 'introduced_by:outgoing', type: 'introduced_by', direction: 'outgoing' },
  { value: 'introduced_by:incoming', type: 'introduced_by', direction: 'incoming' },
  { value: 'referred_by:outgoing', type: 'referred_by', direction: 'outgoing' },
  { value: 'referred_by:incoming', type: 'referred_by', direction: 'incoming' },
  { value: 'collaborator:outgoing', type: 'collaborator', direction: 'outgoing' },
  { value: 'gatekeeper_for:outgoing', type: 'gatekeeper_for', direction: 'outgoing' },
  { value: 'gatekeeper_for:incoming', type: 'gatekeeper_for', direction: 'incoming' },
  { value: 'dislikes:outgoing', type: 'dislikes', direction: 'outgoing' },
  { value: 'dislikes:incoming', type: 'dislikes', direction: 'incoming' },
]

export function contactChoiceOf(item: ContactRelationshipItem): string | null {
  const direction = item.role === 'collaborator' ? 'outgoing' : item.direction
  return (
    CONTACT_RELATION_CHOICES.find((choice) => choice.value === `${item.role}:${direction}`)
      ?.value ?? null
  )
}

/** The stored edge for a choice: the contact the type is said of comes first. */
export function edgeOf(value: string, contactId: string, otherId: string) {
  const choice = CONTACT_RELATION_CHOICES.find((candidate) => candidate.value === value)
  if (!choice) throw new Error(`Unknown relationship choice: ${value}`)
  return choice.direction === 'outgoing'
    ? { type: choice.type, contact_id: contactId, related_contact_id: otherId }
    : { type: choice.type, contact_id: otherId, related_contact_id: contactId }
}

/** The user's calendar day, as `YYYY-MM-DD` (what a date input shows). */
export function localToday(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** A trimmed text field; empty means "no value". */
export function textValue(value: string): string | null {
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Only the fields that differ from what the form opened with, so nobody else's edit is undone. */
export function changedFields<T extends Record<string, unknown>>(
  initial: T,
  current: T
): Partial<T> {
  const changes: Partial<T> = {}
  for (const key of Object.keys(current) as Array<keyof T>) {
    if (initial[key] !== current[key]) changes[key] = current[key]
  }
  return changes
}

/** Error codes a form explains in its own words; anything else falls back to a generic line. */
const EXPLAINED = new Set([
  'unauthorized',
  'forbidden',
  'invalid_request',
  'not_found',
  'contact_in_trash',
  'self_relation',
  'pair_mismatch',
  'relation_exists',
  'already_linked',
  'rejoin_needs_history',
  'link_current',
  'link_ended',
  'invalid_period',
  'inactive_primary',
  'system_hat',
  'initiative_archived',
  // Group writes answer with their own codes; a form explains each in its own words.
  'schema_pending',
  'name_conflict',
  'version_conflict',
  'group_archived',
  'contact_merged',
  'stale',
  'network',
])

export interface WriteFailure {
  /** Message key under `crm.contactsV2.detail3.relationships.errors`. */
  key: string
  /** Offer "Reload": the stored state differs from what the form shows. */
  reload: boolean
}

export function describeWriteFailure(error: unknown): WriteFailure {
  if (!(error instanceof ContactRelationWriteError)) return { key: 'failed', reload: false }
  const key = EXPLAINED.has(error.code)
    ? error.code
    : error.status === 403
      ? 'forbidden'
      : error.status === 404
        ? 'not_found'
        : error.status === 409
          ? 'conflict'
          : 'failed'
  return { key, reload: error.status === 409 || error.status === 404 || key === 'network' }
}

/** A stored 0–1 strength as the whole percent the form edits; empty = not rated. */
export function strengthText(weight: number | null | undefined): string {
  return weight === null || weight === undefined ? '' : String(Math.round(weight * 100))
}

/** The form's percent text as a 0–1 strength: empty clears it, anything but 0–100 is invalid. */
export function parseStrength(
  text: string
): { valid: true; value: number | null } | { valid: false } {
  const trimmed = text.trim()
  if (!trimmed) return { valid: true, value: null }
  if (!/^\d{1,3}$/.test(trimmed)) return { valid: false }
  const percent = Number(trimmed)
  return percent > 100 ? { valid: false } : { valid: true, value: percent / 100 }
}
