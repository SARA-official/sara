import { beforeEach, describe, expect, it, vi } from 'vitest'

const atomicContextRolloutProbe = vi.hoisted(() => ({
  rejectWith: null as Error | null,
}))

vi.mock('../../../services/MailIdentityService', () => ({
  loadMailSourceIdentities: vi.fn(async () => []),
}))

vi.mock('../../../services/atomic-units/AtomicUnitProductionRollout', () => ({
  createAtomicUnitProductionRollout: () => ({
    isExecutionAllowed: async () => false,
    getEffectiveRollout: async (key: {
      tenant_id: string
      capability_id: string
      capability_version: string
    }) => {
      if (atomicContextRolloutProbe.rejectWith) throw atomicContextRolloutProbe.rejectWith
      return {
        schema: 'sara.atomic-unit-effective-rollout.v1',
        ...key,
        stage: 'disabled',
        enabled: false,
        shadow_evaluation_enabled: false,
        fixture_evaluation_enabled: false,
        materialization_enabled: false,
        consumer_read_enabled: false,
        fallback_allowed: false,
        emergency_disabled: false,
        decision_id: null,
        decision_revision: null,
        scorecard_id: null,
        scorecard_input_hash: null,
        state: 'decision_missing',
        reason: 'No exact rollout decision exists for this test tenant.',
      }
    },
  }),
}))

import {
  describePublicWebSearchProbe,
  loadCanonicalAgentChatContext,
} from '../../../ai-employees/canonical/sources/chat/context'
import { renderCanonicalAgentChatPrompt } from '../../../ai-employees/canonical/sources/chat/prompt'

const tenantId = '00000000-0000-4000-8000-000000000001'
const threadId = '00000000-0000-4000-8000-000000000101'
const sessionId = '00000000-0000-4000-8000-000000000301'
const disabledRunId = '00000000-0000-4000-8000-000000000401'
const enabledRunId = '00000000-0000-4000-8000-000000000402'

const FAILED_UCONNECTOR_CONNECTIONS_BLOCK = [
  '<uconnector_connections>',
  '  <load_status>failed</load_status>',
  '  <load_failure_reason>load_failed</load_failure_reason>',
  '  <load_failure_notice>This connection-summary inventory could not be loaded; this block cannot establish whether connections exist. Do not infer that no connections exist. If the answer depends on this inventory, tell the user it could not be loaded.</load_failure_notice>',
  '</uconnector_connections>',
].join('\n')

const EMPTY_UCONNECTOR_CONNECTIONS_BLOCK = [
  '<uconnector_connections>',
  '  <no_uconnector_connections />',
  '</uconnector_connections>',
].join('\n')

function renderedUconnectorConnectionsBlock(prompt: string): string | null {
  return prompt.match(/<uconnector_connections>[\s\S]*?<\/uconnector_connections>/)?.[0] ?? null
}

class FakeQuery {
  private filters: Array<{ column: string; op: string; value: unknown }> = []
  private limitCount: number | null = null
  private selectedColumns: string[] | null = null

  constructor(
    private rows: Array<Record<string, any>>,
    private readonly executionError: Error | null = null,
    private readonly joinedRowsByTable: Record<string, Array<Record<string, any>>> = {},
    private readonly sourceTable: string | null = null
  ) {
    const alias = this.tableAlias(sourceTable)
    if (alias) {
      this.rows = rows.map((row) => ({
        ...row,
        ...Object.fromEntries(
          Object.entries(row).map(([column, value]) => [`${alias}.${column}`, value])
        ),
      }))
    }
  }

  private tableAlias(table: string | null): string | null {
    return table?.match(/\s+as\s+(\w+)$/i)?.[1] ?? null
  }

  select(columns?: string[] | string) {
    if (typeof columns === 'string') this.selectedColumns = [columns]
    else if (Array.isArray(columns)) this.selectedColumns = columns
    return this
  }

  selectAll() {
    return this
  }

  leftJoin() {
    return this
  }

