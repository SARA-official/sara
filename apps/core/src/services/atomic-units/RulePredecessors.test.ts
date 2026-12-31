import { describe, expect, it, vi } from 'vitest'
import { identifiesRuleTargets, ruleWording, selectRulePredecessors } from './RulePredecessors'
import { predecessorCandidates, reviewPredecessors } from '../chat/memory-pass/ChatMemoryPassNeighborJudgment'

function rule(unitId: string, key: string, renderedSentence: string, title = renderedSentence) {
  return {
    unitId, scopeId: 'everyone', subjectId: 'general', renderedSentence,
    observedAt: '2026-12-23T12:40:00+01:00',
    row: { key: 'everyone/' + key, event: 'evt_' + unitId, truncated: false,
      text: 'note everyone ' + key + ' by planner pin: ' + title + '\n\n' + renderedSentence },
  }
}

const current = rule('current', 'owner-publish-guidance-20261223', 'Status reports may now go out automatically.')
const original = rule('previous', 'owner-send-mail-20261212', 'Ask before sending email.', 'Prior consent for outgoing mail')
const unrelated = rule('unrelated', 'owner-status-calendar-20261212', 'Include the import status in each calendar.')

describe('committed development rule candidates', () => {
  it('screens shared topic, dates and one word once and adds a paraphrase without word overlap', async () => {
    const discover = vi.fn(async () => ({ considered: 2, review: [2] }))
    const result = await selectRulePredecessors({ current, admitted: [current, unrelated, original],
      vectors: new Map(), discover })
    expect(discover).toHaveBeenCalledOnce()
    expect(discover).toHaveBeenCalledWith({ statement: current.renderedSentence,
      titles: [unrelated.renderedSentence, 'Prior consent for outgoing mail'] })
    expect(result).toEqual({ selected: [original], direct: 0, screened: 2, unresolved: [] })
    const hits = predecessorCandidates({ ...current, subjectId: undefined }, result.selected, new Map(), new Set(['previous']))
    expect(hits).toMatchObject([{ other: original, key: false, overlap: 0 }])
  })

  it('preserves independent direct routes even if the remaining titles are all unrelated', async () => {
    const sameKey = rule('same-key', 'owner-publish-guidance-20261122', 'Send manually.')
    const exact = rule('identical', 'another-rule', current.renderedSentence)
    const vector = rule('vector', 'dispatch', 'Ask first.')
    const alias = rule('alias', 'owner-status-reports-20261122', 'Status reports require consent.')
    const referenced = rule('ref', 'policy-123', 'Previous instructions.')
    const discover = vi.fn(async () => ({ considered: 1, review: [] }))
    const result = await selectRulePredecessors({
      current: { ...current, renderedSentence: current.renderedSentence + ' See everyone/policy-123.' },
      admitted: [sameKey, { ...exact, renderedSentence: current.renderedSentence + ' See everyone/policy-123.' },
        referenced, vector, unrelated, alias],
      vectors: new Map([['vector', .94]]), discover,
    })
    expect(result.selected.map(item => item.unitId)).toEqual(['same-key', 'identical', 'ref', 'vector', 'alias'])
    expect(result.screened).toBe(1)
  })

  it('keeps incomplete evidence open and unadmitted records out of the model', async () => {
    const incomplete = { ...original, row: { ...original.row, truncated: true } }
    const discover = vi.fn()
    const result = await selectRulePredecessors({ current, admitted: [
      incomplete, { ...unrelated, scopeId: 'another' }], vectors: new Map([['revoked', 1], ['unrelated', 1]]), discover })
    expect(result).toEqual({ selected: [], unresolved: [incomplete], direct: 0, screened: 0 })
    expect(discover).not.toHaveBeenCalled()
  })

  it('screens all 426 titles once and maps local nominations even when later groups finish first', async () => {
    const titles = Array.from({ length: 426 }, (_, i) => 'Mögliche Ausnahme '.repeat(7) + i)
    const admitted = titles.map((title, i) => rule(String(i), 'policy-' + i, 'Original ' + i, title))
    const groups: string[][] = []
    let releaseFirst!: () => void
    const first = new Promise<void>(resolve => { releaseFirst = resolve })
    const result = await selectRulePredecessors({ current, admitted, vectors: new Map(), discover: async input => {
      groups.push(input.titles)
      if (groups.length === 1) await first
      else releaseFirst()
      return { considered: input.titles.length, review: [input.titles.length] }
    } })
    expect(groups.flat()).toEqual(titles)
    expect(groups.length).toBeGreaterThan(1)
    expect(groups.every(group => Buffer.byteLength(group.map((t, i) => (i + 1) + '. ' + t).join('\n')) <= 8192)).toBe(true)
    expect(result.screened).toBe(426)
    expect(result.selected).toEqual(groups.map(group => admitted[titles.indexOf(group.at(-1)!)]))
  })

  it('splits only the miscounted group, discarding unverified positions and preserving order', async () => {
    const headings = ['Heading '.repeat(1050).trim(), ...Array.from({ length: 55 }, (_, i) => 'Topic ' + i)]
    const admitted = headings.map((title, i) => rule(String(i), 'topic-' + i, 'Original ' + i, title))
    const sizes: number[] = []
    const result = await selectRulePredecessors({ current, admitted, vectors: new Map(), discover: async ({ titles }) => {
      sizes.push(titles.length)
      return titles.length === 55 ? { considered: 54, review: [2] }
        : { considered: titles.length, review: [titles.length] }
    } })
    expect(sizes.sort((a, b) => a - b)).toEqual([1, 27, 28, 55])
    expect(result.selected).toEqual([admitted[0], admitted[27], admitted[55]])
    expect(result.screened).toBe(56)
  })

  it('never retries a transport failure or turns a miscounted singleton into an empty selection', async () => {
    for (const transport of [false, true]) {
      let first = true
      const discover = vi.fn(async () => {
        if (transport) throw new Error('PROVIDER_DELIVERY_UNKNOWN')
        const considered = first ? 1 : 0
        first = false
        return { considered, review: [] }
      })
      await expect(selectRulePredecessors({ current, admitted: [original, unrelated],
        vectors: new Map(), discover })).rejects.toThrow(transport ? 'PROVIDER_DELIVERY_UNKNOWN' : 'RULE_DISCOVERY_INCOMPLETE')
      expect(discover).toHaveBeenCalledTimes(transport ? 1 : 2)
    }
  })

  it('keeps an oversized title intact and drains running siblings before rejecting a broken group', async () => {
    const long = 'Größe '.repeat(1400).trim()
    const admitted = [rule('long', 'first', 'Office hours.', long), original, unrelated]
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const events: string[] = []
    const task = selectRulePredecessors({ current, admitted, vectors: new Map(), discover: async ({ titles }) => {
      if (titles[0] === long) {
        expect(titles).toEqual([long])
        await gate
        events.push('settled')
        return { considered: 1, review: [1] }
      }
      events.push('invalid')
      return { considered: titles.length, review: [titles.length + 1] }
    } }).finally(() => { events.push('finished') })
    const rejected = expect(task).rejects.toThrow('RULE_DISCOVERY_INCOMPLETE')
    await Promise.resolve()
    release()
    await rejected
    expect(events).toEqual(['invalid', 'settled', 'finished'])
  })

  it.each([-1, 0, 3, 1.5, '2'])('rejects invalid counts without multiplying work %j', async considered => {
    const discover = vi.fn(async () => ({ considered, review: [] }))
    await expect(selectRulePredecessors({ current, admitted: [original, unrelated],
      vectors: new Map(), discover })).rejects.toThrow('RULE_DISCOVERY_INCOMPLETE')
    expect(discover).toHaveBeenCalledTimes(1)
  })

  it.each([null, {}, { considered: 0, review: [] }, { considered: 1, review: [2] },
    { considered: 1, review: [1, 1] }, { considered: 1, review: ['1'] }])(
    'reports incomplete discovery instead of returning empty success for %j', async reply => {
      await expect(selectRulePredecessors({ current, admitted: [original],
        vectors: new Map(), discover: async () => reply })).rejects.toThrow('RULE_DISCOVERY_INCOMPLETE')
    })
})

