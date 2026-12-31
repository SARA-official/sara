import { describe, expect, it } from 'vitest'
import type { ToolBrokerInternalExecution, ToolBrokerInternalExecutionInput } from './InternalCapabilityExecutors'
import { executeWorkspaceReferenceList } from './WorkspaceReadReferences'

const refs = [1, 2, 3].map(id => `email_message:00000000-0000-4000-8000-00000000000${id}`)
const fits = (envelope: ToolBrokerInternalExecution) => Buffer.byteLength(JSON.stringify(envelope)) <= 65_536

function request(
  workspace: NonNullable<ToolBrokerInternalExecutionInput['intent']['workspace']>,
  resultFits?: ToolBrokerInternalExecutionInput['resultFits'],
): ToolBrokerInternalExecutionInput {
  return {
    tenantId: 'owner-tenant',
    requestedBy: 'owner-user',
    traceId: 'test',
    signal: new AbortController().signal,
    intent: { operation: 'read', entity: 'workspace', mode: 'read', result_level: 'preview', workspace },
    resultFits,
  }
}

function detail(recordRefs: string[], resultFits = fits) {
  return request({ domain: 'email', read_mode: 'detail', answer_contract: 'verify', record_refs: recordRefs }, resultFits)
}

function page(ref: string, chars: number): ToolBrokerInternalExecution {
  return {
    status: 'success',
    records: [{ ref, text: 'a'.repeat(chars) }],
    source_refs: [ref],
    limitations: [],
    complete_for_request: true,
    returned_count: 1,
    examined_count: 1,
    omitted_count: 0,
    has_more: false,
    negative_claims_allowed: false,
    effective_query_terms: [],
    dropped_query_terms: [],
    order_by: 'reference',
    candidate_pool_limit: 1,
    continuation: { supported: true, token: `native:${ref}` },
  }
}

