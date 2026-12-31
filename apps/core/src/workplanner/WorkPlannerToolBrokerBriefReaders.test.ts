import { describe, expect, it, vi } from 'vitest'

import type { EmailRetrievalGatewayResult } from '../services/retrieval/EmailRetrievalGatewayService'
import type { ExecuteToolBrokerReadOutput } from '../toolbroker/ToolBrokerService'
import { toolBrokerRereadNotice } from '../toolbroker/ToolBrokerFreshReplay'
import type { ToolBrokerBriefReaderContext } from './ToolBrokerBriefNodeExecutors'
import {
  WorkPlannerToolBrokerBriefEmailReader,
  WorkPlannerToolBrokerBriefSemanticConnectorReader,
} from './WorkPlannerToolBrokerBriefReaders'

const emailSourceAuthorization = {
  owner_user_id: '55555555-5555-4555-8555-555555555555',
  source_account_ids: ['66666666-6666-4666-8666-666666666666'],
  scope_digest: 'a'.repeat(64),
}

function readerContext(
  overrides: Partial<ToolBrokerBriefReaderContext> = {}
): ToolBrokerBriefReaderContext {
  return {
    tenantId: 'tenant-1',
    requestedBy: '55555555-5555-4555-8555-555555555555',
    runId: 'run-1',
    nodeKey: 'source-billing',
    attempt: 2,
    subject: { entity: 'company', query: 'Example Industries' },
    maxPreviewRecords: 1,
    signal: new AbortController().signal,
    isCancellationRequested: vi.fn(async () => false),
    ...overrides,
  }
}

function emailResult(): EmailRetrievalGatewayResult {
  return {
    schema: 'sara.retrieval-gateway.email.v1',
    status: 'success',
    source_policy: {
      raw_source_inspected: false,
      raw_bodies_included: false,
      raw_headers_included: false,
      file_bytes_accessed: false,
      prepared_signals_preferred: true,
      ranking_scores_are_calibrated_confidence: false,
    },
    retrieval: {
      strategy: 'paged_indexed_sparse_candidate_narrowing',
      query_terms: ['Example Industries'],
      order_by: 'newest_first',
      noise_policy: 'default',
      candidate_offset: 0,
      next_candidate_offset: null,
    },
    candidates: [
      {
        ref: 'email_message:1',
        message_id: 'message-1',
        object_ref: 'object_ref:1',
        thread_ref: 'email_thread:1',
        title: 'Project update',
        direction: 'inbound',
        timestamp: '2026-07-12T09:00:00.000Z',
        sender: { email: 'sender@example.test', name: 'Sender' },
        source: { provider: 'imap', account_email: 'team@example.test' },
        has_attachments: true,
        mailbox: { role: 'business', role_known: true, owned_reply_identity: true },
        signals: {
          noise: {
            level: 'low',
            classification: 'human_message',
            source: 'prepared_signal',
            materialized_current: true,
            reasons: [],
          },
          reply_state: {
            state: 'replied_after_confirmed',
            source: 'prepared_signal',
            negative_claim_allowed: false,
            caveats: [],
          },
          semantic_hint: {
            available: true,
            source: 'prepared_signal',
            semantic_status: 'current',
            relevance_score: 0.8,
            feature_keys: ['project'],
            interpretation_boundary: 'ranking_only',
          },
        },
        score: {
          score_kind: 'ranking_score_uncalibrated',
          sparse_score: 1,
          dense_score: null,
          graph_score: 0,
          trust_score: 1,
          freshness_score: 1,
          mailbox_relevance_score: 1,
          noise_penalty: 0,
          reply_state_score: 1,
          rerank_score: 1,
        },
        evidence_pack: {
          source_refs: ['email_message:1', 'object_ref:1'],
          signal_refs: ['prepared_object_signal:1'],
          limitations: [],
        },
      },
    ],
    coverage: {
      candidate_pool_examined: 1,
      candidate_offset: 0,
      candidate_pool_limit: 24,
      candidate_pool_has_more: false,
      next_candidate_offset: null,
      returned_count: 1,
      excluded_no_ai_usage_count: 0,
      reply_state_filter_excluded_count: 0,
      materialized_noise_signal_count: 1,
      materialized_reply_signal_count: 1,
      materialized_semantic_signal_count: 1,
      configured_mailbox_count: 1,
      mailbox_role_coverage_complete: true,
      negative_claims_allowed: false,
      prepared_email_intelligence: {
        schema: 'sara.email-intelligence.coverage.v1',
        available: true,
        message_count: 1,
        rspamd_scanned_count: 1,
        gate_completed_count: 1,
        semantic_completed_count: 1,
        prepared_signal_count: 3,
        configured_mailbox_count: 1,
        active_owned_reply_identity_count: 1,
        unavailable_reason: null,
      },
    },
    limitations: [],
    recommended_next_actions: [
      { tool: 'email_message_lookup_one', when: 'Exact message detail is required.' },
    ],
  }
}

