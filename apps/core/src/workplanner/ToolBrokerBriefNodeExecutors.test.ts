import { describe, expect, it, vi } from 'vitest'

import { buildToolBrokerSourceSetAuthorization } from '../toolbroker/ToolBrokerStoredSourceAuthorization'
import type { WorkPlannerNodeExecutionContext } from './EmailRetrievalWorkPlannerNodeExecutor'
import {
  TOOL_BROKER_BRIEF_RESULT_SCHEMA,
  TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
  ToolBrokerBriefFinalPackNodeExecutor,
  ToolBrokerBriefSourceNodeExecutor,
  type ToolBrokerBriefSourceReadResult,
} from './ToolBrokerBriefNodeExecutors'
import { assertSafeWorkPlannerPersistedValue } from './WorkPlannerService'

function context(
  nodeType: WorkPlannerNodeExecutionContext['nodeType'],
  input: Record<string, unknown>,
  dependencyOutputs: WorkPlannerNodeExecutionContext['dependencyOutputs'] = {},
  signal = new AbortController().signal
): WorkPlannerNodeExecutionContext {
  return {
    tenantId: 'tenant-1',
    runId: 'run-1',
    nodeId: 'node-1',
    nodeKey: 'source-one',
    nodeType,
    input,
    dependencyOutputs,
    continuation: null,
    signal,
    isCancellationRequested: vi.fn(async () => false),
  }
}

function result(
  overrides: Partial<ToolBrokerBriefSourceReadResult> = {}
): ToolBrokerBriefSourceReadResult {
  return {
    status: 'success',
    previews: [
      {
        ref: 'record:1',
        entity: 'interaction',
        title: 'A normalized title',
        subtitle: 'A normalized subtitle',
        occurred_at: '2026-07-12T10:00:00.000Z',
        fields: { status: 'open', nested: { forbidden: true } as any },
        evidence_refs: ['evidence:1'],
        raw_payload: { secret: 'must not persist' },
      } as any,
    ],
    evidence_refs: ['evidence:1'],
    coverage: {
      status: 'complete_for_request',
      freshness: 'fresh',
      returned_count: 1,
      has_more: false,
      negative_claims_allowed: true,
      details: { inspected: 1, nested: { forbidden: true } as any },
    },
    limitations: [],
    next_actions: ['Expand record:1'],
    source_scope_facts: emailSourceFacts,
    raw_provider_payload: { secret: 'must not persist' },
    ...overrides,
  } as any
}

const emailSourceAuthorization = buildToolBrokerSourceSetAuthorization({
  emailScopes: [
    {
      owner_user_id: '55555555-5555-4555-8555-555555555555',
      source_account_ids: ['11111111-1111-4111-8111-111111111111'],
      scope_digest: 'a'.repeat(64),
    },
  ],
})

const emailSourceFacts = {
  kind: 'email_scope' as const,
  email_scope: emailSourceAuthorization.email_scopes[0]!,
}

const connectorSourceFacts = {
  kind: 'connector_broker_run' as const,
  broker_run_id: '66666666-6666-4666-8666-666666666666',
  node_key: 'source-one',
  attempt: 1,
}

const commonInput = {
  operation: 'toolbroker_brief_source_read',
  source_key: 'messages',
  required: false,
  subject: { entity: 'company', query: 'Example Industries' },
  max_preview_records: 2,
}

