import { describe, expect, it } from 'vitest'
import {
  compileProviderSafeJsonSchema,
  crmContactLookupManySchema,
  crmContactLookupOneSchema,
  emailMessageSearchSchema,
} from '../../../ai-employees/canonical/tools/schemas'
import {
  canonicalAgentChatToolDefinitions,
  canonicalAgentChoreToolDefinitions,
  canonicalAgentTaskToolDefinitions,
  getCanonicalAgentChatToolDefinitions,
  getCanonicalAgentToolSchema,
  canonicalAgentNativeToolDefinitions,
} from '../../../ai-employees/canonical/tools'
import { renderCanonicalAgentChatPrompt } from '../../../ai-employees/canonical/sources/chat/prompt'
import { canonicalAgentTaskAdapter } from '../../../ai-employees/canonical/sources/task/adapter'
import { redactCalendarEventForDebug } from '../../../ai-employees/canonical/tools/calendar/debugRedaction'
import { detectCalendarConflicts } from '../../../ai-employees/canonical/tools/calendar/conflictDetection'
import {
  buildPreparedObjectDetailToolCall,
  listPreparedObjectDetailToolMappings,
  canonicalAgentHasPreparedObjectDetailTool,
} from '../../../services/prepared-metadata/PreparedObjectSourceToolMapping'
import { PREPARED_METADATA_TOOL_SCOPES } from '../../../services/prepared-metadata/PreparedMetadataPromptRuntimeService'

function normalizeSchema(value: unknown) {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>
}

