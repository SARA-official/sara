// Exercise the shape that crossed the sandbox boundary during the combined chat.
import { describe, expect, it } from 'vitest'
import { programCoverage, unservedProgram } from './programCoverage'
import { directReadEvidence, workspaceEvidence } from './readEvidence'
import { chatReadOperations, chatReadScope, chatReadSelectors } from './chatReads'

const ok = { result: {}, incomplete: false }
const page = { complete: true, resumeCursor: null, nextCursor: null, rows: 1 }

describe('Chat SDK source contract', () => {
  it('distinguishes a proved empty set from an unavailable read', () => {
    const empty = { ...page, rows: 0 }
    expect(programCoverage(ok, [empty])).toBe(true)
    const timeout = { ...page, complete: false, rows: 0, reason: 'time_limit' }
    expect(unservedProgram({ ...ok, incomplete: true, reads: [{}] }, [timeout])).toBe(true)
    expect(programCoverage(ok, [timeout])).toBe(false)
    const upstream = { ...timeout, rows: null, reason: 'Unstructured provider detail' }
    const issued = new WeakMap<typeof upstream | typeof timeout | typeof empty, unknown>([[upstream, { error_code: 'UPSTREAM_ERROR' }]])
    expect(unservedProgram({ ...ok, incomplete: true, reads: [{}, {}] }, [timeout, upstream], issued)).toBe(true)
    expect(unservedProgram({ ...ok, incomplete: true, reads: [{}, {}] }, [empty, upstream], issued)).toBe(false)
    expect(unservedProgram({ ...ok, incomplete: true, reads: [{}] }, [page, timeout])).toBe(false)
  })
  it('marks guest-caught schema failures as unserved', () => {
    expect(unservedProgram({ result: ['rejected'], incomplete: true, reads: [{}] }, [])).toBe(true)
  })
  it('never promotes an unconsumed page or a failed resume', () => {
    const start = { ...page, complete: false, nextCursor: 'next' }
    expect(programCoverage(ok, [start])).toBe(false)
    expect(programCoverage(ok, [start, { ...page, resumeCursor: 'next', complete: false }])).toBe(false)
    expect(programCoverage(ok, [start, { ...page, resumeCursor: 'next' }])).toBe(true)
  })
  it('binds only server-issued references on a direct read', () => {
    const result = JSON.stringify({result: { records: [{ref:'task:source'}], provenance: { source_refs: ['task:ref'] } }})
    expect(directReadEvidence(result)?.sourceRefs.sort()).toEqual(['task:ref', 'task:source'])
    expect(directReadEvidence(JSON.stringify({error_code:'DENIED'}))).toBeUndefined()
  })
  it('does not expose a rejected page or invalidate an authorized sibling', async () => {
    const host = workspaceEvidence()
    await host.admit({ records: [{ ref: 'task:visible' }] }, 'one', async () => {})
    await expect(host.admit({ records: [{ ref: 'atomic_unit:withheld' }] }, 'two', async () => {
      throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
    })).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
    expect([...host.sourceRefs]).toEqual(['task:visible'])
  })
  it('accepts an explicit request for the original without widening the sender contract', () => {
    const operation = chatReadOperations.find(op => op.name === 'mail.latest')!
    const accepted = operation.schema.parse({ from: 'Alex', include_latest_body: true })
    expect(chatReadSelectors(operation.name, accepted)).toEqual(chatReadSelectors(operation.name, { from: 'Alex' }))
    expect(operation.schema.safeParse({ from: 'Alex', include_latest_body: false }).success).toBe(false)
    expect(operation.schema.safeParse({ from: 'Alex', tenant_id: 'any' }).success).toBe(false)
  })
  it('binds a continuation to search and digest selectors, independent of progress wording', () => {
    const search = { domain: 'knowledge', read_mode: 'search', question: 'New tools', answer_contract: 'research' }
    const dev = { ...search, category: 'dev' }
    const digest = { domain: 'current_state', read_mode: 'changes_digest', stores: ['development'],
      date_range: { from: '2026-12-01', to: '2026-12-23' }, count: 25 }
    for (const selector of [search, dev, digest]) {
      const first = { ...selector, status_message: 'Looking up' }
      const next = { ...selector, status_message: 'Reading further' }
      expect(chatReadScope(first)).toStrictEqual(chatReadScope(next))
      expect(chatReadScope(first)).toStrictEqual(chatReadScope(selector))
      expect(next.status_message).toBe('Reading further')
    }
    expect(chatReadScope(dev)).not.toStrictEqual(chatReadScope(search))
    expect(chatReadScope(dev)).not.toStrictEqual(chatReadScope({ ...dev, question: 'Other tools' }))
    for (const change of [{ stores: ['knowledge'] }, { count: 5 }, { date_range: { ...digest.date_range, to: '2026-12-24' } }]) {
      expect(chatReadScope(digest)).not.toStrictEqual(chatReadScope({ ...digest, ...change }))
    }
  })
  it('keeps dates separate from body requests even across a continuation', () => {
    const operation = chatReadOperations.find(op => op.name === 'mail.latest')!
    const args = { from: 'Alex', view: 'headers', nextCursor: 'previous' }
    const selected = chatReadSelectors(operation.name, operation.schema.parse(args))
    expect(selected).toMatchObject({ participants: [{ name: 'Alex', role: 'sender' }], direction: 'inbound',
      order_by: 'newest_first', count: 1, answer_contract: 'fact' })
    expect(selected).not.toHaveProperty('include_latest_body')
    expect(selected).not.toHaveProperty('nextCursor')
    expect(operation.schema.safeParse({ ...args, include_latest_body: true }).success).toBe(false)
    expect(operation.schema.safeParse({ ...args, tenant_id: 'any' }).success).toBe(false)
  })
  it('turns the sender operation into one authorized request for the original', () => {
    expect(chatReadSelectors('mail.latest', {from:'Alex'})).toMatchObject({
      domain:'email', participants:[{name:'Alex', role:'sender'}], count:1, include_latest_body:true,
      order_by:'newest_first', direction:'inbound',
    })
  })
})
