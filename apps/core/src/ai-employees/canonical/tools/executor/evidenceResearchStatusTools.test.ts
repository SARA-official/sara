import { afterEach, describe, expect, it, vi } from 'vitest'
import { EvidenceResearchRunService } from '../../../../services/EvidenceResearchRunService'
import { canonicalAgentToolSchemas } from '../schemas'
import { executeCanonicalAgentEvidenceResearchTool } from './evidenceResearchTools'

function builder(result: unknown, many = false) {
  const chain: Record<string, any> = {}
  const filters: Array<[string, string, unknown]> = []
  for (const method of ['select', 'selectAll', 'orderBy', 'limit']) {
    chain[method] = () => chain
  }
  chain.where = (column: string, operator: string, value: unknown) => {
    filters.push([column, operator, value])
    return chain
  }
  // A row filtered by owner is returned only to that owner, as the database would.
  chain.executeTakeFirst = async () => {
    const owner = filters.find(([column]) => column === 'user_id')
    const row = result as { user_id?: string } | null
    return owner && row && owner[2] !== row.user_id ? undefined : result
  }
  chain.execute = async () => (many ? result : [])
  return chain
}

describe('evidence_research_status_read', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('requires run and source identity for a full tuple and preserves opaque pin values exactly', () => {
    const schema = canonicalAgentToolSchemas.evidence_research_status_read
    const fullTuple = {
      run_id: '11111111-1111-4111-8111-111111111111',
      source_ref: 'email_message:source-1',
      source_revision: ' revision:with:spaces ',
      source_content_hash: ' hash-with-padding ',
      source_scope: ' scope:opaque value ',
    }

    expect(
      schema.safeParse({
        source_revision: fullTuple.source_revision,
        source_content_hash: fullTuple.source_content_hash,
        source_scope: fullTuple.source_scope,
      }).success
    ).toBe(false)
    expect(
      schema.safeParse({
        ...fullTuple,
        run_id: undefined,
      }).success
    ).toBe(false)
    expect(schema.parse(fullTuple)).toEqual(fullTuple)
  })

  it('returns compact persisted coverage without starting another research run', async () => {
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      thread_id: '22222222-2222-4222-8222-222222222222',
      user_id: 'user-a',
      mode: 'deep',
      question: 'Inspect the prior research run.',
      status: 'completed_with_warnings',
      status_message: 'Partial coverage.',
      progress_key: 'completed',
      progress_label: 'Completed',
      sources_json: [
        {
          ref: 'email_message:source-1',
          revision: '2026-07-11T08:00:00.000Z',
          content_hash: 'a'.repeat(64),
          source_scope: 'email_message:source-1:provider:account:object',
          backing_state: 'complete',
        },
        {
          ref: 'email_message:source-2',
          revision: '2026-07-11T08:00:00.000Z',
          content_hash: null,
          source_scope: 'email_message:source-2:provider:account:object',
          backing_state: 'unavailable',
        },
      ],
      result_json: { evidence_refs: ['email_message:source-1'] },
      search_diagnostics_json: { candidate_pool_examined: 324, candidate_pool_has_more: true },
      caps_json: { max_messages: 500 },
      started_at: new Date('2026-07-11T08:00:00.000Z'),
      completed_at: new Date('2026-07-11T08:01:00.000Z'),
      cancelled_at: null,
      created_at: new Date('2026-07-11T08:00:00.000Z'),
      updated_at: new Date('2026-07-11T08:01:00.000Z'),
    }
    const events = [
      {
        event_type: 'completed',
        progress_key: 'completed',
        label: 'Completed',
        status: 'completed_with_warnings',
        detail: null,
        created_at: new Date('2026-07-11T08:01:00.000Z'),
      },
    ]
    const db = {
      selectFrom: (table: string) =>
        table === 'evidence_research_run' ? builder(run) : builder(events, true),
    }

    const raw = await executeCanonicalAgentEvidenceResearchTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        userId: 'user-a',
        toolName: 'evidence_research_status_read' as any,
        payload: {},
        runtime: {
          sessionId: 'session-1',
          runId: 'run-1',
          chatThreadId: run.thread_id,
        },
      },
      db: db as any,
      parsed: { data: {} },
    })

    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!)).toMatchObject({
      schema: 'sara.evidence-research-status.v1',
      run: { id: run.id, source_count: 2 },
      citation_source_refs: ['email_message:source-1'],
      citation_source_ref_count: 1,
      citation_source_refs_are_subset: true,
      source_ref_index: [
        ['email_message:source-1', 'reopenable'],
        ['email_message:source-2', 'unavailable', 'SOURCE_CONTENT_HASH_UNAVAILABLE'],
      ],
      coverage: { candidate_pool_examined: 324, candidate_pool_has_more: true },
      applied_limits: { max_messages: 500 },
    })
  })

  it('returns one exact original source pin before refreshing the run projection', async () => {
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      user_id: 'user-a',
      sources_json: [
        {
          ref: 'email_message:source-1',
          revision: '2026-07-11T08:00:00.000Z',
          content_hash: 'a'.repeat(64),
          source_scope: 'email_message:source-1:provider:account:object',
          backing_state: 'complete',
        },
      ],
    }
    const getRun = vi.spyOn(EvidenceResearchRunService.prototype, 'getRun')
    const db = {
      selectFrom: () => builder(run),
    }

    const raw = await executeCanonicalAgentEvidenceResearchTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        userId: 'user-a',
        toolName: 'evidence_research_status_read' as any,
        payload: { run_id: run.id, source_ref: 'email_message:source-1' },
      },
      db: db as any,
      parsed: { data: { run_id: run.id, source_ref: 'email_message:source-1' } },
    })

    expect(JSON.parse(raw!)).toMatchObject({
      schema: 'sara.evidence-research-status.v1',
      run: { id: run.id },
      source_pin: {
        status: 'reopenable',
        ref: 'email_message:source-1',
        revision: '2026-07-11T08:00:00.000Z',
        content_hash: 'a'.repeat(64),
        source_scope: 'email_message:source-1:provider:account:object',
      },
    })
    expect(getRun).not.toHaveBeenCalled()
  })

  it('keeps the complete 324-reference source index under the existing status result budget', async () => {
    const sources = Array.from({ length: 324 }, (_, index) => ({
      ref: `email_message:${String(index + 1).padStart(36, '0')}`,
      revision: '2026-07-11T08:00:00.000Z',
      content_hash: index === 0 ? null : 'a'.repeat(64),
      source_scope: `email_message:${String(index + 1).padStart(36, '0')}:provider:account:object`,
      backing_state: index === 0 ? 'unavailable' : 'complete',
    }))
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      thread_id: '22222222-2222-4222-8222-222222222222',
      user_id: 'user-a',
      status: 'completed',
      sources_json: sources,
      result_json: { evidence_refs: [sources[0]!.ref] },
      search_diagnostics_json: {},
      caps_json: {},
      created_at: new Date('2026-07-11T08:00:00.000Z'),
      updated_at: new Date('2026-07-11T08:01:00.000Z'),
    }
    const db = {
      selectFrom: (table: string) => builder(table === 'evidence_research_run' ? run : [], true),
    }
    const raw = await executeCanonicalAgentEvidenceResearchTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        userId: 'user-a',
        toolName: 'evidence_research_status_read' as any,
        payload: { run_id: run.id },
      },
      db: db as any,
      parsed: { data: { run_id: run.id } },
    })
    const result = JSON.parse(raw!)

    expect(result.source_ref_index).toHaveLength(324)
    expect(result.source_ref_index[0]).toEqual([
      sources[0]!.ref,
      'unavailable',
      'SOURCE_CONTENT_HASH_UNAVAILABLE',
    ])
    expect(result.source_ref_index[323][0]).toBe(sources[323]!.ref)
    expect(Buffer.byteLength(raw!, 'utf8')).toBeLessThan(32_768)
  })

  it('paginates the complete source index by the existing result-byte budget without dropping refs', async () => {
    const sources = Array.from({ length: 324 }, (_, index) => {
      const ref = `email_message:${index}:${'x'.repeat(180)}`
      return {
        ref,
        revision: '2026-07-11T08:00:00.000Z',
        content_hash: 'a'.repeat(64),
        source_scope: `email_message:${index}:${'s'.repeat(190)}`,
        backing_state: 'complete',
      }
    })
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      thread_id: '22222222-2222-4222-8222-222222222222',
      user_id: 'user-a',
      status: 'completed',
      sources_json: sources,
      result_json: { evidence_refs: [sources[0]!.ref] },
      search_diagnostics_json: {},
      caps_json: {},
      created_at: new Date('2026-07-11T08:00:00.000Z'),
      updated_at: new Date('2026-07-11T08:01:00.000Z'),
    }
    const db = {
      selectFrom: (table: string) => builder(table === 'evidence_research_run' ? run : [], true),
    }
    const read = async (sourceCursor?: string) => {
      const payload = { run_id: run.id, ...(sourceCursor ? { source_cursor: sourceCursor } : {}) }
      const raw = await executeCanonicalAgentEvidenceResearchTool({
        input: {
          tenantId: 'tenant-1',
          agentId: 'agent-1',
          userId: 'user-a',
          toolName: 'evidence_research_status_read' as any,
          payload,
        },
        db: db as any,
        parsed: { data: payload },
      })
      expect(Buffer.byteLength(raw!, 'utf8')).toBeLessThanOrEqual(32_768)
      return JSON.parse(raw!)
    }

    const first = await read()
    const pages = [first]
    while (pages.at(-1)?.source_index_continuation) {
      expect(pages.length).toBeLessThanOrEqual(sources.length)
      pages.push(await read(pages.at(-1)!.source_index_continuation))
    }
    const entries = pages.flatMap((page) => page.source_ref_index)

    expect(pages.length).toBeGreaterThan(1)
    expect(entries).toHaveLength(324)
    expect(entries.map((entry) => entry[0])).toEqual(sources.map((source) => source.ref))
    expect(new Set(entries.map((entry) => entry[0])).size).toBe(324)
  })

  it('reopens the exact full pin through the same status tool before projection refresh', async () => {
    const pin = {
      ref: 'email_message:source-1',
      revision: '2026-07-11T08:00:00.000Z',
      content_hash: 'a'.repeat(64),
      source_scope: 'email_message:source-1:provider:account:object',
      backing_state: 'complete',
    }
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      user_id: 'user-a',
      sources_json: [pin],
    }
    const reopened = vi
      .spyOn(EvidenceResearchRunService.prototype, 'reopenPersistedEvidence')
      .mockResolvedValue({
        bytes: new TextEncoder().encode('original source text'),
        revision: pin.revision,
        sourceScope: pin.source_scope,
        complete: true,
        limitations: [],
        backing: 're-read-verified',
      } as any)
    const getRun = vi.spyOn(EvidenceResearchRunService.prototype, 'getRun')
    const db = { selectFrom: () => builder(run) }
    const payload = {
      run_id: run.id,
      source_ref: pin.ref,
      source_revision: pin.revision,
      source_content_hash: pin.content_hash,
      source_scope: pin.source_scope,
    }

    const raw = await executeCanonicalAgentEvidenceResearchTool({
      input: {
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        userId: 'user-a',
        toolName: 'evidence_research_status_read' as any,
        payload,
      },
      db: db as any,
      parsed: { data: payload },
    })

    expect(reopened).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      actorId: 'user-a',
      runId: run.id,
      refId: pin.ref,
      revision: pin.revision,
      expectedPin: { contentHash: pin.content_hash, sourceScope: pin.source_scope },
    })
    expect(JSON.parse(raw!)).toMatchObject({
      source_reopen: {
        status: 'available',
        ref: pin.ref,
        revision: pin.revision,
        content_hash: pin.content_hash,
        source_scope: pin.source_scope,
        content: 'original source text',
      },
    })
    expect(getRun).not.toHaveBeenCalled()
  })

  // ProjectMem #1293: a run's status carries findings from its requester's own mailboxes.
  it('shows a run only to the user who requested it', async () => {
    const run = { id: '11111111-1111-4111-8111-111111111111', user_id: 'user-a' }
    const tables: string[] = []
    const db = {
      selectFrom: (table: string) => {
        tables.push(table)
        return builder(
          table === 'evidence_research_run' ? run : [],
          table !== 'evidence_research_run'
        )
      },
    }
    const call = (userId: string | null) =>
      executeCanonicalAgentEvidenceResearchTool({
        input: {
          tenantId: 'tenant-1',
          agentId: 'agent-1',
          userId,
          toolName: 'evidence_research_status_read' as any,
          payload: { run_id: run.id },
        },
        db: db as any,
        parsed: { data: { run_id: run.id } },
      })

    const foreign = JSON.parse((await call('user-b'))!)
    expect(foreign.error_code).toBe('NOT_FOUND')
    // Only the ownership probe ran; the run itself was never loaded or re-projected.
    expect(tables).toEqual(['evidence_research_run'])

    tables.length = 0
    const anonymous = JSON.parse((await call(null))!)
    expect(anonymous.error_code).toBe('POLICY_DENIED')
    expect(tables).toEqual([])
  })
})