  innerJoin(table: string, leftReference: string, rightReference: string) {
    const alias = this.tableAlias(table) ?? table
    const joinedRows = this.joinedRowsByTable[table] ?? []
    const valueAt = (row: Record<string, any>, reference: string) => {
      if (reference in row) return row[reference]
      return row[reference.split('.').pop() ?? reference]
    }
    this.rows = this.rows.flatMap((row) =>
      joinedRows
        .filter((joinedRow) => valueAt(joinedRow, leftReference) === valueAt(row, rightReference))
        .map((joinedRow) => ({
          ...row,
          ...Object.fromEntries(
            Object.entries(joinedRow).map(([column, value]) => [`${alias}.${column}`, value])
          ),
        }))
    )
    return this
  }

  where(column: string | ((...args: unknown[]) => unknown), op?: string, value?: unknown) {
    if (typeof column === 'string' && op) {
      this.filters.push({ column, op, value })
    }
    return this
  }

  groupBy() {
    return this
  }

  orderBy() {
    return this
  }

  limit(count: number) {
    this.limitCount = count
    return this
  }

  async execute() {
    if (this.executionError) throw this.executionError
    let rows = this.rows.filter((row) =>
      this.filters.every((filter) => {
        const actual =
          filter.column in row
            ? row[filter.column]
            : row[filter.column.split('.').pop() ?? filter.column]
        if (filter.op === '=') return actual === filter.value
        if (filter.op === '>') {
          if (actual instanceof Date && filter.value instanceof Date) {
            return actual.getTime() > filter.value.getTime()
          }
          if (typeof actual === 'number' && typeof filter.value === 'number') {
            return actual > filter.value
          }
          if (typeof actual === 'string' && typeof filter.value === 'string') {
            return actual > filter.value
          }
          return false
        }
        if (filter.op === 'in' && Array.isArray(filter.value)) {
          return filter.value.includes(actual)
        }
        return true
      })
    )
    rows = [...rows].sort((left, right) => {
      const leftDate = left.created_at instanceof Date ? left.created_at.getTime() : 0
      const rightDate = right.created_at instanceof Date ? right.created_at.getTime() : 0
      if (leftDate !== rightDate) return leftDate - rightDate
      return Number(left.step_index ?? 0) - Number(right.step_index ?? 0)
    })
    rows = this.limitCount === null ? rows : rows.slice(0, this.limitCount)
    if (!this.selectedColumns) return rows
    return rows.map((row) =>
      Object.fromEntries(
        this.selectedColumns!.map((selection) => {
          const [reference, alias] = selection.split(/\s+as\s+/i)
          const column = alias ?? reference.split('.').pop() ?? reference
          const value =
            reference in row ? row[reference] : row[reference.split('.').pop() ?? reference]
          return [column, value]
        })
      )
    )
  }

  async executeTakeFirst() {
    const rows = await this.execute()
    return rows[0]
  }
}