function connectorResult(): ExecuteToolBrokerReadOutput {
  return {
    broker_run_id: 'broker-1',
    trace_id: 'trace-1',
    capability: {
      id: 'runtime.invoice.latest_n',
      version: '1.0.0',
      adapter_id: 'runtime-adapter',
      adapter_version: '1.0.0',
    },
    result: {
      status: 'partial',
      intent: {
        operation: 'read',
        entity: 'invoice',
        mode: 'latest_n',
        provider: 'runtime-provider',
        count: 1,
        coverage_goal: 'bounded',
        result_level: 'preview',
      },
      records: [
        {
          ref: 'runtime-provider:invoice:1',
          entity: 'invoice',
          title: 'INV-1',
          date: '2026-07-11',
          status: 'open',
          amount: 100,
          fields: { currency: 'EUR', raw_payload: { forbidden: true } },
          body: 'must not persist',
          raw_response: { forbidden: true },
        },
      ],
      coverage: {
        status: 'partial',
        scope: 'requested_window',
        completeness: 'partial',
        requested_count: 1,
        returned_count: 1,
        examined_count: 10,
        normalized_count: 1,
        omitted_count: 9,
        provider_page: 1,
        provider_page_size: 10,
        semantic_sort: { field: 'date', direction: 'desc' },
        provider_sort: { field: 'date', direction: 'desc', expression: 'date DESC' },
        has_more: true,
        negative_claims_allowed: false,
      },
      freshness: {
        source_mode: 'live',
        status: 'fresh',
        fetched_at: '2026-07-12T09:00:00.000Z',
        source_updated_at: null,
      },
      provenance: {
        provider: 'runtime-provider',
        connection_ref: 'uconnector_connection:1',
        resource: 'invoices',
        operation: 'GET /invoices',
        request_ref: null,
        adapter: { id: 'runtime-adapter', version: '1.0.0' },
        source_refs: ['uconnector_record:1'],
      },
      trust: {
        tier: 'connected_provider',
        data_classification: 'untrusted_observation',
        prompt_authority: false,
        tool_control_authority: false,
      },
      warnings: [{ code: 'PARTIAL_RESULT', message: 'More records are available.' }],
    },
    suggested_sources: [],
  }
}