describe('canonical agent runtime tool surface', () => {
  it('compiles exact lookup and structured search schemas into provider-safe object schemas', () => {
    const contactLookupOne = normalizeSchema(
      compileProviderSafeJsonSchema(crmContactLookupOneSchema)
    )
    const contactLookupMany = normalizeSchema(
      compileProviderSafeJsonSchema(crmContactLookupManySchema)
    )
    const emailSearch = normalizeSchema(compileProviderSafeJsonSchema(emailMessageSearchSchema))

    expect(contactLookupOne.type).toBe('object')
    expect(contactLookupMany.type).toBe('object')
    expect(emailSearch.type).toBe('object')

    expect(contactLookupOne).not.toHaveProperty('oneOf')
    expect(contactLookupMany).not.toHaveProperty('oneOf')
    expect(emailSearch).not.toHaveProperty('oneOf')
    expect(emailSearch).not.toHaveProperty('anyOf')

    expect(contactLookupMany).toHaveProperty('properties.selectors')
    expect(emailSearch).toHaveProperty('properties.query_text')
    expect(emailSearch).toHaveProperty('properties.must_all_terms')
    expect(emailSearch).toHaveProperty('properties.exclude_terms')
    expect(emailSearch).toHaveProperty('properties.filters')
    expect(emailSearch).toHaveProperty('properties.filters.properties.participant_selectors_all')
    expect(emailSearch).toHaveProperty('properties.filters.properties.participant_selectors_any')
    expect(emailSearch).toHaveProperty('properties.participant_selectors_all')
    expect(emailSearch).toHaveProperty('properties.participant_selectors_any')
    expect(emailSearch).toHaveProperty('properties.direction')
    expect(emailSearch).toHaveProperty('properties.order_by')
    expect(emailSearch).toHaveProperty('properties.cursor')
    expect(emailSearch).toHaveProperty('properties.page_size')
  })

  it('accepts email tool argument shapes emitted by prior chat runs', () => {
    const emailSearch = getCanonicalAgentToolSchema('email_message_search')
    const emailLookup = getCanonicalAgentToolSchema('email_message_lookup_one')

    expect(
      emailSearch.safeParse({
        query_text: 'WMV',
        participant_selectors_any: [
          {
            selector_type: 'email_address',
            email_address: 'nora.sonntag@example.com',
          },
        ],
        direction: 'all',
      }).success
    ).toBe(true)

    expect(
      emailLookup.safeParse({
        message_id: '00000000-0000-4000-8000-000000000001',
      }).success
    ).toBe(true)
  })

  it('accepts progressive evidence research and paged email search arguments', () => {
    const emailSearch = getCanonicalAgentToolSchema('email_message_search')
    const evidenceResearch = getCanonicalAgentToolSchema('evidence_research_start')

    expect(
      emailSearch.safeParse({
        query_text: 'Heinz Schnorr',
        order_by: 'oldest_first',
        return_format: 'page',
        page_size: 75,
      }).success
    ).toBe(true)

    expect(
      evidenceResearch.safeParse({
        question: 'Wo, wie und wann habe ich Heinz Schnorr kennengelernt?',
        intent: 'first_contact',
        order_by: 'oldest_first',
        limits: {
          max_messages: 10_000,
          max_assets: 500,
        },
      }).success
    ).toBe(true)
  })

  it('exposes the D3 batch and structured search tools to the provider contract', () => {
    const definitions = new Map(
      canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
    )

    expect(definitions.has('crm_contact_lookup_many')).toBe(true)
    expect(definitions.has('email_message_search')).toBe(true)

    const batchTool = definitions.get('crm_contact_lookup_many')
    const emailSearchTool = definitions.get('email_message_search')

    expect(batchTool?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        selectors: expect.any(Object),
      },
    })
    expect(emailSearchTool?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        query_text: expect.any(Object),
        must_all_terms: expect.any(Object),
        exclude_terms: expect.any(Object),
        filters: expect.any(Object),
      },
    })
  })

  it('exposes read-only calendar tools with strict provider-safe schemas', () => {
    const definitions = new Map(
      canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
    )

    expect(definitions.has('calendar_event_lookup_many')).toBe(true)
    expect(definitions.has('calendar_event_lookup_one')).toBe(true)
    expect(definitions.has('calendar_account_list')).toBe(true)

    expect(definitions.get('calendar_event_lookup_many')?.metadata).toMatchObject({
      concurrency_class: 'calendar_read',
      side_effects: false,
    })
    expect(definitions.get('calendar_event_lookup_one')?.metadata).toMatchObject({
      concurrency_class: 'calendar_read',
      side_effects: false,
    })

    expect(definitions.get('calendar_event_lookup_many')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        range: expect.any(Object),
        intent: expect.any(Object),
        query_text: expect.any(Object),
        calendar_refs: expect.any(Object),
        participant_email: expect.any(Object),
        debug: expect.any(Object),
      },
    })
    expect(definitions.get('calendar_event_lookup_one')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        selector_type: expect.any(Object),
        event_ref: expect.any(Object),
        event_id: expect.any(Object),
      },
    })
  })

  it('exposes read-only source/detail tools used by prepared-object recommendations', () => {
    const definitions = new Map<string, (typeof canonicalAgentNativeToolDefinitions)[number]>(
      canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
    )
    const readOnlyTools = [
      'task_lookup_one',
      'note_lookup_one',
      'document_find',
      'document_lookup_one',
      'document_text_read',
      'document_text_search',
      'company_lookup_one',
      'initiative_lookup_one',
      'initiative_goal_lookup_one',
      'initiative_deliverable_lookup_one',
      'ai_proposal_lookup_one',
      'employee_work_item_lookup_one',
    ]

    for (const toolName of readOnlyTools) {
      expect(definitions.has(toolName)).toBe(true)
      expect(definitions.get(toolName)?.metadata).toMatchObject({
        side_effects: false,
      })
    }
    expect(definitions.get('document_text_extract')?.metadata).toMatchObject({
      side_effects: true,
    })
    expect(definitions.get('evidence_research_start')?.metadata).toMatchObject({
      side_effects: true,
      concurrency_class: 'mutation',
      max_result_bytes: 262_144,
    })

    expect(definitions.get('document_text_read')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        asset_id: expect.any(Object),
        max_chars: expect.objectContaining({
          type: 'integer',
          minimum: 500,
          maximum: 12_000,
        }),
        purpose: expect.any(Object),
      },
    })
    expect(definitions.get('document_text_search')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        assets: expect.objectContaining({
          type: 'array',
          maxItems: 50,
        }),
        query: expect.any(Object),
        limit: expect.any(Object),
        cursor: expect.any(Object),
      },
    })
    expect(definitions.get('document_find')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        query: expect.any(Object),
        selectors: expect.any(Object),
        extraction_filter: expect.any(Object),
      },
    })
    expect(definitions.get('document_text_extract')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        asset_id: expect.any(Object),
        mode: expect.any(Object),
        force_ocr: expect.any(Object),
      },
    })
    expect(definitions.get('evidence_research_start')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        question: expect.any(Object),
        entities: expect.any(Object),
        must_terms: expect.any(Object),
        any_terms: expect.any(Object),
        limits: expect.any(Object),
      },
    })
  })

  it('exposes read-only public web tools with provider-safe schemas', () => {
    const definitions = new Map(
      canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
    )

    expect(definitions.has('web_search')).toBe(true)
    expect(definitions.has('web_page_read')).toBe(true)

    expect(definitions.get('web_search')?.metadata).toMatchObject({
      concurrency_class: 'search',
      side_effects: false,
      error_codes: expect.arrayContaining(['SEARCH_PROVIDER_UNAVAILABLE', 'SEARCH_FAILED']),
    })
    expect(definitions.get('web_page_read')?.metadata).toMatchObject({
      concurrency_class: 'search',
      side_effects: false,
      error_codes: expect.arrayContaining(['URL_BLOCKED', 'EXTRACTION_FAILED']),
    })

    expect(definitions.get('web_search')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        query: expect.any(Object),
        provider: expect.any(Object),
        limit: expect.any(Object),
        freshness: expect.any(Object),
      },
    })
    expect(definitions.get('web_page_read')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        url: expect.any(Object),
        max_chars: expect.any(Object),
        include_links: expect.any(Object),
        render_mode: expect.any(Object),
      },
    })
  })

  it('exposes read-only prepared-object tools with metadata-safe schemas', () => {
    const definitions = new Map(
      canonicalAgentNativeToolDefinitions.map((tool) => [tool.name, tool])
    )

    expect(definitions.has('known_item_lookup_one')).toBe(true)
    expect(definitions.has('known_item_lookup_many')).toBe(true)
    expect(definitions.has('known_item_bundle_read')).toBe(true)

    expect(definitions.get('known_item_lookup_one')?.metadata).toMatchObject({
      concurrency_class: 'prepared_read',
      side_effects: false,
    })
    expect(definitions.get('known_item_bundle_read')?.metadata).toMatchObject({
      concurrency_class: 'prepared_read',
      side_effects: false,
    })

    expect(definitions.get('known_item_lookup_one')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        selector: expect.any(Object),
        projection_key: expect.any(Object),
        include_questions: expect.any(Object),
        include_items: expect.any(Object),
        include_evidence: expect.any(Object),
      },
    })
    expect(definitions.get('known_item_bundle_read')?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        selectors: expect.any(Object),
        projection_key: expect.any(Object),
      },
    })
  })

  it('keeps prepared-object source detail recommendations aligned with Canonical agent runtime tools', () => {
    const definitions = new Set<string>(
      canonicalAgentNativeToolDefinitions.map((tool) => tool.name)
    )

    for (const mapping of listPreparedObjectDetailToolMappings()) {
      expect(mapping.available).toBe(
        canonicalAgentHasPreparedObjectDetailTool(mapping.requested_tool)
      )

      const call = buildPreparedObjectDetailToolCall(
        {
          tenant_id: '00000000-0000-4000-8000-000000000001',
          object_ref_id: '00000000-0000-4000-8000-000000000002',
          object_type: mapping.object_type,
          object_id: '00000000-0000-4000-8000-000000000003',
        },
        mapping.requested_tool
      )

      if (mapping.available) {
        expect(definitions.has(call.tool)).toBe(true)
        expect(call.tool).toBe(mapping.requested_tool)
      } else {
        expect(call.tool).toBe('missing_tool')
        expect(call.payload_preview).toMatchObject({
          missing_tool: mapping.requested_tool,
          reason_code: 'canonical_agent_tool_missing',
          object_type: mapping.object_type,
        })
      }
    }
  })

  it('keeps prepared metadata prompt scopes separate from Canonical agent runtime chat/task/chore scopes', () => {
    const chatTools = canonicalAgentChatToolDefinitions.map((tool) => tool.name)
    const taskTools = canonicalAgentTaskToolDefinitions.map((tool) => tool.name)
    const choreTools = canonicalAgentChoreToolDefinitions.map((tool) => tool.name)
    const prompt1Tools =
      PREPARED_METADATA_TOOL_SCOPES['prepared_metadata.light_gate.no_tools'].tools
    const prompt2Tools =
      PREPARED_METADATA_TOOL_SCOPES['prepared_metadata.agentic_enrichment.read_only'].tools

    expect(chatTools).toContain('chat_message_create')
    expect(chatTools).toContain('task_create')
    expect(chatTools).toContain('employee_hidden_work_create')
    expect(taskTools).toContain('task_status_move')
    expect(taskTools).toContain('task_result_create')
    expect(choreTools).toContain('employee_hidden_work_create')

    expect(prompt1Tools).toEqual([])
    expect(prompt2Tools).not.toContain('chat_message_create')
    expect(prompt2Tools).not.toContain('task_create')
    expect(prompt2Tools).not.toContain('task_status_move')
    expect(prompt2Tools).not.toContain('task_result_create')
    expect(prompt2Tools).not.toContain('employee_hidden_work_create')
  })

  it('rejects invalid calendar event ranges before executor access', () => {
    const schema = getCanonicalAgentToolSchema('calendar_event_lookup_many')

    expect(
      schema.safeParse({
        range: {
          start: '2026-04-27T10:00:00.000Z',
          end: '2026-04-27T09:00:00.000Z',
        },
      }).success
    ).toBe(false)

    expect(
      schema.safeParse({
        range: {
          start: '2026-04-27T09:00:00.000Z',
          end: '2026-04-27T10:00:00.000Z',
        },
        extra: true,
      }).success
    ).toBe(false)
  })

  it('requires a narrow selector for find-intent calendar reads', () => {
    const schema = getCanonicalAgentToolSchema('calendar_event_lookup_many')

    expect(
      schema.safeParse({
        intent: 'find',
        range: {
          start: '2026-04-27T09:00:00.000Z',
          end: '2026-04-27T10:00:00.000Z',
        },
      }).success
    ).toBe(false)

    expect(
      schema.safeParse({
        intent: 'find',
        query_text: 'planning',
        range: {
          start: '2026-04-27T09:00:00.000Z',
          end: '2026-04-27T10:00:00.000Z',
        },
      }).success
    ).toBe(true)
  })

  it('redacts content-bearing calendar event fields in debug results', () => {
    const redacted = redactCalendarEventForDebug({
      ref: 'event_1',
      title: 'Sensitive title',
      has_meaningful_title: true,
      display_policy: 'show',
      time_label: '2026-04-27T09:00:00.000Z to 2026-04-27T10:00:00.000Z',
      starts_at: '2026-04-27T09:00:00.000Z',
      ends_at: '2026-04-27T10:00:00.000Z',
      is_all_day: false,
      status: 'confirmed',
      visibility: 'default',
      location: 'Sensitive location',
      meeting_url: 'https://example.invalid/meeting',
      calendar_label: 'Sensitive calendar',
      organizer: { name: 'Sensitive person', email: 'person@example.invalid' },
      attendees: [{ name: 'Sensitive attendee', email: 'attendee@example.invalid' }],
      description_preview: 'Sensitive description',
      description_summary: 'Sensitive summary',
      ai_summary: 'Sensitive AI summary',
      attendee_count: 1,
      enrichment: {
        has_attendees: true,
        has_location: true,
        preparation_signals: ['location available'],
      },
    }) as Record<string, unknown>

    expect(redacted).toMatchObject({
      ref: 'event_1',
      has_meaningful_title: true,
      display_policy: 'show',
      starts_at: '2026-04-27T09:00:00.000Z',
      ends_at: '2026-04-27T10:00:00.000Z',
      attendee_count: 1,
      enrichment: {
        has_attendees: true,
        has_location: true,
        preparation_signals: ['location available'],
      },
    })
    expect(redacted.title).toBeNull()
    expect(redacted.location).toBeNull()
    expect(redacted.meeting_url).toBeNull()
    expect(redacted.calendar_label).toBeNull()
    expect(redacted.organizer).toBeNull()
    expect(redacted.attendees).toEqual([])
    expect(redacted.description_preview).toBeNull()
    expect(redacted.description_summary).toBeNull()
    expect(redacted.ai_summary).toBeNull()
  })

  it('detects timed calendar overlaps and overlap chains by scoped refs', () => {
    const conflicts = detectCalendarConflicts([
      {
        ref: 'event_1',
        starts_at: '2026-04-27T07:15:00.000Z',
        ends_at: '2026-04-27T08:00:00.000Z',
        is_all_day: false,
      },
      {
        ref: 'event_2',
        starts_at: '2026-04-27T07:45:00.000Z',
        ends_at: '2026-04-27T08:30:00.000Z',
        is_all_day: false,
      },
      {
        ref: 'event_3',
        starts_at: '2026-04-27T08:30:00.000Z',
        ends_at: '2026-04-27T09:00:00.000Z',
        is_all_day: false,
      },
      {
        ref: 'event_4',
        starts_at: '2026-04-27T00:00:00.000Z',
        ends_at: '2026-04-28T00:00:00.000Z',
        is_all_day: true,
      },
    ])

    expect(conflicts).toContainEqual({
      refs: ['event_1', 'event_2'],
      time_label: '2026-04-27T07:15:00.000Z..2026-04-27T08:30:00.000Z',
      severity: 'overlap',
      description: '2 events overlap by 15 minutes',
    })
    expect(conflicts).toContainEqual({
      refs: ['event_1', 'event_2', 'event_3'],
      time_label: '2026-04-27T07:15:00.000Z..2026-04-27T09:00:00.000Z',
      severity: 'chain_overlap',
      description: '3 events form an overlapping or touching chain',
    })
    expect(JSON.stringify(conflicts)).not.toContain('event_4')
  })

  it('uses scoped calendar refs and supports tenant-scoped prepared-object event ids', () => {
    const schema = getCanonicalAgentToolSchema('calendar_event_lookup_one')

    expect(
      schema.safeParse({
        selector_type: 'event_ref',
        event_ref: 'event_1',
      }).success
    ).toBe(true)

    expect(
      schema.safeParse({
        selector_type: 'event_id',
        event_id: '00000000-0000-4000-8000-000000000001',
      }).success
    ).toBe(true)
  })

  it('keeps raw semantic reads out of the compact Broker-only chat surface', () => {
    const chatToolNames = new Set(
      getCanonicalAgentChatToolDefinitions({ toolBrokerHarnessReady: true }).map(
        (tool) => tool.name
      )
    )

    expect(chatToolNames.has('crm_contact_search_text')).toBe(false)
    expect(chatToolNames.has('email_thread_search_text')).toBe(false)
    expect(chatToolNames.has('email_message_search_text')).toBe(false)
    // Exact one-contact lookup is on the chat surface: crm_contact_update needs its record_version.
    expect(chatToolNames.has('crm_contact_lookup_one')).toBe(true)
    expect(chatToolNames.has('crm_contact_lookup_many')).toBe(false)
    expect(chatToolNames.has('email_message_search')).toBe(false)
    expect(chatToolNames.has('calendar_event_lookup_many')).toBe(false)
    expect(chatToolNames.has('calendar_event_lookup_one')).toBe(false)
    expect(chatToolNames.has('calendar_account_list')).toBe(false)
    expect(chatToolNames.has('web_search')).toBe(false)
    expect(chatToolNames.has('web_page_read')).toBe(false)
    expect(chatToolNames.has('known_item_lookup_one')).toBe(false)
    expect(chatToolNames.has('known_item_bundle_read')).toBe(false)
    expect(chatToolNames.has('task_lookup_one')).toBe(false)
    expect(chatToolNames.has('document_find')).toBe(false)
    expect(chatToolNames.has('document_text_read')).toBe(false)
    expect(chatToolNames.has('document_text_search')).toBe(false)
    expect(chatToolNames.has('document_text_extract')).toBe(false)
    expect(chatToolNames.has('evidence_research_start')).toBe(false)
    expect(chatToolNames.has('uconnector_connection_action')).toBe(false)
    expect(chatToolNames.has('connected_system_read')).toBe(true)
  })

  it('accepts bounded continuation for owner-scoped email thread reads', () => {
    const threadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    expect(
      getCanonicalAgentToolSchema('email_thread_lookup_one').safeParse({
        selector_type: 'thread_id',
        thread_id: threadId,
        page_size: 10,
        cursor: 'next-page',
      }).success
    ).toBe(true)
    expect(
      getCanonicalAgentToolSchema('email_thread_lookup_many').safeParse({
        selector_type: 'thread_ids',
        thread_ids: [threadId],
        limit: 10,
        cursor: 'next-page',
      }).success
    ).toBe(true)
    expect(
      getCanonicalAgentToolSchema('email_thread_search_text').safeParse({
        text: 'contract',
        limit: 10,
        cursor: 'next-page',
      }).success
    ).toBe(true)
    expect(
      getCanonicalAgentToolSchema('email_thread_lookup_one').safeParse({
        selector_type: 'thread_id',
        thread_id: threadId,
        page_size: 21,
      }).success
    ).toBe(false)
  })

  it('keeps task, chat, and chore tool scopes separated', () => {
    const taskToolNames = new Set(canonicalAgentTaskToolDefinitions.map((tool) => tool.name))
    const chatToolNames = new Set(canonicalAgentChatToolDefinitions.map((tool) => tool.name))
    const choreToolNames = new Set(canonicalAgentChoreToolDefinitions.map((tool) => tool.name))

    expect(taskToolNames.has('chat_message_create')).toBe(false)
    expect(taskToolNames.has('task_create')).toBe(true)
    expect(taskToolNames.has('employee_hidden_work_create')).toBe(false)
    expect(taskToolNames.has('web_search')).toBe(true)
    expect(taskToolNames.has('web_page_read')).toBe(true)
    expect(taskToolNames.has('task_subtask_create')).toBe(true)
    expect(taskToolNames.has('calendar_event_lookup_many')).toBe(true)
    expect(taskToolNames.has('known_item_lookup_one')).toBe(true)
    expect(taskToolNames.has('document_find')).toBe(true)
    expect(taskToolNames.has('document_text_extract')).toBe(true)
    expect(taskToolNames.has('evidence_research_start')).toBe(false)

    expect(chatToolNames.has('chat_message_create')).toBe(true)
    expect(chatToolNames.has('task_create')).toBe(true)
    expect(chatToolNames.has('web_search')).toBe(false)
    expect(chatToolNames.has('calendar_event_lookup_many')).toBe(false)
    expect(chatToolNames.has('known_item_bundle_read')).toBe(false)
    expect(chatToolNames.has('document_find')).toBe(false)
    expect(chatToolNames.has('document_text_extract')).toBe(false)
    expect(chatToolNames.has('evidence_research_start')).toBe(false)

    expect(choreToolNames.has('chat_message_create')).toBe(false)
    expect(choreToolNames.has('task_create')).toBe(false)
    expect(choreToolNames.has('employee_hidden_work_create')).toBe(true)
    expect(choreToolNames.has('calendar_event_lookup_many')).toBe(true)
    expect(choreToolNames.has('known_item_lookup_many')).toBe(true)
    expect(choreToolNames.has('document_find')).toBe(true)
    expect(choreToolNames.has('document_text_extract')).toBe(true)
    expect(choreToolNames.has('evidence_research_start')).toBe(false)
  })

  it('uses the task source surface in the task adapter instead of the full native surface', () => {
    const taskToolNames = new Set(
      canonicalAgentTaskAdapter
        .getToolDefinitions({ currentInteraction: null } as any)
        .map((tool) => tool.name)
    )

    expect(taskToolNames.has('chat_message_create')).toBe(false)
    expect(taskToolNames.has('task_create')).toBe(true)
    expect(taskToolNames.has('employee_hidden_work_create')).toBe(false)
    expect(taskToolNames.has('web_search')).toBe(true)
    expect(taskToolNames.has('web_page_read')).toBe(true)
    expect(taskToolNames.has('task_status_move')).toBe(true)
    expect(taskToolNames.has('task_result_create')).toBe(true)
    expect(taskToolNames.has('document_find')).toBe(true)
    expect(taskToolNames.has('evidence_research_start')).toBe(false)
    expect(taskToolNames.has('calendar_event_lookup_many')).toBe(false)
  })

  it('removes employee_hidden_work_create from chat tools when the runtime capability is unavailable', () => {
    const chatToolNames = new Set(
      getCanonicalAgentChatToolDefinitions({ chore_create_ready: false }).map((tool) => tool.name)
    )

    expect(chatToolNames.has('employee_hidden_work_create')).toBe(false)
    expect(chatToolNames.has('chat_message_create')).toBe(true)
  })

  it('renders the chat prompt from the actual exposed chat tool definitions', () => {
    const promptWithoutChores = renderCanonicalAgentChatPrompt({
      context: {
        context_delivery_manifest: null,
        compaction_revalidation_scope: {
          tenant_id: 'tenant-1',
          thread_id: 'thread-1',
          actor_user_id: null,
        },
        agent: null,
        policy: null,
        task: {
          id: 'thread-1',
          parent_task_id: null,
          contact_id: null,
          company_id: null,
          board_id: null,
          goal_id: null,
          project_id: null,
          initiative_id: null,
          hat_id: '00000000-0000-4000-8000-000000000000',
          agent_loop_version: 'canonical',
          assignee_user_profile_id: null,
          assigned_agent_id: null,
          created_by_user_profile_id: null,
          created_by_agent_id: null,
          origin_proposal_id: null,
          title: 'Chat thread',
          description: 'Chat thread',
          status: 'todo',
          control_state: 'active',
          due_date: null,
          priority: 'medium',
          completed_at: null,
          tenant_id: 'tenant-1',
          created_at: new Date('2026-04-21T00:00:00.000Z'),
          updated_at: new Date('2026-04-21T00:00:00.000Z'),
          deleted_at: null,
          created_by_profile_display_name: null,
          created_by_profile_full_name: null,
          created_by_profile_email: null,
          created_by_profile_avatar_url: null,
          created_by_agent_name: null,
          created_by_agent_display_name: null,
          created_by_agent_role: null,
          created_by_agent_role_name: null,
          created_by_agent_avatar_url: null,
          created_by_override_avatar_url: null,
          assignee_profile_display_name: null,
          assignee_profile_full_name: null,
          assignee_profile_email: null,
          assignee_profile_avatar_url: null,
          assignee_agent_name: null,
          assignee_agent_display_name: null,
          assignee_agent_role: null,
          assignee_agent_role_name: null,
          assignee_agent_avatar_url: null,
          assignee_override_avatar_url: null,
        },
        currentInteraction: {
          id: 'user-1',
          display_name: 'Alex',
          full_name: 'Alex Example',
          email: 'alex@example.com',
        },
        availableAgents: [],
        childTasks: [],
        subtasks: [],
        comments: [],
        history: [],
        results: [],
        latestSession: null,
        sessionRuns: [],
        sessionAsks: [],
        sessionContextBlocks: [],
        loadedAt: new Date('2026-04-21T00:00:00.000Z'),
        tenantId: 'tenant-1',
        taskId: 'thread-1',
        agentId: null,
        versionId: 'canonical',
        thread: {
          id: 'thread-1',
          tenant_id: 'tenant-1',
          context_type: 'none',
          context_id: null,
          detected_entities: null,
          hat_id: null,
          assigned_agent_id: null,
          agent_loop_version: 'canonical',
          last_agent_session_id: null,
          last_agent_run_id: null,
          last_processed_user_message_id: null,
          agent_status: 'idle',
          agent_status_updated_at: null,
          current_mode: 'standard',
          title: 'Chat thread',
          is_archived: false,
          created_at: new Date('2026-04-21T00:00:00.000Z'),
          updated_at: new Date('2026-04-21T00:00:00.000Z'),
        },
        messages: [
          {
            id: 'msg-1',
            thread_id: 'thread-1',
            role: 'user',
            content: 'Who is Nora Sonntag?',
            reasoning_content: null,
            used_snippets: null,
            sources: null,
            agent_session_id: null,
            agent_session_run_id: null,
            created_at: new Date('2026-04-21T00:00:00.000Z'),
          },
        ],
        transcript_messages: [],
        transcript_compaction_sources: [],
        verified_facts_bundle: [],
        pending_user_message_ids: ['msg-1'],
        chat_turn_id: null,
        chat_source_message_id: null,
        selected_tool_hints: [],
        chat_uploads: [],
        mail_source_identities: [],
        uconnector_connections: [],
        uconnector_connections_load_state: { status: 'loaded' },
        tool_broker_manifest: null,
        sidecar_decision: null,
        user_language: { primary_language: null, ui_locale: null },
        temporal_context: { time_zone: 'UTC', source: 'server_fallback' },
        chat_capabilities: {
          chore_create_ready: false,
          toolBrokerConnectorReadsReady: false,
          toolBrokerHarnessReady: false,
          toolBrokerHarnessShadowEnabled: false,
          toolBrokerBriefReady: false,
          toolBrokerControlledWritesReady: false,
          opportunityResearchReady: false,
          caseResearchReady: false,
          memoryFirewallReady: false,
          atomicContextReadGates: [],
        },
      },
      toolDefinitions: getCanonicalAgentChatToolDefinitions({ chore_create_ready: false }),
      requestedByUserId: 'user-1',
    })

    expect(promptWithoutChores).toContain('<no_uconnector_connections />')
    expect(promptWithoutChores).not.toContain('<load_status>failed</load_status>')
    expect(promptWithoutChores).toContain('<current_interaction>')
    expect(promptWithoutChores).toContain('<active_user_id>user-1</active_user_id>')
    expect(promptWithoutChores).toContain('<active_user_name>Alex Example</active_user_name>')
    expect(promptWithoutChores).toContain(
      '<login_profile_email>alex@example.com</login_profile_email>'
    )
    expect(promptWithoutChores).toContain(
      'The `<current_interaction>` block is the authenticated human user profile in this chat.'
    )
    expect(promptWithoutChores).not.toContain('<tool name="employee_hidden_work_create">')
    expect(promptWithoutChores).toContain(
      'Background chore creation is unavailable in this runtime.'
    )
    expect(promptWithoutChores).toContain(
      'After an empty result, you must either run the next valid search hypothesis or answer the user with `chat_message_create`.'
    )
    expect(promptWithoutChores).toContain(
      'When `[BACKGROUND DEPENDENCY RESULT]` has status `failed` or `timed_out`'
    )
    expect(promptWithoutChores).toContain('do not ask the user to retry or start another session')
    expect(promptWithoutChores).toContain(
      'Every semantic read of connected-system data must go through `connected_system_read` and a durable Broker session.'
    )
    // The half of Core Rule 3 that used to point at a wall: `connected_system_read` cannot carry the
    // typed workspace request, so naming it as the workspace door cost turns and taught a
    // contradiction. `workspace_read` is now named in the rule itself, not only in the tool list.
    expect(promptWithoutChores).toContain(
      "The user's own workspace - calendar, mailbox, contacts, tasks, notes, documents, initiatives, companies, and your own past conversations with this user - is read with `workspace_read`, which is itself a governed Broker capability."
    )
    expect(promptWithoutChores).toContain(
      'The primary model expresses semantic intent from the user request'
    )
    expect(promptWithoutChores).toContain(
      'Keep the model-facing surface compact: use Broker capabilities instead of raw email, document, database, provider, or specialized internal research tools.'
    )
    expect(promptWithoutChores).toContain(
      'If a reviewed capability or durable Broker session is unavailable, stale, missing, or ambiguous, clarify or fail closed. Never bypass the Broker.'
    )
    expect(promptWithoutChores).toContain('chat_message_create.sources')
    expect(promptWithoutChores).not.toContain('<evidence_research_capability>')
    expect(promptWithoutChores).not.toContain(
      'this block cannot offer the durable research path as callable'
    )
    expect(promptWithoutChores).not.toContain('<tool name="email_message_search">')
    expect(promptWithoutChores).not.toContain('<tool name="document_find">')
    expect(promptWithoutChores).not.toContain('<tool name="evidence_research_start">')
    expect(promptWithoutChores).not.toContain('<tool name="uconnector_connection_action">')
    expect(promptWithoutChores).toContain(
      '`task_create` is opt-in: use it only when the user explicitly asks'
    )
  })
})
