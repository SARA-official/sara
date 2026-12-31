import { describe, expect, it } from 'vitest'
import {
  ContactRelationWriteError,
  type ContactRelationshipItem,
} from '@/lib/api/contacts-relations'
import {
  CONTACT_RELATION_CHOICES,
  changedFields,
  describeWriteFailure,
  edgeOf,
  localToday,
  parseStrength,
  contactChoiceOf,
  rowActions,
  strengthText,
} from './relationshipEditing'

const self = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'

function item(overrides: Partial<ContactRelationshipItem> = {}): ContactRelationshipItem {
  return {
    relation_id: 'edge-1',
    source_system: 'person',
    authority: 'explicit',
    direction: 'outgoing',
    target_ref: { type: 'contact', id: other, href: `/contacts/${other}` },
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

describe('relationship editing helpers', () => {
  it('stores "was introduced by" and "introduced" as the same type with the contacts swapped', () => {
    expect(edgeOf('introduced_by:outgoing', self, other)).toEqual({
      type: 'introduced_by',
      contact_id: self,
      related_contact_id: other,
    })
    expect(edgeOf('introduced_by:incoming', self, other)).toEqual({
      type: 'introduced_by',
      contact_id: other,
      related_contact_id: self,
    })
    // Every choice maps to a stored edge; collaborator is offered once.
    for (const choice of CONTACT_RELATION_CHOICES)
      expect(() => edgeOf(choice.value, self, other)).not.toThrow()
    expect(
      CONTACT_RELATION_CHOICES.filter((choice) => choice.type === 'collaborator')
    ).toHaveLength(1)
  })

  it('reads the current choice from the row as this contact sees it', () => {
    expect(contactChoiceOf(item())).toBe('introduced_by:outgoing')
    expect(contactChoiceOf(item({ direction: 'incoming' }))).toBe('introduced_by:incoming')
    expect(contactChoiceOf(item({ role: 'collaborator', direction: 'incoming' }))).toBe(
      'collaborator:outgoing'
    )
    expect(contactChoiceOf(item({ role: 'unknown_type' }))).toBeNull()
  })

  it('sends only the fields the user changed', () => {
    expect(
      changedFields(
        { role: 'Broker', department: null, is_primary: false },
        { role: 'Broker', department: 'Sales', is_primary: true }
      )
    ).toEqual({ department: 'Sales', is_primary: true })
  })

  it('lists only the row actions Core offered, in menu order', () => {
    expect(rowActions(item({ capabilities: ['inspect_source', 'remove', 'edit'] }))).toEqual([
      'edit',
      'remove',
    ])
    expect(rowActions(item({ capabilities: [] }))).toEqual([])
  })

  it('explains conflicts with a reload and keeps other failures plain', () => {
    const failure = (status: number, code: string) =>
      describeWriteFailure(new ContactRelationWriteError(status, code, code))
    expect(failure(409, 'rejoin_needs_history')).toEqual({
      key: 'rejoin_needs_history',
      reload: true,
    })
    expect(failure(409, 'stale')).toEqual({ key: 'stale', reload: true })
    expect(failure(409, 'http_409')).toEqual({ key: 'conflict', reload: true })
    expect(failure(404, 'not_found')).toEqual({ key: 'not_found', reload: true })
    expect(failure(400, 'invalid_period')).toEqual({ key: 'invalid_period', reload: false })
    expect(failure(0, 'network')).toEqual({ key: 'network', reload: true })
    expect(failure(500, 'http_500')).toEqual({ key: 'failed', reload: false })
    expect(describeWriteFailure(new Error('boom'))).toEqual({ key: 'failed', reload: false })
  })

  it('defaults dates to the user’s own calendar day', () => {
    expect(localToday(new Date(2026, 8, 3, 23, 30))).toBe('2026-09-03')
  })

  it('edits strength as a whole percent; empty means not rated, never an invented default', () => {
    expect(strengthText(null)).toBe('')
    expect(strengthText(0.5)).toBe('50')
    expect(strengthText(0.333)).toBe('33')
    expect(parseStrength('')).toEqual({ valid: true, value: null })
    expect(parseStrength(' 0 ')).toEqual({ valid: true, value: 0 })
    expect(parseStrength('75')).toEqual({ valid: true, value: 0.75 })
    expect(parseStrength('100')).toEqual({ valid: true, value: 1 })
    for (const bad of ['101', '-1', '50%', '0.5', 'abc'])
      expect(parseStrength(bad).valid).toBe(false)
  })

  it('explains the system hat in its own words', () => {
    expect(describeWriteFailure(new ContactRelationWriteError(409, 'system_hat', 'no'))).toEqual({
      key: 'system_hat',
      reload: true,
    })
  })
})