function buildDb(
  options: {
    uconnectorLoadError?: Error
  } = {}
) {
  const messages = [
    {
      id: '00000000-0000-4000-8000-000000000201',
      thread_id: threadId,
      role: 'user',
      content: 'Keep old enabled user request',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      ai_context_enabled: true,
      created_at: new Date('2026-07-09T09:01:00.000Z'),
    },
    {
      id: '00000000-0000-4000-8000-000000000202',
      thread_id: threadId,
      role: 'user',
      content: 'Omit old disabled user request',
      reasoning_content: null,
      used_snippets: [
        {
          type: 'chat_uploads',
          uploaded_assets: [
            {
              asset_id: 'asset-disabled-upload',
              filename: 'disabled-upload.pdf',
            },
          ],
        },
      ],
      sources: [],
      ai_context_enabled: false,
      created_at: new Date('2026-07-09T09:02:00.000Z'),
    },
    {
      id: '00000000-0000-4000-8000-000000000203',
      thread_id: threadId,
      role: 'assistant',
      content: 'Omit disabled assistant answer',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      agent_session_run_id: disabledRunId,
      ai_context_enabled: false,
      created_at: new Date('2026-07-09T09:03:00.000Z'),
    },
    {
      id: '00000000-0000-4000-8000-000000000204',
      thread_id: threadId,
      role: 'assistant',
      content: 'Keep enabled assistant answer',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      agent_session_run_id: enabledRunId,
      ai_context_enabled: true,
      created_at: new Date('2026-07-09T09:04:00.000Z'),
    },
    {
      id: '00000000-0000-4000-8000-000000000205',
      thread_id: threadId,
      role: 'user',
      content: 'Latest new user request must stay in context',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      ai_context_enabled: false,
      created_at: new Date('2026-07-09T09:05:00.000Z'),
    },
  ]

  const rowsByTable: Record<string, Array<Record<string, any>>> = {
    chat_threads: [
      {
        id: threadId,
        tenant_id: tenantId,
        context_type: 'none',
        context_id: null,
        detected_entities: [],
        hat_id: null,
        assigned_agent_id: null,
        agent_loop_version: 'canonical',
        last_agent_session_id: sessionId,
        last_agent_run_id: enabledRunId,
        last_processed_user_message_id: messages[0].id,
        agent_status: 'idle',
        agent_status_updated_at: null,
        current_mode: 'standard',
        title: 'Context exclusion test',
        is_archived: false,
        created_at: new Date('2026-07-09T09:00:00.000Z'),
        updated_at: new Date('2026-07-09T09:06:00.000Z'),
      },
    ],
    chat_messages: messages,
    'agent_session as session': [
      {
        id: sessionId,
        tenant_id: tenantId,
        session_type: 'chat',
        source_entity_type: 'chat_thread',
        source_entity_id: threadId,
        agent_id: null,
        agent_loop_version: 'canonical',
        status: 'active',
        decision_state: null,
        awaiting_input: false,
        active_run_id: null,
        lock_status: 'idle',
        session_version: 1,
        created_at: new Date('2026-07-09T09:00:00.000Z'),
        updated_at: new Date('2026-07-09T09:06:00.000Z'),
      },
    ],
    'agent_session_run as run': [],
    'agent_session_ask as ask': [],
    'agent_session_context_block as block': [],
    'agent_session_step as step': [
      {
        id: '00000000-0000-4000-8000-000000000501',
        session_id: sessionId,
        run_id: disabledRunId,
        tenant_id: tenantId,
        step_index: 1,
        tool_call_id: 'disabled-call',
        tool_key: 'email_lookup',
        handler_kind: 'tool',
        input_json: { q: 'disabled' },
        normalized_input_json: { q: 'disabled' },
        result_json: { tool_result: 'Omit disabled assistant tool result' },
        result_status: 'success',
        latency_ms: null,
        action_log_id: null,
        error_json: null,
        token_usage_input: null,
        token_usage_output: null,
        created_at: new Date('2026-07-09T09:03:30.000Z'),
      },
      {
        id: '00000000-0000-4000-8000-000000000502',
        session_id: sessionId,
        run_id: enabledRunId,
        tenant_id: tenantId,
        step_index: 2,
        tool_call_id: 'enabled-call',
        tool_key: 'calendar_lookup',
        handler_kind: 'tool',
        input_json: { q: 'enabled' },
        normalized_input_json: { q: 'enabled' },
        result_json: { tool_result: 'Keep enabled assistant tool result' },
        result_status: 'success',
        latency_ms: null,
        action_log_id: null,
        error_json: null,
        token_usage_input: null,
        token_usage_output: null,
        created_at: new Date('2026-07-09T09:04:30.000Z'),
      },
    ],
    chat_message_attachments: [
      {
        id: '00000000-0000-4000-8000-000000000601',
        tenant_id: tenantId,
        message_id: messages[0].id,
        type: 'asset',
        ref_id: 'asset-enabled-upload',
        asset_version_id: '00000000-0000-4000-8000-000000000701',
        filename_snapshot: 'enabled-history.csv',
        mime_snapshot: 'text/csv',
        size_bytes_snapshot: 48,
        display_order: 0,
        uploader_user_id: null,
        metadata_json: {},
        created_at: new Date('2026-07-09T09:01:01.000Z'),
      },
      {
        id: '00000000-0000-4000-8000-000000000602',
        tenant_id: tenantId,
        message_id: messages[1].id,
        type: 'asset',
        ref_id: 'asset-disabled-upload',
        asset_version_id: '00000000-0000-4000-8000-000000000702',
        filename_snapshot: 'disabled-upload.pdf',
        mime_snapshot: 'application/pdf',
        size_bytes_snapshot: 100,
        display_order: 0,
        uploader_user_id: null,
        metadata_json: {},
        created_at: new Date('2026-07-09T09:02:01.000Z'),
      },
    ],
    'asset_versions as version': [
      {
        id: '00000000-0000-4000-8000-000000000701',
        asset_id: 'asset-enabled-upload',
        mime: 'text/csv',
        status: 'ready',
        deleted_at: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000702',
        asset_id: 'asset-disabled-upload',
        mime: 'application/pdf',
        status: 'ready',
        deleted_at: null,
      },
    ],
    'assets as asset': [
      {
        id: 'asset-enabled-upload',
        tenant_id: tenantId,
        deleted_at: null,
        no_ai_usage: false,
      },
      {
        id: 'asset-disabled-upload',
        tenant_id: tenantId,
        deleted_at: null,
        no_ai_usage: false,
      },
    ],
    asset_text: [
      {
        asset_version_id: '00000000-0000-4000-8000-000000000701',
        text_plain: 'invoice,total\nENABLED-1,100\n',
        char_count: 28,
        coverage_status: 'complete_for_request',
      },
      {
        asset_version_id: '00000000-0000-4000-8000-000000000702',
        text_plain: 'disabled content',
        char_count: 16,
        coverage_status: 'complete_for_request',
      },
    ],
    asset_processing_jobs: [],
    uconnector_connection: [],
  }

  const queriedTables: string[] = []
  return {
    queriedTables,
    selectFrom: (table: string) => {
      queriedTables.push(table)
      return new FakeQuery(
        rowsByTable[table] ?? [],
        table === 'uconnector_connection' ? (options.uconnectorLoadError ?? null) : null,
        rowsByTable,
        table
      )
    },
    executeQuery: async () => ({ rows: [{ chore_create_ready: true }] }),
  }
}