describe('ToolBrokerBriefSourceNodeExecutor', () => {
  it('claims only the exact brief source operation and matching source kind', () => {
    const executor = new ToolBrokerBriefSourceNodeExecutor({ read: vi.fn() }, { read: vi.fn() })
    expect(
      executor.supports('email_retrieval', {
        operation: 'toolbroker_brief_source_read',
        source_kind: 'email_retrieval',
      })
    ).toBe(true)
    expect(
      executor.supports('email_retrieval', {
        operation: 'toolbroker_brief_source_read',
        source_kind: 'semantic_connector_read',
      })
    ).toBe(false)
    expect(executor.supports('email_retrieval', { operation: 'email_retrieval_search' })).toBe(
      false
    )
  })

  it('uses the injected email reader and persists only bounded normalized previews', async () => {
    const emailReader = {
      read: vi.fn(async () =>
        result({
          previews: Array.from({ length: 5 }, (_, index) => ({
            ref: `email_message:${index + 1}`,
            entity: 'email',
            title: `Message ${index + 1}`,
            subtitle: null,
            occurred_at: null,
            fields: { ordinal: index + 1, body: { raw: true } as any },
            evidence_refs: [`email_message:${index + 1}`],
            provider_payload: { forbidden: true },
          })) as any,
        })
      ),
    }
    const connectorReader = { read: vi.fn() }
    const executor = new ToolBrokerBriefSourceNodeExecutor(emailReader, connectorReader as any)

    const execution = await executor.execute(
      context('email_retrieval', {
        ...commonInput,
        source_kind: 'email_retrieval',
        request: { query_terms: ['Example Industries'] },
      })
    )

    expect(emailReader.read).toHaveBeenCalledWith(
      { query_terms: ['Example Industries'] },
      expect.objectContaining({
        tenantId: 'tenant-1',
        subject: { entity: 'company', query: 'Example Industries' },
        maxPreviewRecords: 2,
      })
    )
    expect(connectorReader.read).not.toHaveBeenCalled()
    expect(execution.output).toMatchObject({
      schema: TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
      source_key: 'messages',
      previews: [{ ref: 'email_message:1' }, { ref: 'email_message:2' }],
    })
    expect(JSON.stringify(execution.output)).not.toMatch(/provider_payload|"body"|"raw"/)
    expect(() =>
      assertSafeWorkPlannerPersistedValue(execution.output, 'brief_source.persisted_output')
    ).not.toThrow()
  })

  it('uses the injected semantic reader without provider-specific interpretation', async () => {
    const emailReader = { read: vi.fn() }
    const connectorReader = {
      read: vi.fn(async () => result({ source_scope_facts: connectorSourceFacts })),
    }
    const executor = new ToolBrokerBriefSourceNodeExecutor(emailReader as any, connectorReader)
    const semanticIntent = {
      operation: 'read',
      entity: 'invoice',
      mode: 'latest_n',
      provider: 'runtime-provider',
      count: 2,
      result_level: 'preview',
    }

    await executor.execute(
      context('provider_live_read', {
        ...commonInput,
        source_kind: 'semantic_connector_read',
        semantic_intent: semanticIntent,
      })
    )

    expect(connectorReader.read).toHaveBeenCalledWith(
      semanticIntent,
      expect.objectContaining({ tenantId: 'tenant-1' })
    )
    expect(emailReader.read).not.toHaveBeenCalled()
  })

  it('turns optional source errors into explicit partial coverage', async () => {
    const executor = new ToolBrokerBriefSourceNodeExecutor(
      { read: vi.fn(async () => Promise.reject(new Error('Provider unavailable'))) },
      { read: vi.fn() } as any
    )
    const execution = await executor.execute(
      context('email_retrieval', {
        ...commonInput,
        source_kind: 'email_retrieval',
        request: { query_terms: ['Example Industries'] },
      })
    )

    expect(execution.status).toBe('completed')
    expect(execution.output).toMatchObject({
      status: 'partial',
      coverage: { status: 'unknown', negative_claims_allowed: false },
      limitations: [{ code: 'SOURCE_READ_FAILED', message: 'The source read did not complete.' }],
    })
  })

  it('fails closed when a completed reader omits or mismatches source scope facts', async () => {
    const withoutAuthorization = result() as any
    delete withoutAuthorization.source_scope_facts
    const missing = new ToolBrokerBriefSourceNodeExecutor(
      { read: vi.fn(async () => withoutAuthorization) },
      { read: vi.fn() } as any
    )
    await expect(
      missing.execute(
        context('email_retrieval', {
          ...commonInput,
          required: true,
          source_kind: 'email_retrieval',
          request: {},
        })
      )
    ).rejects.toThrow('source scope facts are missing')

    const mismatched = new ToolBrokerBriefSourceNodeExecutor(
      {
        read: vi.fn(async () => result({ source_scope_facts: connectorSourceFacts })),
      },
      { read: vi.fn() } as any
    )
    await expect(
      mismatched.execute(
        context('email_retrieval', {
          ...commonInput,
          required: true,
          source_kind: 'email_retrieval',
          request: {},
        })
      )
    ).rejects.toThrow('do not match email_retrieval')
  })

  it('fails closed for required source errors and cancellation', async () => {
    const reader = { read: vi.fn(async () => Promise.reject(new Error('Required failure'))) }
    const executor = new ToolBrokerBriefSourceNodeExecutor(reader, { read: vi.fn() } as any)
    await expect(
      executor.execute(
        context('email_retrieval', {
          ...commonInput,
          required: true,
          source_kind: 'email_retrieval',
          request: {},
        })
      )
    ).rejects.toThrow('Required failure')

    const controller = new AbortController()
    controller.abort(new DOMException('Cancelled', 'AbortError'))
    await expect(
      executor.execute(
        context(
          'email_retrieval',
          { ...commonInput, source_kind: 'email_retrieval', request: {} },
          {},
          controller.signal
        )
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('ToolBrokerBriefFinalPackNodeExecutor', () => {
  it('claims only the Tool Broker brief final-pack operation', () => {
    const executor = new ToolBrokerBriefFinalPackNodeExecutor()
    expect(executor.supports('final_pack', { operation: 'toolbroker_brief_final_pack' })).toBe(true)
    expect(executor.supports('final_pack', { operation: 'evidence_dossier_persist' })).toBe(false)
  })

  it('aggregates per-source previews, coverage, limitations, and stable evidence refs', async () => {
    const executor = new ToolBrokerBriefFinalPackNodeExecutor()
    const execution = await executor.execute(
      context(
        'final_pack',
        {
          operation: 'toolbroker_brief_final_pack',
          subject: { entity: 'company', query: 'Example Industries' },
          source_keys: ['messages', 'billing'],
          result_mode: 'summary',
        },
        {
          source_messages: {
            schema: TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
            source_key: 'messages',
            source_kind: 'email_retrieval',
            status: 'success',
            previews: result().previews.map((preview) => ({
              ref: preview.ref,
              entity: preview.entity,
              title: preview.title,
              subtitle: preview.subtitle,
              occurred_at: preview.occurred_at,
              fields: { status: 'open' },
              evidence_refs: preview.evidence_refs,
            })),
            evidence_refs: ['evidence:1'],
            coverage: result().coverage,
            limitations: [],
            next_actions: ['Expand record:1'],
            source_scope_facts: emailSourceFacts,
          },
          source_billing: {
            schema: TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
            source_key: 'billing',
            source_kind: 'semantic_connector_read',
            status: 'partial',
            previews: [],
            evidence_refs: ['evidence:2'],
            coverage: {
              status: 'partial',
              freshness: 'stale',
              returned_count: 0,
              has_more: true,
              negative_claims_allowed: false,
            },
            limitations: [
              { code: 'STALE_SOURCE', severity: 'warning', message: 'Source data is stale.' },
            ],
            next_actions: ['Refresh billing'],
            source_scope_facts: connectorSourceFacts,
          },
        }
      )
    )

    expect(execution.output).toMatchObject({
      schema: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
      status: 'partial',
      subject: { entity: 'company', query: 'Example Industries' },
      evidence_refs: expect.arrayContaining(['evidence:1', 'record:1', 'evidence:2']),
      coverage: {
        source_count: 2,
        negative_claims_allowed: false,
        sources: [
          expect.objectContaining({ source_key: 'messages', freshness: 'fresh' }),
          expect.objectContaining({ source_key: 'billing', freshness: 'stale' }),
        ],
      },
      limitations: [expect.objectContaining({ source_key: 'billing', code: 'STALE_SOURCE' })],
      next_actions: ['Expand record:1', 'Refresh billing'],
      policy: { raw_provider_payloads_persisted: false },
      source_scope_facts: [connectorSourceFacts, emailSourceFacts].sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right))
      ),
    })
    expect(JSON.stringify((execution.output as any).sections)).not.toContain('source_scope_facts')
    expect(JSON.stringify(execution.output)).not.toMatch(/credential_api_key_id|authorization/)
    expect(() =>
      assertSafeWorkPlannerPersistedValue(execution.output, 'brief_final.persisted_output')
    ).not.toThrow()
  })

  it('reports a missing dependency as unknown instead of negative evidence', async () => {
    const executor = new ToolBrokerBriefFinalPackNodeExecutor()
    const execution = await executor.execute(
      context(
        'final_pack',
        {
          operation: 'toolbroker_brief_final_pack',
          subject: { entity: 'company', query: 'Example Industries' },
          source_keys: ['messages', 'missing'],
          source_descriptors: [
            { source_key: 'messages', source_kind: 'email_retrieval' },
            { source_key: 'missing', source_kind: 'email_retrieval' },
          ],
        },
        {
          source_messages: {
            schema: TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
            source_key: 'messages',
            source_kind: 'email_retrieval',
            status: 'needs_more_context',
            previews: [],
            evidence_refs: [],
            coverage: {
              status: 'unknown',
              freshness: 'unknown',
              returned_count: 0,
              has_more: null,
              negative_claims_allowed: false,
            },
            limitations: [],
            next_actions: [],
            source_scope_facts: emailSourceFacts,
          },
        }
      )
    )

    expect(execution.output).toMatchObject({
      status: 'partial',
      sections: [
        expect.objectContaining({ source_key: 'messages', source_kind: 'email_retrieval' }),
        expect.objectContaining({ source_key: 'missing', source_kind: 'email_retrieval' }),
      ],
      coverage: { unknown_source_count: 2, negative_claims_allowed: false },
      limitations: [expect.objectContaining({ code: 'SOURCE_OUTPUT_MISSING' })],
    })
  })

  it('fails closed when every source lacks immutable source scope facts', async () => {
    const executor = new ToolBrokerBriefFinalPackNodeExecutor()
    await expect(
      executor.execute(
        context(
          'final_pack',
          {
            operation: 'toolbroker_brief_final_pack',
            subject: { entity: 'company', query: 'Example Industries' },
            source_keys: ['legacy'],
          },
          {
            source_legacy: {
              schema: TOOL_BROKER_BRIEF_SOURCE_SCHEMA,
              source_key: 'legacy',
              source_kind: 'email_retrieval',
              status: 'success',
              previews: [],
              evidence_refs: [],
              coverage: result().coverage,
              limitations: [],
              next_actions: [],
            },
          }
        )
      )
    ).rejects.toThrow('source scope facts are missing for legacy')
  })
})
