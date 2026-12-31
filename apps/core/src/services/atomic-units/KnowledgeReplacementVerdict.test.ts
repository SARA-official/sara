import { describe, expect, it } from 'vitest'
import { decideKnowledgeReplacement, decidePredecessor } from './KnowledgeReplacementVerdict'

describe('knowledge replacement verdict', () => {
  it.each([
    ['research page framing', 'user_explicit'],
    ['initiative versus company hints', 'user_explicit'],
    ['synthetic founding-year qualification', 'user_confirmed'],
  ])('corrects 2019 to 2021 for %s', (_shape, authority) => {
    for (const relation of ['updates','contradicts'] as const) expect(decideKnowledgeReplacement({ relation, incomingAuthority: authority,
      targetAuthority: 'source_explicit' })).toEqual({ action: 'supersede', strictWinner: true,
      transition: 'user_correct', reasonCode: 'CHAT_OWNER_OUTRANKS_DERIVED_KNOWLEDGE',
      askQuestion: false, authorityClass: authority })
  })

  it('supersedes the owner version on an explicit owner update', () => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      targetAuthority: 'user_confirmed', correctionCue: true })).toMatchObject({ action: 'supersede', strictWinner: true,
      transition: 'user_correct', askQuestion: false })
  })

  it('asks once for an owner conflict without an explicit correction or change date', () => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      targetAuthority: 'user_confirmed', correctionCue: false }))
      .toMatchObject({ action: 'contest', strictWinner: false, askQuestion: true })
  })

  it('keeps teal valid until the explicit coral change at Vienna midnight', () => {
    const verdict = decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      targetAuthority: 'user_explicit', correctionCue: true, validFrom: '2026-11-01' })
    expect(verdict).toMatchObject({ action: 'supersede', transition: 'user_correct',
      reasonCode: 'KNOWLEDGE_OWNER_TEMPORAL_UPDATE', validFrom: '2026-10-31T23:00:00.000Z', previousValidUntil: '2026-10-31T22:59:59.999Z' })
    expect(verdict).not.toHaveProperty('validUntil')
  })
  it('also recognizes an owner correction when the pass calls it contradicts',()=>{
    expect(decideKnowledgeReplacement({relation:'contradicts',incomingAuthority:'user_explicit',targetAuthority:'user_confirmed',correctionCue:true}))
      .toMatchObject({action:'supersede',transition:'user_correct',askQuestion:false})
  })

  it('keeps a second email address as an additional active value', () => {
    expect(decideKnowledgeReplacement({ relation: 'new', incomingAuthority: 'user_explicit',
      targetAuthority: 'user_explicit' })).toMatchObject({ action: 'coexist', strictWinner: false, askQuestion: false })
  })

  it.each(['user_explicit', 'source_explicit'])('contests a %s contradiction with one question', authority => {
    expect(decideKnowledgeReplacement({ relation: 'contradicts', incomingAuthority: authority,
      targetAuthority: authority })).toMatchObject({ action: 'contest', askQuestion: true, strictWinner: false })
  })

  it('confirms the same fact without downgrading owner authority under derived corroboration', () => {
    expect(decideKnowledgeReplacement({ relation: 'same_as', incomingAuthority: 'source_explicit',
      targetAuthority: 'user_confirmed' })).toEqual({ action: 'confirm', strictWinner: false,
      askQuestion: false, authorityClass: 'user_confirmed', reasonCode: 'CHAT_OWNER_ASSERTION_CORROBORATED' })
  })

  it('supersedes derived knowledge only for a strictly newer source', () => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'source_explicit',
      targetAuthority: 'model_inferred', incomingSourceAt: '2026-11-04T15:00:00Z',
      targetSourceAt: '2026-11-03T15:00:00Z' })).toMatchObject({ action: 'supersede', strictWinner: true,
      transition: 'source_update' })
  })

  it.each([
    ['older', '2026-11-02T15:00:00Z'], ['same time', '2026-11-03T15:00:00Z'],
    ['unknown', undefined], ['invalid', 'not-a-source-time'], ['impossible date', '2026-11-31T15:00:00Z'],
  ])('keeps both values for an %s incoming derived source', (_description, incomingSourceAt) => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'source_explicit',
      targetAuthority: 'model_inferred', incomingSourceAt, targetSourceAt: '2026-11-03T15:00:00Z' }))
      .toMatchObject({ action: 'coexist', strictWinner: false, reasonCode: 'POSSIBLY_OUTDATED' })
  })

  it.each(['updates', 'contradicts'] as const)('never lets newer derived knowledge overtake the owner via %s', relation => {
    expect(decideKnowledgeReplacement({ relation, incomingAuthority: 'source_explicit',
      targetAuthority: 'user_explicit', incomingSourceAt: '2026-11-04T15:00:00Z',
      targetSourceAt: '2026-11-03T15:00:00Z' })).toMatchObject({ action: 'preserve', strictWinner: false,
      reasonCode: 'CHAT_OWNER_HEAD_PRESERVED', askQuestion: false })
  })

  it('gives an admitted source replacement a reason identifying the referenced assertion', () => {
    const reference = 'atomic_unit:30000000-0000-4000-8000-000000000001'
    const update = { relation: 'updates' as const, incomingAuthority: 'source_explicit',
      incomingSourceAt: '2026-11-04T15:00:00Z', targetSourceAt: '2026-11-03T15:00:00Z', reference }
    expect(decideKnowledgeReplacement({ ...update, targetAuthority: 'source_explicit' }))
      .toMatchObject({ action: 'supersede', transition: 'source_update', reasonText: `Verweis: ${reference}` })
    expect(decideKnowledgeReplacement({ ...update, targetAuthority: 'user_explicit' }))
      .toMatchObject({ action: 'preserve' })
    expect(decideKnowledgeReplacement({ ...update, targetAuthority: 'source_explicit', incomingSourceAt: update.targetSourceAt }))
      .toMatchObject({ action: 'coexist' })
  })

  it('does not invent a validity date from source observation time', () => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      targetAuthority: 'source_explicit', incomingSourceAt: '2026-11-04T15:00:00Z' }))
      .not.toHaveProperty('previousValidUntil')
  })

  it('compiles supplied whole-day boundaries with existing Vienna semantics', () => {
    expect(decideKnowledgeReplacement({ relation: 'new', incomingAuthority: 'user_explicit',
      validFrom: '2026-07-15', validUntil: '2026-07-15' })).toMatchObject({
      validFrom: '2026-07-14T22:00:00.000Z', validUntil: '2026-07-15T21:59:59.999Z' })
  })

  it.each([
    { validFrom: '2026-02-30' }, { validFrom: '2026-02-30T00:00:00Z' }, { validFrom: 'not-a-date' },
    { validFrom: '2026-11-02', validUntil: '2026-11-01' },
  ])('keeps the fact but drops an invalid supplied interval %j', interval => {
    const verdict = decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      targetAuthority: 'source_explicit', ...interval })
    expect(verdict.action).toBe('supersede')
    expect(verdict).not.toHaveProperty('validFrom')
    expect(verdict).not.toHaveProperty('validUntil')
    expect(verdict).not.toHaveProperty('previousValidUntil')
  })

  it('retains already-compiled instants without moving their calendar day', () => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      validFrom: '2026-10-31T23:00:00.000Z' })).toMatchObject({
      validFrom: '2026-10-31T23:00:00.000Z', previousValidUntil: '2026-10-31T22:59:59.999Z' })
  })

  it.each(['user_explicit', 'user_confirmed'])('routes %s forgetting only to user_retract', incomingAuthority => {
    expect(decideKnowledgeReplacement({ relation: 'forget', incomingAuthority, validFrom: '2026-11-01' }))
      .toEqual({ action: 'retract', strictWinner: false, askQuestion: false,
        authorityClass: incomingAuthority, transition: 'user_retract', reasonCode: 'USER_WITHDRAW' })
  })

  it('rejects derived forgetting of owner knowledge', () => {
    expect(decideKnowledgeReplacement({ relation: 'forget', incomingAuthority: 'source_explicit',
      targetAuthority: 'user_explicit' })).toMatchObject({ action: 'reject', strictWinner: false,
      reasonCode: 'KNOWLEDGE_FORGET_REQUIRES_OWNER' })
  })
  it.each([false, undefined])('honors explicit owner updates with valid_from despite a low/unavailable cue (%s)', correctionCue => {
    expect(decideKnowledgeReplacement({ relation: 'updates', incomingAuthority: 'user_explicit',
      targetAuthority: 'user_confirmed', correctionCue, validFrom: '2026-11-01' }))
      .toMatchObject({ action: 'supersede', strictWinner: true, askQuestion: false,
        reasonCode:'KNOWLEDGE_OWNER_TEMPORAL_UPDATE',validFrom: '2026-10-31T23:00:00.000Z' })
  })
  it('does not turn a dated independent contradiction into an update',()=>{
    expect(decideKnowledgeReplacement({relation:'contradicts',incomingAuthority:'user_explicit',targetAuthority:'user_confirmed',correctionCue:false,validFrom:'2026-11-01'}))
      .toMatchObject({action:'contest',askQuestion:true})
  })
  it.each(['user_explicit', 'source_explicit'])('never supersedes an existing %s target for a new value', targetAuthority => {
    expect(decideKnowledgeReplacement({ relation: 'new', incomingAuthority: 'user_explicit', targetAuthority,
      correctionCue: true, validFrom: '2026-11-01' }))
      .toMatchObject({ action: 'coexist', strictWinner: false, askQuestion: false })
  })

})