describe('Canonical agent runtime chat context exclusion runtime', () => {
  beforeEach(() => {
    atomicContextRolloutProbe.rejectWith = null
  })

  it.each([
    ['determined', ['brave'], 'available', true, 'available'],
    ['determined', [], 'unavailable', true, 'withheld'],
    ['undetermined', null, 'available_unverified', true, 'available_unverified'],
    ['undetermined', null, 'available_unverified', false, 'withheld_unverified'],
  ] as const)(
    'carries Public Web %s/%s readiness into the Chat probe report',
    (probeStatus, providers, readinessDecision, available, decision) => {
      const report = describePublicWebSearchProbe({
        capabilities: [
          {
            id: 'sara.web.research',
            available,
            rollout: { execution_allowed: available },
            readiness: {
              probe_id: 'public_web_search_provider_readiness',
              label: 'Public Web Search',
              probe_status: probeStatus,
              providers,
              decision: readinessDecision,
              raw_exception: 'credential key=raw-secret provider=brave',
            },
          },
        ],
      })

      expect(report).toEqual({
        capability: 'public_web_search_provider_readiness',
        label: 'Public Web Search',
        probe_status: probeStatus,
        probe_error: null,
        decision,
      })
      expect(JSON.stringify(report)).not.toMatch(/raw-secret|credential|brave|raw_exception/i)
    }
  )

  it('omits disabled messages, linked assistant tool steps, and disabled uploads while keeping the latest user message', async () => {
    const db = buildDb()
    const context = await loadCanonicalAgentChatContext(
      {
        tenantId,
        chatThreadId: threadId,
      },
      db as any
    )

    const transcript = context.transcript_messages.map((message) => message.content).join('\n')
    expect(transcript).toContain('Keep old enabled user request')
    expect(transcript).toContain('Keep enabled assistant answer')
    expect(transcript).toContain('Keep enabled assistant tool result')
    expect(transcript).toContain('Latest new user request must stay in context')
    expect(transcript).not.toContain('Omit old disabled user request')
    expect(transcript).not.toContain('Omit disabled assistant answer')
    expect(transcript).not.toContain('Omit disabled assistant tool result')
    expect(context.chat_uploads.map((upload) => upload.asset_id)).not.toContain(
      'asset-disabled-upload'
    )
    expect(context.chat_uploads).toEqual([
      expect.objectContaining({
        asset_id: 'asset-enabled-upload',
        attached_message_id: '00000000-0000-4000-8000-000000000201',
        context_scope: 'conversation',
        filename: 'enabled-history.csv',
        text_excerpt: 'invoice,total\nENABLED-1,100\n',
      }),
    ])
    expect(context.uconnector_connections).toEqual([])
    expect(context.uconnector_connections_load_state).toEqual({ status: 'loaded' })
    expect(db.queriedTables).not.toContain('tool_broker_capability_graph_head as head')

    const prompt = renderCanonicalAgentChatPrompt({
      context,
      toolDefinitions: [],
      currentDate: '2026-07-09T09:06:00.000Z',
    })
    expect(renderedUconnectorConnectionsBlock(prompt)).toBe(EMPTY_UCONNECTOR_CONNECTIONS_BLOCK)
    expect(prompt).not.toContain('<load_status>failed</load_status>')
  })

  it('preserves an injected uConnector load failure through capability admission and prompt rendering', async () => {
    const rawErrorPayload = 'RAW_DATABASE_PASSWORD_STACKTRACE_0886'
    const db = buildDb({ uconnectorLoadError: new Error(rawErrorPayload) })

    const context = await loadCanonicalAgentChatContext(
      {
        tenantId,
        chatThreadId: threadId,
      },
      db as any
    )

    expect(context.uconnector_connections).toEqual([])
    expect(context.uconnector_connections_load_state).toEqual({
      status: 'failed',
      reason: 'load_failed',
    })
    expect(db.queriedTables).toContain('tool_broker_capability_graph_head as head')

    const prompt = renderCanonicalAgentChatPrompt({
      context,
      toolDefinitions: [],
      currentDate: '2026-07-09T09:06:00.000Z',
    })
    expect(renderedUconnectorConnectionsBlock(prompt)).toBe(FAILED_UCONNECTOR_CONNECTIONS_BLOCK)
    expect(prompt).not.toContain('<no_uconnector_connections />')
    expect(prompt).not.toContain(rawErrorPayload)
  })

  it('carries failed research probes through Chat fallback and model prompt without raw errors', async () => {
    const db = buildDb()
    db.executeQuery = async (...args: any[]) => {
      if (/prepared_object_signal|evidence_dossier|memory_firewall_job/.test(args[0]?.sql ?? ''))
        throw new Error('RAW_RESEARCH_SECRET')
      return { rows: [{ chore_create_ready: true }] }
    }
    const context = await loadCanonicalAgentChatContext(
      { tenantId, chatThreadId: threadId },
      db as any
    )
    for (const capability of ['opportunity_research', 'evidence_dossier_create', 'memory_firewall']) {
      expect(context.chat_capabilities.capabilityProbeReports).toContainEqual({
        capability,
        probe_status: 'undetermined',
        probe_error: null,
        decision: 'withheld_unverified',
      })
      expect(context.tool_broker_manifest?.[capability]).toMatchObject({
        available: false,
        readiness: { probe_status: 'undetermined' },
      })
    }
    const prompt = renderCanonicalAgentChatPrompt({
      context,
      toolDefinitions: [],
      currentDate: '2026-07-09T09:06:00.000Z',
    })
    expect(prompt).toContain('<probe_status>undetermined</probe_status>')
    expect(prompt).toContain('<decision>withheld_unverified</decision>')
    expect(JSON.stringify(context.chat_capabilities) + prompt).not.toContain('RAW_RESEARCH_SECRET')
  })

  it('carries one payload-free unverified report when Atomic Context rollout cannot be probed', async () => {
    const rawErrorPayload = 'RAW_ATOMIC_ROLLOUT_SECRET_STACKTRACE_0932'
    atomicContextRolloutProbe.rejectWith = new Error(rawErrorPayload)

    const context = await loadCanonicalAgentChatContext(
      {
        tenantId,
        chatThreadId: threadId,
      },
      buildDb() as any
    )

    expect(context.chat_capabilities.atomicContextReadGates).toHaveLength(8)
    expect(
      context.chat_capabilities.atomicContextReadGates.every(
        (gate) => gate.state === 'undetermined'
      )
    ).toBe(true)
    expect(
      context.chat_capabilities.capabilityProbeReports?.filter(
        (report) => report.capability === 'atomic_context_read'
      )
    ).toEqual([
      {
        capability: 'atomic_context_read',
        probe_status: 'undetermined',
        probe_error: null,
        decision: 'withheld_unverified',
      },
    ])
    expect(JSON.stringify(context.chat_capabilities)).not.toContain(rawErrorPayload)
  })
})