describe('scope of automatic development rule changes', () => {
  const change = 'Knowledge retrieval now runs via sara-wissen-suche and wissen_hook.py.'
  const old = 'Remove bundled rule delivery in sara-coord-hook.'
  it('does not apply the replacement of one service to an unrelated clause for the same audience', () => {
    expect(identifiesRuleTargets(change, [old])).toBe(false)
    expect(identifiesRuleTargets('Change the hook.', [old])).toBe(false)
    expect(identifiesRuleTargets('Disable sara-web.', ['Enable sara-web and keep sara-coord-hook active.'])).toBe(false)
    expect(identifiesRuleTargets('Disable sara-web and sara-coord-hook.', ['Enable sara-web and sara-coord-hook.'])).toBe(true)
    expect(identifiesRuleTargets(change, ['Keep wissen_hook.py.', old])).toBe(false)
    expect(identifiesRuleTargets('Use sara-coord-hook-new.', [old])).toBe(false)
    expect(identifiesRuleTargets(change + ' See /tmp/sara-coord-hook for examples.', [old])).toBe(false)
  })
  it('can change the named component or an ordinary-language rule without named components', () => {
    expect(identifiesRuleTargets(change + ' This replaces sara-coord-hook.', [old])).toBe(true)
    expect(identifiesRuleTargets('Activate wissen_hook.py.', ['Deactivate wissen_hook.py.'])).toBe(true)
    expect(identifiesRuleTargets('Make the team calendar read-only.', ['Set a per-user calendar permission.'])).toBe(true)
    expect(identifiesRuleTargets('Veröffentlichung ist erlaubt.', ['Ask before publishing.'])).toBe(true)
  })
  it('keeps the operation but omits local working directories from the evidence', () => {
    expect(ruleWording('Use wissen_hook.py via /tmp/claude-0/a/config then /root/example', 'everyone'))
      .toBe('Use wissen_hook.py via then')
  })
})

it('stops a disconnected rule review before the next provider dispatch or effect', async () => {
  const controller = new AbortController()
  const beforeJudge = vi.fn(async () => { controller.abort() })
  const currentRule = { ...current, authority: 'user_explicit' }
  const iterator = reviewPredecessors({
    judge: 'deepseek', original: current.renderedSentence, current: currentRule,
    source: { tenantId: 'tenant', requestedByUserId: 'user', threadId: 'scope',
      runId: 'review', turnId: 'turn', userMessageId: 'event' },
    admitted: [original, unrelated].map(item => ({ ...item, authority: 'user_explicit' })),
    ruleScope: current.scopeId, vectors: new Map(), beforeJudge, signal: controller.signal,
  })
  await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' })
  expect(beforeJudge).toHaveBeenCalledOnce()
  expect((await iterator.next()).done).toBe(true)
})