describe('discovered predecessor scope', () => {
  const pair = { incomingAuthority: 'user_explicit', targetAuthority: 'user_explicit',
    incomingSourceAt: '2026-12-15T10:00:00+01:00', targetSourceAt: '2026-12-10T10:00:00+01:00',
    sameScope: true, wholeTarget: true, correctionCue: true, now: new Date('2026-12-16T10:00:00+01:00') }

  it.each([
    ['supersedes', 'supersede', false], ['confirms', 'confirm', false],
    ['refines', 'coexist', false], ['exception_to', 'coexist', false], ['independent', 'coexist', false],
    ['contradicts', 'contest', true], ['uncertain', 'contest', true],
  ] as const)('maps %s without dropping its validity window', (relation, action, askQuestion) => {
    expect(decidePredecessor({ ...pair, relation, validFrom: '2026-12-15' })).toMatchObject({
      action, askQuestion, validFrom: '2026-12-14T23:00:00.000Z', strictWinner: action === 'supersede',
    })
  })

  it('only closes a mixed head together with its verified remainder', () => {
    const mixed = { ...pair, relation: 'supersedes' as const, wholeTarget: false }
    const split = { replaced: ['Builds pause at night.'], retained: ['Owner sessions stay private.'] }
    expect(decidePredecessor(mixed)).toMatchObject({ action: 'contest' })
    expect(decidePredecessor({ ...mixed, split })).toMatchObject({ action: 'supersede' })
    expect(decidePredecessor({ ...mixed, split, sameScope: false })).toMatchObject({ action: 'contest' })
    expect(decidePredecessor({ ...mixed, split, validUntil: '2026-12-18' })).toMatchObject({ action: 'contest' })
    expect(decidePredecessor({ ...mixed, split, incomingSourceAt: pair.targetSourceAt })).toMatchObject({ action: 'preserve' })
  })
})