describe('executeWorkspaceReferenceList', () => {
  it('returns the longest fitting ordered prefix with whole first pages and the exact remaining reference', async () => {
    const requested = [refs[1]!, refs[0]!, refs[2]!]
    const output = await executeWorkspaceReferenceList(detail(requested), async child => {
      const workspace = child.intent.workspace!
      if (workspace.domain !== 'email' || !workspace.record_ref) throw new Error('Expected the singular email read')
      const leaf = page(workspace.record_ref, 30_000)
      expect(child.resultFits?.(leaf)).toBe(true)
      return leaf
    })

    expect(output.records).toEqual(requested.slice(0, 2).map(ref => ({ ref, page: page(ref, 30_000) })))
    expect(output.source_refs).toEqual(requested.slice(0, 2))
    expect(output).toMatchObject({
      status: 'partial', returned_count: 2, omitted_count: 1, has_more: true, complete_for_request: false,
    })
    expect(output.limitations[1]).toBe(
      `1 of 3 references follow: ${requested[2]}. Read them with another call in the same read mode using exactly these references, or individually with record_ref or thread_ref.`,
    )
    expect(fits(output)).toBe(true)
  })

  it('drops the second and third copy of a mail so that more mails fit', async () => {
    const mail = (ref: string): ToolBrokerInternalExecution => ({ ...page(ref, 0), limitations: ['Note'], read_adapter_meta: { limitations: ['Note'] } as never,
      records: [{ ref, body_preview: 'Paid' + ' \u034f'.repeat(4000), speaker_text: 'Ada: Paid' + ' \u034f'.repeat(4000), segments: [{ text: 'a'.repeat(9_000) }] }] })
    const output = await executeWorkspaceReferenceList(detail(refs), async child => mail((child.intent.workspace as { record_ref: string }).record_ref))
    expect(output).toMatchObject({ returned_count: 3, omitted_count: 0 })
    expect((output.records[0] as { page: ToolBrokerInternalExecution }).page).toMatchObject({ limitations: [], read_adapter_meta: { limitations: ['Note'] }, records: [{ body_preview: 'Paid', speaker_text: 'Ada: Paid' }] })
    expect(JSON.stringify(output)).not.toContain('segments')
  })

  it('preserves the first whole page when even a one-reference envelope exceeds the measurement', async () => {
    const ref = refs[0]!
    const leaf = page(ref, 65_536)
    const output = await executeWorkspaceReferenceList(detail([ref]), async child => {
      expect(child.resultFits?.(leaf)).toBe(false)
      return leaf
    })

    expect(output).toMatchObject({ returned_count: 1, omitted_count: 0, has_more: false })
    expect(output.records).toEqual([{ ref, page: leaf }])
    expect(output.limitations).toHaveLength(1)
  })

  it('includes the follow-up notice when measuring the first thread page', async () => {
    const threadRefs = refs.slice(0, 2).map(ref => ref.replace('email_message:', 'email_thread:'))
    let firstPageNotice: string | undefined
    const input = request({
      domain: 'email', read_mode: 'thread', answer_contract: 'verify', thread_refs: threadRefs,
    }, envelope => {
      if (envelope.returned_count === 1 && envelope.source_refs[0] === threadRefs[0]) {
        firstPageNotice = envelope.limitations[1]
      }
      return fits(envelope)
    })
    const output = await executeWorkspaceReferenceList(input, async child => {
      const workspace = child.intent.workspace!
      if (workspace.domain !== 'email' || !workspace.thread_ref) throw new Error('Expected the singular email thread read')
      const leaf = page(workspace.thread_ref, 65_536)
      const compact = page(workspace.thread_ref, 63_000)
      return child.resultFits!(leaf) ? leaf : compact
    })

    expect(output.records).toEqual([{ ref: threadRefs[0], page: page(threadRefs[0]!, 63_000) }])
    expect(output.omitted_count).toBe(1)
    expect(firstPageNotice).toContain(threadRefs[1]!)
    expect(output.limitations[1]).toBe(firstPageNotice)
    expect(fits(output)).toBe(true)
  })

  it('denies the entire read if a later reference is unreadable', async () => {
    await expect(executeWorkspaceReferenceList(detail(refs), async child => {
      const workspace = child.intent.workspace!
      if (workspace.domain !== 'email' || !workspace.record_ref) throw new Error('Expected the singular email read')
      const leaf = page(workspace.record_ref, 30_000)
      return workspace.record_ref === refs[2] ? { ...leaf, records: [] } : leaf
    })).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' })
  })

  it('states the exact unlisted count if the reference notice alone cannot fit', async () => {
    const ref = refs[0]!
    const requested = [ref, ...Array<string>(80).fill(refs[1]!)]
    const withinBudget = (envelope: ToolBrokerInternalExecution) => Buffer.byteLength(JSON.stringify(envelope)) <= 3_000
    const leaf = page(ref, 1_600)
    const output = await executeWorkspaceReferenceList(detail(requested, withinBudget), async child => {
      const workspace = child.intent.workspace!
      if (workspace.domain !== 'email' || !workspace.record_ref) throw new Error('Expected the singular email read')
      const firstPage = page(workspace.record_ref, 1_600)
      expect(child.resultFits?.(firstPage)).toBe(true)
      return firstPage
    })

    expect(output.records).toEqual([{ ref, page: leaf }])
    expect(output).toMatchObject({ returned_count: 1, omitted_count: 80, has_more: true, complete_for_request: false })
    expect(output.limitations[1]).toContain('80 of 81 references remain unlisted')
    expect(output.limitations[1]).toContain('in smaller groups')
    expect(withinBudget(output)).toBe(true)
  })

  it('keeps the existing full thread envelope when no measurement is supplied', async () => {
    const threadRefs = refs.map(ref => ref.replace('email_message:', 'email_thread:'))
    const output = await executeWorkspaceReferenceList(request({
      domain: 'email', read_mode: 'thread', answer_contract: 'verify', thread_refs: threadRefs,
    }), async child => {
      expect(child.resultFits).toBeUndefined()
      const workspace = child.intent.workspace!
      if (workspace.domain !== 'email' || !workspace.thread_ref) throw new Error('Expected the singular email thread read')
      return page(workspace.thread_ref, 30_000)
    })
    expect(output.records).toEqual(threadRefs.map(ref => ({ ref, page: page(ref, 30_000) })))
    expect(output.limitations).toHaveLength(1)
    expect(output).toMatchObject({ status: 'success', omitted_count: 0, returned_count: 3, complete_for_request: true })
  })
})
