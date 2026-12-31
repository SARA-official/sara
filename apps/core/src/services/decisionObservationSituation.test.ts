import { describe, expect, it } from 'vitest'

import {
  extractDecisionObjectRefs,
  resolveDecisionSituationRisk,
} from './decisionObservationSituation'

describe('resolveDecisionSituationRisk', () => {
  it('varies with the action instead of returning a constant', () => {
    const destructive = resolveDecisionSituationRisk('tasks.delete')
    const mutation = resolveDecisionSituationRisk('email.send')
    const read = resolveDecisionSituationRisk('tasks.search')

    expect(destructive.risk).toBe('destructive')
    expect(mutation.risk).toBe('mutation')
    expect(read.risk).toBe('read')
    expect(new Set([destructive.risk, mutation.risk, read.risk]).size).toBe(3)
  })

  it('reports reversibility only where the taxonomy actually settles it', () => {
    expect(resolveDecisionSituationRisk('tasks.delete').reversibility).toBe(false)
    // Not `true`: a mutation approval genuinely does not tell us whether it can be undone.
    expect(resolveDecisionSituationRisk('email.send').reversibility).toBeNull()
    expect(resolveDecisionSituationRisk('tasks.search').reversibility).toBeNull()
  })

  it('writes null rather than a default classification when there is no intent key', () => {
    expect(resolveDecisionSituationRisk('')).toEqual({ risk: null, reversibility: null })
    expect(resolveDecisionSituationRisk('   ')).toEqual({ risk: null, reversibility: null })
  })
})

describe('extractDecisionObjectRefs', () => {
  it('extracts business objects from the intent payload', () => {
    expect(
      extractDecisionObjectRefs({
        intent: 'tasks.update',
        payload: { task_id: 't-1', initiative_id: 'i-1', contact_id: 'c-77' },
      })
    ).toEqual(['contact:c-77', 'initiative:i-1', 'task:t-1'])
  })

  it('expands array-valued object keys', () => {
    expect(
      extractDecisionObjectRefs({ intent: 'tasks.bulk_update', payload: { task_ids: ['a', 'b'] } })
    ).toEqual(['task:a', 'task:b'])
  })

  it('honours a target that names its own type', () => {
    expect(
      extractDecisionObjectRefs({
        intent: 'capability.side_effect.preview',
        payload: { target_refs: [{ entity_type: 'company', entity_id: 'co-9' }] },
      })
    ).toEqual(['company:co-9'])
  })

  it('ignores plumbing identifiers that are not business objects', () => {
    expect(
      extractDecisionObjectRefs({
        intent: 'chat.reply',
        payload: { agent_session_run_id: 'r-1', chat_turn_id: 'ct-1', result_id: 'res-1' },
      })
    ).toEqual([])
  })

  it('returns an empty array rather than a misleading value when nothing is extractable', () => {
    expect(extractDecisionObjectRefs({ intent: 'email.send', payload: {} })).toEqual([])
    expect(extractDecisionObjectRefs({})).toEqual([])
    expect(extractDecisionObjectRefs(null)).toEqual([])
    expect(extractDecisionObjectRefs('not an object')).toEqual([])
  })

  it('deduplicates refs and bounds them to what the capture contract accepts', () => {
    expect(
      extractDecisionObjectRefs({
        payload: { task_id: 'same', parent_task_id: 'same', task_ids: ['same', 'other'] },
      })
    ).toEqual(['task:same', 'task:other'])

    const many = Array.from({ length: 50 }, (_, index) => `t-${index}`)
    expect(extractDecisionObjectRefs({ payload: { task_ids: many } })).toHaveLength(32)
  })

  it('does not emit the approval record id, which is a source ref and not an object', () => {
    const refs = extractDecisionObjectRefs({
      intent: 'capability.side_effect.preview',
      payload: { capability_id: 'cap-1' },
    })
    expect(refs).toEqual(['capability:cap-1'])
    expect(refs.some((ref) => ref.startsWith('permission_request:'))).toBe(false)
  })
})
