import { describe, expect, it, vi } from 'vitest'
import { javaScriptToolError } from '../../../playground/javascriptContract'
import { executePlaygroundJavaScript } from '../../../playground/javascript'
import { requireCodeModeSafetyArguments, workspaceReadArguments } from './sdkSurface'
import { matchReturnedPages } from './returnedPages'
import { hostReadEvidence } from './hostReadEvidence'
import { recoveredProgramView } from '../runtime/recoveredProgramView'

// Keep framework initialization outside the selector and real QuickJS bridge tests.
vi.mock('../tools/executor/capabilityTools', () => ({}))
vi.mock('../tools/registry', () => ({}))

const topic = { domain: 'chat', read_mode: 'topic_search', answer_contract: 'list', question: 'New tools' }
const reports = { domain: 'my_background_work', read_mode: 'reports', answer_contract: 'list' }
const check = (args: unknown) => requireCodeModeSafetyArguments('workspace_read', args, true, ['workspace_read'])

describe('Chat workspace reads at the SDK boundary', () => {
  it('names the mail operation and its two views when the requested view is invalid', () => {
    const mail = (view: string) => requireCodeModeSafetyArguments('mail.latest', { from: 'Alex', view }, true, ['workspace_read'])
    expect(mail('original')).toEqual({ from: 'Alex', view: 'original' })
    expect(() => mail('invalid')).toThrow('SDK_INVALID_MAIL_ARGUMENTS')
    expect(javaScriptToolError(new Error('SDK_INVALID_MAIL_ARGUMENTS')).message).toMatch(/mail.latest.*original.*headers/)
  })
  it('retains the host correction for an uncaught failure without echoing guest data', async () => {
    const run = (source: string) => executePlaygroundJavaScript(source, {
      sdk: true, boundReadResponses: true, tools: ['mail.latest'],
      call(_, args) { return requireCodeModeSafetyArguments('mail.latest', args, true, ['workspace_read']) },
    })
    const invalid = await run('return await sara.mail.latest({from:"Alex",view:"private-input"})')
    expect(invalid).toMatchObject({ incomplete: true, readHints: [expect.stringContaining('view:"original"')] })
    expect(JSON.stringify(invalid)).not.toContain('private-input')
    // The own text of a program never passes as guidance. It leaves apart from it, for the source check of the chat.
    const { failure, ...spoof } = await run('throw new Error("SDK_INVALID_MAIL_ARGUMENTS: private-input")') as { failure: object }
    expect(spoof).not.toHaveProperty('readHints')
    expect(JSON.stringify(spoof)).not.toContain('private-input')
    expect(failure).toEqual({ text: 'SDK_INVALID_MAIL_ARGUMENTS: private-input', name: 'Error', line: 1 })
  })
  it('names the rejected field and both forms, also when the program catches the rejection', async () => {
    const run = await executePlaygroundJavaScript(`
      const [read] = await Promise.allSettled([sara.workspace_read({read:{domain:"current_state",read_mode:"changes_digest",
        answer_contract:"list",date_range:{from:"2026-12-01T00:00:00+01:00",to:"private-input"}}})]);
      return read;
    `, {
      sdk: true, boundReadResponses: true, tools: ['workspace_read'],
      prepareReadArguments: (_, args) => workspaceReadArguments(args),
      call(_, args) { return check(args) },
    }) as { readHints: string[] }
    expect(run.readHints[0]).toContain('date_range.to: received string, expected valid datetime with offset')
    expect(JSON.stringify(run)).not.toContain('private-input')
    // A field name can be source text, too. Name the place and the declared fields of this read only.
    const rejected = (selector: object) => {
      try { check({ read: selector }) } catch (error) { return (error as { correction: string }).correction }
    }
    const unknown = rejected({ ...reports, ['Secret text']: 1, secret_text: 2 })!
    expect(unknown).toMatch(/unknown field in read, allowed: domain, .*date_range/)
    expect(unknown).not.toMatch(/secret/i)
    expect(unknown).not.toContain('board_id')
    expect(rejected({ ...reports, date_range: { ['Secret text']: 1 } })).toContain('unknown field in read.date_range, allowed: from, to')
    const nested = rejected({ domain: 'board', read_mode: 'query_page', answer_contract: 'list', board_filter: { ['Secret text']: { x: 'Secret value' } } })
    expect(nested).toContain('board_filter')
    expect(nested).not.toMatch(/secret/i)
    const page = { items: [], complete: true, nextCursor: null }, read = { call: 1, operation: 'knowledge.search', complete: true,
      nextCursor: null, resumeCursor: null, rows: 0 }
    const view = recoveredProgramView(hostReadEvidence([read], new WeakMap([[read, page]]), run, false), null, undefined, undefined,
      { result: null, incomplete: false, readHints: run.readHints })
    expect(view).toContain('Rejected before a read started: ')
    expect(view).toContain('date_range.to')
  })
  it('accepts a knowledge search and diagnoses current_state against its own contract', () => {
    const knowledge = { domain: 'knowledge', read_mode: 'search', answer_contract: 'list', question: 'climate policy' }
    expect(check({ read: knowledge })).toEqual({ read: knowledge })
    let knowledgeCorrection = ''
    try { check({ read: { ...knowledge, unexpected_test_value: 'do not echo this value' } }) }
    catch (error) { knowledgeCorrection = (error as { correction?: string }).correction ?? '' }
    expect(knowledgeCorrection).toContain('unknown field in read, allowed:')
    expect(knowledgeCorrection).not.toContain('rank_question')
    expect(knowledgeCorrection).not.toContain('unexpected_test_value')
    expect(knowledgeCorrection).not.toContain('do not echo')
    const currentState = { domain: 'current_state', read_mode: 'changes', answer_contract: 'list',
      date_range: { from: '2026-12-01T00:00:00+01:00', to: '2026-12-02T00:00:00+01:00' }, question: 'private value' }
    let correction = ''
    try { check({ read: currentState }) }
    catch (error) { correction = (error as { correction?: string }).correction ?? '' }
    expect(correction).toContain('unknown field in read, allowed:')
    expect(correction).not.toContain('question')
    expect(correction).not.toContain('private value')
    expect(correction).not.toContain('knowledge_cursor')
  })
  it('keeps both Vienna-midnight offsets in first and next-page changes selectors', () => {
    const windows = [
      { from: '2026-03-29T00:00:00+01:00', to: '2026-03-30T00:00:00+02:00' },
      { from: '2026-10-25T00:00:00+02:00', to: '2026-10-26T00:00:00+01:00' },
    ]
    for (const date_range of windows) for (const read_mode of ['changes', 'changes_digest'] as const) {
      const read = { domain: 'current_state', read_mode, answer_contract: 'list', date_range, stores: ['development'] }
      expect(check({ read })).toEqual({ read })
      expect(check({ read, nextCursor: 'broker-position' })).toEqual({ read, nextCursor: 'broker-position' })
      expect(() => check({ read: { ...read, date_range: { from: date_range.from } } })).toThrow('SDK_PROOF_ARGUMENTS_INVALID')
      expect(new Date(date_range.to).getTime() - new Date(date_range.from).getTime()).toBe(
        date_range.from.includes('03-29') ? 23 * 60 * 60 * 1000 : 25 * 60 * 60 * 1000)
    }
  })
  it('uses the same single-read selectors and cursor for the native form and both envelopes', () => {
    for (const selector of [topic, { ...topic, include_archived: true, answer_contract: 'fact' }, reports]) {
      const expected = { read: selector, nextCursor: 'previous' }
      expect(check({ reads: [selector], nextCursor: 'previous' })).toEqual(expected)
      expect(check({ ...selector, nextCursor: 'previous' })).toEqual(expected)
      expect(check(expected)).toEqual(expected)
    }
  })

  it('binds a cursor inside a singleton selector without discarding any other field', () => {
    const read = { domain: 'chat', read_mode: 'transcript', answer_contract: 'fact', record_ref: 'chat_thread:example' }
    for (const nextCursor of ['previous', 'issued-position']) {
      const inner = { ...read, nextCursor }
      expect(check({ read: inner })).toEqual({ read, nextCursor })
      expect(check({ reads: [inner] })).toEqual({ read, nextCursor })
      for (const args of [{ reads: [inner], nextCursor: 'another' }, { read: inner, nextCursor },
        { reads: [inner], tenant_id: 'other' }, { read: { ...inner, user_id: 'other' } },
        { read: { ...inner, nextCursor: '' } }, { read: { ...inner, nextCursor: 22 } }])
        expect(() => check(args)).toThrow('SDK_PROOF_ARGUMENTS_INVALID')
    }
  })

  it('consumes an explicit transcript next request only via the scoped previous cursor', () => {
    const read = { domain: 'chat', read_mode: 'transcript', answer_contract: 'fact', record_ref: 'chat_thread:example', page: 'next' }
    expect(check({ reads: [read] })).toEqual({ read, nextCursor: 'previous' })
    expect(check({ read, nextCursor: 'position' })).toEqual({ read, nextCursor: 'position' })
    const invalid = { read: { ...read, page: 'first' } }
    expect(workspaceReadArguments(invalid)).not.toHaveProperty('nextCursor')
    expect(() => check(invalid)).toThrow('SDK_PROOF_ARGUMENTS_INVALID')
    const { page: _page, ...start } = read
    expect(check({ read: start })).toEqual({ read: start })
  })

  it('preserves one independent position per leaf in a real QuickJS call', async () => {
    const requests: unknown[] = []
    const execution = await executePlaygroundJavaScript(`
      const reads = ${JSON.stringify([topic, reports])};
      const first = await sara.workspace_read({reads:[reads[0]]});
      return await sara.workspace_read({reads:[{...reads[0],nextCursor:first.nextCursor},
        {...reads[1],nextCursor:"previous"}]});
    `, {
      sdk: true, boundReadResponses: true, tools: ['workspace_read'],
      prepareReadArguments: (_, args) => workspaceReadArguments(args),
      call(_, args) {
        requests.push(check(args))
        return requests.length === 1 ? { items: [], complete: false, nextCursor: 'issued' }
          : { items: ['rest'], complete: true, nextCursor: null }
      },
    })
    expect(requests).toEqual([{ read: topic }, { read: topic, nextCursor: 'issued' },
      { read: reports, nextCursor: 'previous' }])
    expect(execution).toMatchObject({ incomplete: false })
  })

  it('keeps strict selectors and rejects ambiguous envelopes and unauthorized operations', () => {
    for (const args of [{ reads: [] }, { reads: [topic], read: reports }, { reads: [{ reads: [topic] }] },
      { reads: [topic], tenant_id: 'other' }, { reads: [{ ...reports, user_id: 'other' }] },
      { reads: [topic, reports], nextCursor: 'previous' }]) {
      expect(() => check(args)).toThrow('SDK_PROOF_ARGUMENTS_INVALID')
    }
    expect(() => requireCodeModeSafetyArguments('workspace_read', { reads: [topic] }, false, []))
      .toThrow('SDK_OPERATION_UNAVAILABLE')
  })

  it('dispatches each batch leaf once with ordered receipts and individual continuation scopes', async () => {
    const pages = [{ items: ['topic'], complete: false, nextCursor: 'more' },
      { items: ['report'], complete: true, nextCursor: null }, { items: ['next'], complete: true, nextCursor: null }]
    const requests: unknown[] = []
    const execution = await executePlaygroundJavaScript(`
      const reads = ${JSON.stringify([topic, reports])};
      const pair = await sara.workspace_read({reads});
      const rest = await sara.workspace_read({read: reads[0], nextCursor: pair[0].value.nextCursor});
      return [...pair, {status: 'fulfilled', value: rest}];
    `, {
      sdk: true, boundReadResponses: true, tools: ['workspace_read'],
      prepareReadArguments: (_, args) => workspaceReadArguments(args),
      async call(_, args) {
        const index = requests.push(check(args)) - 1
        if (!index) await new Promise(resolve => setTimeout(resolve, 5))
        return pages[index]
      },
    }) as { result: unknown; incomplete: boolean; reads: { call: number }[] }
    expect(requests).toEqual([{ read: topic }, { read: reports }, { read: topic, nextCursor: 'more' }])
    expect(execution.incomplete).toBe(false)
    expect(matchReturnedPages(execution.result, execution.reads,
      new WeakMap(execution.reads.map((read, i) => [read, pages[i]])))?.map(match => match.call)).toEqual([1, 2, 3])
  })

  it('preserves the valid page when the other branch is denied, without claiming coverage', async () => {
    const execution = await executePlaygroundJavaScript(`
      return await sara.workspace_read({reads: ${JSON.stringify([topic, reports])}});
    `, {
      sdk: true, boundReadResponses: true, tools: ['workspace_read'],
      call(_, args) {
        const { read } = check(args) as { read: { domain: string } }
        if (read.domain === 'chat') throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
        return { items: ['report'], complete: true }
      },
    })
    expect(execution).toMatchObject({
      incomplete: true,
      result: [{ status: 'rejected', reason: { code: 'SDK_SOURCE_NOT_AUTHORIZED' } },
        { status: 'fulfilled', value: { items: ['report'] } }],
    })
  })
})

it('reads each supplied knowledge reference through the single-read SDK path', async () => {
  const read = { domain: 'knowledge', read_mode: 'detail', answer_contract: 'research' }
  const record_refs = [1, 2, 3].map(n => 'atomic_unit:12345678-0000-4000-8000-00000000000' + n)
  const requests: unknown[] = []
  await executePlaygroundJavaScript('return await sara.workspace_read({read:' + JSON.stringify({ ...read, record_refs }) + '});', {
    sdk: true, boundReadResponses: true, tools: ['workspace_read'],
    prepareReadArguments: (_, args) => workspaceReadArguments(args),
    call(_, args) {
      requests.push(check(args))
      return { items: [], complete: true, nextCursor: null }
    },
  })
  expect(requests).toEqual(record_refs.map(record_ref => ({ read: { ...read, record_ref } })))
})