describe('WorkPlanner Tool Broker brief readers', () => {
  it('uses metadata-first email retrieval and preserves explicit non-negative coverage', async () => {
    const gateway = {
      captureMailboxSourceAuthorization: vi.fn(async () => emailSourceAuthorization),
      search: vi.fn(async () => emailResult()),
    }
    const reader = new WorkPlannerToolBrokerBriefEmailReader(gateway)

    const result = await reader.read(
      {
        query_terms: ['Example Industries'],
        direction: 'inbound',
        order_by: 'newest_first',
      },
      readerContext()
    )

    expect(gateway.search).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        queryTerms: ['Example Industries'],
        sourceAuthorization: emailSourceAuthorization,
        candidateLimit: 24,
        resultLimit: 1,
      })
    )
    expect(result).toMatchObject({
      status: 'success',
      previews: [{ ref: 'email_message:1', title: 'Project update' }],
      coverage: {
        status: 'complete_for_request',
        freshness: 'unknown',
        negative_claims_allowed: false,
      },
      source_scope_facts: {
        kind: 'email_scope',
        email_scope: emailSourceAuthorization,
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/raw_body|raw_payload|raw_response|file_bytes/)
    expect(JSON.stringify(result)).not.toContain('source_authorization')
  })

  it('passes requestedBy, cancellation, and a bounded semantic intent to ToolBrokerService', async () => {
    const connectorOutput = connectorResult()
    connectorOutput.fresh_reexecution = toolBrokerRereadNotice('2026-07-12T09:01:00.000Z')
    const broker = { read: vi.fn(async () => connectorOutput) }
    const reader = new WorkPlannerToolBrokerBriefSemanticConnectorReader(broker)
    const context = readerContext()

    const result = await reader.read(
      {
        operation: 'read',
        entity: 'invoice',
        mode: 'latest_n',
        provider: 'runtime-provider',
        count: 50,
        result_level: 'full',
      },
      context
    )

    expect(broker.read).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        requestedBy: '55555555-5555-4555-8555-555555555555',
        idempotencyKey: 'toolbroker-brief:run-1:source-billing:attempt:2',
        surface: 'worker',
        serverRunLineage: { kind: 'workplanner_run', runId: 'run-1' },
        intent: expect.objectContaining({
          operation: 'read',
          count: 1,
          coverage_goal: 'bounded',
          result_level: 'preview',
        }),
        shouldCancel: context.isCancellationRequested,
        signal: context.signal,
      })
    )
    expect(result).toMatchObject({
      status: 'partial',
      previews: [{ ref: 'runtime-provider:invoice:1', title: 'INV-1' }],
      coverage: { status: 'partial', has_more: true, negative_claims_allowed: false },
      limitations: expect.arrayContaining([
        expect.objectContaining({
          code: 'SOURCE_FRESH_REEXECUTION',
          severity: 'info',
          message: 'Re-read at 2026-07-12T09:01:00.000Z, stored result not reused.',
        }),
      ]),
      source_scope_facts: {
        kind: 'connector_broker_run',
        broker_run_id: 'broker-1',
        node_key: 'source-billing',
        attempt: 2,
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/raw_payload|raw_response|must not persist/)
    expect(JSON.stringify(result)).not.toMatch(/source_authorization|credential_api_key_id/)
  })

  it('does not start a reader after cancellation', async () => {
    const controller = new AbortController()
    controller.abort(new DOMException('Cancelled', 'AbortError'))
    const gateway = {
      captureMailboxSourceAuthorization: vi.fn(async () => emailSourceAuthorization),
      search: vi.fn(async () => emailResult()),
    }
    const reader = new WorkPlannerToolBrokerBriefEmailReader(gateway)

    await expect(
      reader.read(
        { query_terms: ['Example Industries'] },
        readerContext({ signal: controller.signal })
      )
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(gateway.captureMailboxSourceAuthorization).not.toHaveBeenCalled()
    expect(gateway.search).not.toHaveBeenCalled()
  })

  // Review of #1292: the brief email source reads the requester's own mailboxes; the model's
  // source_account_ids are handed to the gateway, which intersects them with the owned set.
  it("scopes the brief email source to the requester's mailboxes", async () => {
    const gateway = {
      captureMailboxSourceAuthorization: vi.fn(async () => emailSourceAuthorization),
      search: vi.fn(async () => emailResult()),
    }
    await new WorkPlannerToolBrokerBriefEmailReader(gateway).read(
      {
        query_terms: ['Example Industries'],
        source_account_ids: ['66666666-6666-4666-8666-666666666666'],
      },
      readerContext()
    )
    expect(gateway.search).toHaveBeenCalledWith(
      expect.objectContaining({
        mailboxScope: { kind: 'owner', userId: '55555555-5555-4555-8555-555555555555' },
        sourceAccountIds: ['66666666-6666-4666-8666-666666666666'],
      })
    )
    expect(gateway.captureMailboxSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      mailboxOwnerUserId: '55555555-5555-4555-8555-555555555555',
      sourceAccountIds: ['66666666-6666-4666-8666-666666666666'],
    })
  })

  it.each([undefined, null, '', 'not-a-user'])(
    'refuses the brief email source for requestedBy=%s without reading',
    async (requestedBy) => {
      const gateway = {
        captureMailboxSourceAuthorization: vi.fn(async () => emailSourceAuthorization),
        search: vi.fn(async () => emailResult()),
      }
      await expect(
        new WorkPlannerToolBrokerBriefEmailReader(gateway).read(
          { query_terms: ['Example Industries'] },
          readerContext({ requestedBy: requestedBy as any })
        )
      ).rejects.toMatchObject({ name: 'EmailMailboxScopeError' })
      expect(gateway.captureMailboxSourceAuthorization).not.toHaveBeenCalled()
      expect(gateway.search).not.toHaveBeenCalled()
    }
  )
})
