import { describe, expect, it } from 'vitest'
import { encodeMemoryPassProposal, decodeMemoryPassProposal, type MemoryPassProposal } from './ChatMemoryPassProposalCheckpoint'
import { redactMemoryPassCredentialEntries } from './ChatMemoryPassModel'

describe('Resume a flagged reference without persisting the statement', () => {
  const value = 'A normalized fictional project fact.'
  const quote = 'Save this fictional example in this chat.'
  const reply = 'The fictional project was recorded.'
  const entry = {
    ref: 's1', value, kind: 'fact', subject: { type: 'chat_thread' }, scope: 'thread', derivation: 'owner_statement',
    language: 'en', wording: 'literal', relation: 'same_as', target: 'm1', contains_credential: true,
    sources: [{ ref: 'u0', role: 'statement', quote }],
  }
  const memory = { ref: 'm1', savedThisTurn: true, unitId: 'original', value }
  function fixture(): MemoryPassProposal {
    const args = { entries: [entry] }
    const redacted = redactMemoryPassCredentialEntries(args).argumentsJson
    return {
      modelResult: { model: 'fixture', protocol: 'fixture', cacheBoundary: null, snapshotSha256: null,
        proposals: redacted, rawArguments: redacted, commitArguments: args },
      candidates: { sources: [
        { ref: 'u0', id: 'input', type: 'chat_message', role: 'user', text: quote },
        { ref: 'a0', id: 'output', type: 'chat_message', role: 'assistant', text: reply },
      ], objects: [], envelope: '', memories: [memory] },
      sourceScopes: [],
    }
  }
  it('uses the exact unit and both source identities even after a ref reorder', () => {
    const original = fixture()
    const encoded = encodeMemoryPassProposal(original)
    expect(encoded.unavailable).toEqual([])
    for (const text of [value, quote, reply]) expect(JSON.stringify(encoded)).not.toContain(text)
    const fresh = { ...original.candidates!, memories: [{ ...memory, ref: 'm7' }] }
    expect(decodeMemoryPassProposal(encoded, fresh)).toEqual(original)
    expect(original.modelResult.proposals.entries).toMatchObject([{ relation: 'same_as', target: 'm1' }])
  })
  it.each([{ memories: [] }, { memories: [{ ...memory, unitId: 'other' }] }, { memories: [{ ...memory, value: 'changed' }] }])(
    'rejects a missing, different or revised fact %#', ({ memories }) => {
      const current = fixture()
      const encoded = encodeMemoryPassProposal(current)
      expect(() => decodeMemoryPassProposal(encoded, { ...current.candidates!, memories }))
        .toThrow('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
    })
  it('rejects changed source text and does not invent an unbound value', () => {
    const current = fixture()
    const encoded = encodeMemoryPassProposal(current)
    const fresh = fixture().candidates!
    fresh.sources[0]!.text += ' changed'
    expect(() => decodeMemoryPassProposal(encoded, fresh)).toThrow('MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE')
    current.candidates!.memories = [{ ...memory, savedThisTurn: false }]
    expect(encodeMemoryPassProposal(current).unavailable).toHaveLength(1)
  })
})
