import { describe, expect, it, vi } from 'vitest'
import { internalObjectEligible, needsSubjectHint, matchInternalObject, resolveExpectedIds, resolveInternalSender, type Identity } from './InternalObjectResolver'

describe('internal object resolution', () => {
  it('keeps full-unit exclusions even when the short-context score favors an entity', () => {
    for (const name of ['report.pdf', 'kern-o', 'tool_step', 'workspace.evidence@2.0.0', 'owner/repository']) {
      const component = { kind: 'initiative', name, extractionClass: 'internal_component' } as const
      for (const score of [null, 0.49, 0.5, 0.67, 0.96, 1]) {
        expect(internalObjectEligible(component, score)).toBe(false)
        expect(internalObjectEligible({ ...component, extractionClass: 'entity' }, score)).toBe(true)
      }
    }
    expect(internalObjectEligible({ kind: 'contact', name: 'QA1910 Example', extractionClass: 'test_fixture' }, 0.8)).toBe(false)
    expect(internalObjectEligible({ kind: 'initiative', name: 'Sales workshop', extractionClass: 'event_or_title' }, 0.2)).toBe(false)
    expect(internalObjectEligible({ kind: 'contact', name: 'Dr. Alex', extractionClass: 'entity' }, 0.9)).toBe(false)
    const real = { kind: 'contact', name: 'Alex River', extractionClass: 'entity' } as const
    for (const score of [null, 0, 0.49, 0.5]) {
      expect(internalObjectEligible(real, score)).toBe(true)
      expect(needsSubjectHint(real, score)).toBe(score !== 0.5)
    }
  })

  it('separates a worker label from a measurement service and a title from a business case', () => {
    for (const kind of ['company', 'initiative', 'service'] as const) {
      expect(internalObjectEligible({ kind, name: 'Meter', extractionClass: 'internal_component' }, 0.96)).toBe(false)
    }
    expect(internalObjectEligible({ kind: 'service', name: 'Meter', extractionClass: 'entity' }, 0)).toBe(true)
    const filing = { kind: 'initiative', name: 'Annual filing' } as const
    expect(internalObjectEligible({ ...filing, extractionClass: 'event_or_title' }, 1)).toBe(false)
    expect(internalObjectEligible({ ...filing, extractionClass: 'entity' }, 0)).toBe(true)
    expect(internalObjectEligible({ ...filing, extractionClass: 'event_or_title',
      context: 'We prepared an offer for the Annual filing.' }, 0)).toBe(true)
  })

  it('binds contradictory role evidence to the named subject in the full unit', () => {
    const service = { kind: 'service', name: 'Meter+', extractionClass: 'internal_component' } as const
    expect(internalObjectEligible({ ...service, context: 'Setup of Meter+-ID' }, null)).toBe(true)
    expect(internalObjectEligible({ ...service, context: 'Setup of Other-ID, Meter+ is a component.' }, 1)).toBe(false)
    const operation = { ...service, extractionClass: 'entity' } as const
    expect(internalObjectEligible({ ...operation, context: 'Input → Meter+ → Output' }, null)).toBe(false)
    expect(internalObjectEligible({ ...operation, context: 'We use Meter+ for billing. Input → Other → Output' }, 0)).toBe(true)
    const work = { kind: 'initiative', name: 'Annual review', extractionClass: 'entity' } as const
    expect(internalObjectEligible({ ...work, context: 'Title "QA Annual review"' }, 1)).toBe(false)
    expect(internalObjectEligible({ ...work, context: 'Annual review due tomorrow.' }, 0)).toBe(true)
  })

  it('keeps a real service in a test note regardless of the short-context score', () => {
    const service = { kind: 'service', name: 'Paper Trail', context: 'TEST: we use Paper Trail.', extractionClass: 'entity' } as const
    for (const score of [null, 0, 0.49, 0.5, 1]) {
      expect(internalObjectEligible(service, score)).toBe(true)
      expect(needsSubjectHint(service, score)).toBe(false)
    }
  })

  it('does not turn a nonentity into a service or infer one from a vendor', () => {
    for (const [name, extractionClass] of [
      ['workspace.evidence@2.0.0', 'internal_component'],
      ['report.pdf', 'internal_component'],
      ['kern-o', 'internal_component'],
      ['Sales workshop', 'event_or_title'],
      ['Paper Trail', 'test_fixture'],
    ] as const) {
      const artifact = { kind: 'service', name, extractionClass, vendor: { name: 'Example' } } as const
      for (const score of [null, 0, 1]) expect(internalObjectEligible(artifact, score)).toBe(false)
    }
  })

  it('keeps an identified person with a given name as uncertain without confirming a namesake', async () => {
    const person = { kind: 'contact', name: 'Alex', context: 'Alex owns the project.', extractionClass: 'entity' } as const
    expect(internalObjectEligible(person, 0.9)).toBe(true)
    expect(needsSubjectHint(person, 0.9)).toBe(true)
    const existing = { ...person, id: 'a', ref: '1', aliases: [] }
    const result = await matchInternalObject(person, [existing], async () => [0.5])
    expect(result.match).toBeUndefined()
    expect(result.possible).toEqual([existing])
  })

  it('prefers identifiers to aliases and requires one confirmed fuzzy match', async () => {
    const a: Identity = { id: 'a', ref: '1', name: 'River GmbH', kind: 'company', aliases: ['flow'], identifiers: ['river.at'] }
    const b = { ...a, id: 'b', ref: '2', name: 'Riverbank', aliases: [], identifiers: ['riverbank.example'] }
    const judge = vi.fn().mockResolvedValueOnce([0.8, 0.81]).mockResolvedValueOnce([0.8, 0.3])
    const match = (name: string, identifiers?: string[]) =>
      matchInternalObject({ name, kind: 'company', identifiers, sender: { id: 'source', confirmed: true } }, [a, b], judge)
    expect((await match('Flow', ['info@riverbank.example'])).match).toBe(b)
    expect((await match('Flow')).match).toBe(a)
    expect(judge).not.toHaveBeenCalled()
    expect((await match('Riverr')).possible).toEqual([a, b])
    expect((await match('Riverr')).match).toBe(a)
  })

  it('binds every judgment once by ID regardless of reply order', async () => {
    const a: Identity = { id: 'a', ref: '1', name: 'River', kind: 'company', aliases: [] }
    const b = { ...a, id: 'b', ref: '2', name: 'Riverbank' }
    const mention = { name: 'Riverr', kind: a.kind, sender: { id: 'source', confirmed: true } }
    const result = await matchInternalObject(mention, [a, b], async () =>
      [{ id: 'b', score: 0.1 }, { id: 'a', score: 0.9 }])
    expect(result.match).toBe(a)
    for (const [ids, reason] of [
      [['a'], 'missing_id'], [['a', 'a'], 'duplicate_id'], [['a', 'other'], 'foreign_id'],
    ] as const) {
      const decision = await matchInternalObject(mention, [a, b], async () => ids.map(id => ({ id, score: 1 })))
      expect(decision).toMatchObject({ status: 'unresolved', reason, match: undefined })
    }
    expect(resolveExpectedIds(['a', 'a'], [{ id: 'a' }])).toMatchObject({
      status: 'unresolved', reason: 'duplicate_expected_id',
    })
  })

  it('does not use a disputed sender as proof even for an exact match', async () => {
    const contact: Identity = { id: 'a', ref: '1', name: 'Alex River', kind: 'contact', aliases: [] }
    const judge = vi.fn()
    expect(resolveInternalSender(undefined)).toMatchObject({
      status: 'unresolved', reason: 'missing_sender',
    })
    for (const sender of [null, { id: '', confirmed: true }, { id: 'a', confirmed: false }]) {
      const result = await matchInternalObject({ ...contact, sender }, [contact], judge)
      expect(result).toMatchObject({ status: 'unresolved', match: undefined,
        reason: sender?.id ? 'unconfirmed_sender' : 'missing_sender' })
    }
    expect((await matchInternalObject({ ...contact, sender: { id: 'a', confirmed: true } }, [contact], judge)).match).toBe(contact)
    expect(judge).not.toHaveBeenCalled()
  })
})
