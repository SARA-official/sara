import { describe, expect, it } from 'vitest'

import { TOOL_DEFS } from '../../../tools/catalog'
import { getCanonicalAgentToolContract } from './contracts'
import type { CanonicalAgentAtomicContextReadGate } from './contracts'
import {
  canonicalAgentNativeToolDefinitions,
  getCanonicalAgentToolAliases,
  getCanonicalAgentToolRegistryEntry,
  getCanonicalAgentToolNamesForSource,
} from './registry'
import { exposedToolSchemas, type ExposedCanonicalAgentToolName } from './schemas'
import {
  canonicalAgentChoreToolDefinitions,
  canonicalAgentTaskToolDefinitions,
  resolveCanonicalAgentToolSurface,
} from './scopes'

function toolNames(tools: Array<{ name: string }>) {
  return tools.map((tool) => tool.name)
}

function acceptsPinnedResearchIdentity(
  tool: { inputSchema: Record<string, unknown> },
  input: Record<string, unknown>
): boolean {
  const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>
  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((key): key is string => typeof key === 'string')
    : []
  for (const key of ['capability_id', 'capability_version']) {
    if (required.includes(key) && !Object.prototype.hasOwnProperty.call(input, key)) return false
    if (properties[key]?.const !== input[key]) return false
  }
  return true
}

const tenantId = '10000000-0000-4000-8000-000000000001'

function contextReadGate(
  consumer: 'task' | 'chore',
  overrides: Partial<CanonicalAgentAtomicContextReadGate> = {}
): CanonicalAgentAtomicContextReadGate {
  const profile = overrides.profile ?? 'current'
  return {
    tenant_id: tenantId,
    consumer,
    profile,
    capability_id: 'atomic-context.read',
    capability_version: '1.0.0',
    cell_id: `au4.context-read.${profile.replace('_', '-')}.v1`,
    state: 'enabled',
    ...overrides,
  }
}

describe('Canonical agent runtime tool scopes', () => {
  it('keeps normal Chat compact and exposes only admitted Broker-owned semantic routes', () => {
    const names = toolNames(
      resolveCanonicalAgentToolSurface({
        sourceType: 'chat',
        capabilities: {
          chore_create_ready: true,
          toolBrokerHarnessReady: true,
          toolBrokerConnectorReadsReady: true,
          toolBrokerBriefReady: true,
          opportunityResearchReady: true,
          caseResearchReady: true,
          opportunityResearchChatBindingReady: true,
          caseResearchChatBindingReady: true,
        },
      }).tools
    )

    expect(names).toEqual(
      expect.arrayContaining([
        'get_my_capabilities',
        'chat_message_create',
        'connected_system_read',
        'connected_result_read',
        'connected_system_operations_list',
        'connected_record_find',
        'source_summary_create',
        'connected_search_status_read',
        'connected_search_cancel',
        'opportunity_research',
        'evidence_dossier_create',
      ])
    )
    expect(names).not.toEqual(
      expect.arrayContaining([
        'crm_contact_lookup_many',
        'crm_contact_search_text',
        'email_message_lookup_one',
        'email_message_search',
        'evidence_research_start',
        'item_open_questions_read',
        'uconnector_connection_action',
        'document_find',
        'document_text_read',
        'calendar_event_lookup_many',
        'web_search',
      ])
    )
  })

  it('makes Evidence Research selectable only through the explicit Chat-to-Research child binding', () => {
    const entry = getCanonicalAgentToolRegistryEntry('evidence_research_start')

    expect(entry.scopes).toEqual(['chat'])
    expect(getCanonicalAgentToolNamesForSource('chat')).toContain('evidence_research_start')
    expect(toolNames(resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools)).not.toContain(
      'evidence_research_start'
    )

    const tool = canonicalAgentNativeToolDefinitions.find(
      (definition) => definition.name === 'evidence_research_start'
    )
    expect(tool).toBeDefined()
    expect(entry.definition.description).toContain('opted-in detached Research child')
  })
  it('exposes artifact creation in Chat and Task, but not Chore', () => {
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools

    expect(toolNames(chat)).toContain('artifact_create')
    expect(toolNames(task)).toContain('artifact_create')
    expect(toolNames(chore)).not.toContain('artifact_create')
  })

  it('offers explicit Initiative creation only in Chat and keeps identity server-owned', () => {
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools
    const entry = getCanonicalAgentToolRegistryEntry('initiative_create')

    expect(toolNames(chat)).toContain('initiative_create')
    expect(toolNames(task)).not.toContain('initiative_create')
    expect(toolNames(chore)).not.toContain('initiative_create')
    expect(entry).toMatchObject({
      scopes: ['chat'],
      handlerKind: 'coreengine_intent',
      coreEngineIntent: 'initiative.create',
    })
    expect(entry.description).toContain('only when the user explicitly asks')
    expect(TOOL_DEFS.find((tool) => tool.tool_key === 'initiative_create')).toMatchObject({
      risk: 'mutation',
      requires: {
        source: ['canonical_agent_code_registry'],
        scopes: ['chat'],
      },
    })
    expect(exposedToolSchemas.initiative_create.safeParse({ name: 'New initiative' }).success).toBe(
      true
    )
    expect(
      exposedToolSchemas.initiative_create.safeParse({
        name: 'New initiative',
        definition: null,
        tenant_id: tenantId,
        hat_id: '10000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(false)
  })

  it('offers explicit Board creation only in Chat and keeps authority fields server-owned', () => {
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools
    const entry = getCanonicalAgentToolRegistryEntry('board_create')

    expect(toolNames(chat)).toContain('board_create')
    expect(toolNames(task)).not.toContain('board_create')
    expect(toolNames(chore)).not.toContain('board_create')
    expect(entry).toMatchObject({
      scopes: ['chat'],
      handlerKind: 'coreengine_intent',
      coreEngineIntent: 'boards.create',
    })
    expect(entry.description).toContain('only when the user explicitly asks')
    expect(TOOL_DEFS.find((tool) => tool.tool_key === 'board_create')).toMatchObject({
      risk: 'mutation',
      requires: {
        source: ['canonical_agent_code_registry'],
        scopes: ['chat'],
      },
    })
    expect(exposedToolSchemas.board_create.safeParse({ name: 'Partner follow-up' }).success).toBe(
      true
    )
    expect(
      exposedToolSchemas.board_create.safeParse({
        name: 'Partner follow-up',
        description: null,
        tenant_id: tenantId,
        actor_id: '10000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(false)
    expect(exposedToolSchemas.board_create.safeParse({ name: 'n'.repeat(181) }).success).toBe(false)
    expect(
      exposedToolSchemas.board_create.safeParse({
        name: 'Partner follow-up',
        description: 'd'.repeat(8_001),
      }).success
    ).toBe(false)
  })

  it('offers governed Board field changes only in Chat with server-owned authority and schema version', () => {
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools
    for (const [name, intent] of [
      ['board_field_create', 'boards.fields.create'],
      ['board_field_update', 'boards.fields.update'],
      ['board_field_archive', 'boards.fields.archive'],
      ['board_field_options_replace', 'boards.field_options.replace'],
    ] as const) {
      expect(toolNames(chat)).toContain(name)
      expect(toolNames(task)).not.toContain(name)
      expect(toolNames(chore)).not.toContain(name)
      const entry = getCanonicalAgentToolRegistryEntry(name)
      expect(entry).toMatchObject({
        scopes: ['chat'],
        handlerKind: 'coreengine_intent',
        coreEngineIntent: intent,
      })
      expect(entry.inputSchema.properties).not.toHaveProperty('expected_schema_version')
      expect(TOOL_DEFS.find((tool) => tool.tool_key === name)).toMatchObject({
        risk: 'mutation',
        requires: { source: ['canonical_agent_code_registry'], scopes: ['chat'] },
      })
    }
    expect(
      exposedToolSchemas.board_field_create.safeParse({
        entity_type_id: tenantId,
        key: 'priority',
        name: 'Priority',
        field_type: 'select',
        scope: 'object',
      }).success
    ).toBe(true)
    expect(
      exposedToolSchemas.board_field_create.safeParse({
        entity_type_id: tenantId,
        key: 'priority',
        name: 'Priority',
        field_type: 'select',
        scope: 'object',
        tenant_id: tenantId,
        confirmed: true,
      }).success
    ).toBe(false)
  })

  it('reuses existing type intent payloads in the existing board field tools and rejects invented envelopes', () => {
    const id = '40000000-0000-4000-8000-000000000001'
    for (const [tool, payload] of [
      ['board_field_create', { key: 'test_partner', name_singular: 'TEST 10.80 Partner', name_plural: 'Partners' }],
      ['board_field_update', { entity_type_id: id, name_singular: 'TEST 10.80 Partner changed' }],
      ['board_field_archive', { entity_type_id: id }],
    ] as const) {
      expect(exposedToolSchemas[tool].safeParse(payload).success).toBe(true)
      expect(exposedToolSchemas[tool].safeParse({ ...payload, confirmed: true }).success).toBe(false)
      expect(exposedToolSchemas[tool].safeParse({ ...payload, tenant_id: tenantId }).success).toBe(false)
      expect(exposedToolSchemas[tool].safeParse({ ...payload, target: 'type' }).success).toBe(false)
      expect(exposedToolSchemas[tool].safeParse({ operation: 'create_type', payload }).success).toBe(false)
      const properties = getCanonicalAgentToolRegistryEntry(tool)!.inputSchema.properties as Record<string, unknown>
      expect(properties).not.toHaveProperty('confirmed')
      expect(properties).not.toHaveProperty('expected_schema_version')
      expect(properties).not.toHaveProperty('operation')
    }
    expect(exposedToolSchemas.board_field_create.safeParse({ key: 'test_partner', name_singular: 'Partner' }).success).toBe(false)
  })

  it('offers explicit Task update/delete only in Chat with bounded model arguments', () => {
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools
    for (const [name, intent] of [
      ['task_update', 'tasks.update'],
      ['task_delete', 'tasks.delete'],
    ] as const) {
      expect(toolNames(chat)).toContain(name)
      expect(toolNames(task)).not.toContain(name)
      expect(toolNames(chore)).not.toContain(name)
      expect(getCanonicalAgentToolRegistryEntry(name)).toMatchObject({
        scopes: ['chat'],
        handlerKind: 'coreengine_intent',
        coreEngineIntent: intent,
      })
      expect(TOOL_DEFS.find((tool) => tool.tool_key === name)).toMatchObject({
        risk: 'mutation',
        requires: { source: ['canonical_agent_code_registry'], scopes: ['chat'] },
      })
    }
    expect(
      exposedToolSchemas.task_update.safeParse({ task_id: tenantId, priority: 'high' }).success
    ).toBe(true)
    expect(exposedToolSchemas.task_update.safeParse({ task_id: tenantId }).success).toBe(false)
    expect(
      exposedToolSchemas.task_update.safeParse({
        task_id: tenantId,
        due_date: '2026-10-02T10:00:00.000Z',
        board_id: '10000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(true)
    expect(
      exposedToolSchemas.task_update.safeParse({
        task_id: tenantId,
        priority: 'urgent',
        tenant_id: '10000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(false)
    expect(exposedToolSchemas.task_delete.safeParse({ task_id: tenantId }).success).toBe(true)
    expect(
      exposedToolSchemas.task_delete.safeParse({ task_id: tenantId, actor_id: tenantId }).success
    ).toBe(false)
  })

  it('exposes shared-work discovery and self-claim/release only to Task and Chore runtimes', () => {
    const chat = toolNames(resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools)
    const task = toolNames(resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools)
    const chore = toolNames(resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools)

    for (const [name, intent] of [
      ['team_work_discover', 'agent_coordination.work.discover'],
      ['team_work_claim', 'agent_coordination.work.claim'],
      ['team_work_release', 'agent_coordination.work.release'],
    ] as const) {
      expect(chat).not.toContain(name)
      expect(task).toContain(name)
      expect(chore).toContain(name)
      expect(getCanonicalAgentToolRegistryEntry(name)).toMatchObject({
        scopes: ['task', 'chore'],
        handlerKind: 'coreengine_intent',
        coreEngineIntent: intent,
      })
      expect(TOOL_DEFS.find((tool) => tool.tool_key === name)).toMatchObject({
        requires: { source: ['canonical_agent_code_registry'], scopes: ['task', 'chore'] },
      })
    }

    const claimDefinition = canonicalAgentNativeToolDefinitions.find(
      (tool) => tool.name === 'team_work_claim'
    )
    expect(claimDefinition?.inputSchema.properties).toHaveProperty('candidate_updated_at')
    expect(claimDefinition?.inputSchema.properties).toHaveProperty('candidate_assignment_version')
    expect(claimDefinition?.inputSchema.properties).toHaveProperty('candidate_team_config_version')
    expect(claimDefinition?.inputSchema.properties).not.toHaveProperty('expected_updated_at')
  })

  it('offers exact contact lookup and explicit contact writes only in Chat', () => {
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools
    const chatNames = toolNames(chat)

    expect(chatNames).toEqual(
      expect.arrayContaining(['crm_contact_lookup_one', 'crm_contact_create', 'crm_contact_update', 'crm_contact_trash', 'crm_contact_merge'])
    )
    for (const name of ['crm_contact_create', 'crm_contact_update', 'crm_contact_trash', 'crm_contact_merge']) {
      expect(toolNames(task)).not.toContain(name)
      expect(toolNames(chore)).not.toContain(name)
      expect(
        getCanonicalAgentToolRegistryEntry(name as ExposedCanonicalAgentToolName)
      ).toMatchObject({
        scopes: ['chat'],
        handlerKind: 'canonical_agent_native',
      })
      expect(
        getCanonicalAgentToolRegistryEntry(name as ExposedCanonicalAgentToolName).description
      ).toContain('only when the user explicitly asks')
      expect(TOOL_DEFS.find((tool) => tool.tool_key === name)).toMatchObject({
        risk: 'mutation',
        requires: {
          source: ['canonical_agent_code_registry'],
          scopes: ['chat'],
        },
      })
    }

    expect(
      exposedToolSchemas.crm_contact_create.safeParse({
        first_name: 'Ada',
        last_name: 'Lovelace',
        email: 'ada@example.test',
        phone: '+43 1 234',
        notes: 'Met at a conference.',
      }).success
    ).toBe(true)
    expect(
      exposedToolSchemas.crm_contact_create.safeParse({
        first_name: 'Ada',
        tenant_id: tenantId,
        actor_id: '10000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(false)

    expect(
      exposedToolSchemas.crm_contact_update.safeParse({
        contact_id: tenantId,
        record_version: 4,
        email: 'ada@example.test',
      }).success
    ).toBe(true)
    expect(
      exposedToolSchemas.crm_contact_update.safeParse({
        contact_id: tenantId,
        email: 'ada@example.test',
      }).success
    ).toBe(false)
    expect(
      exposedToolSchemas.crm_contact_update.safeParse({
        contact_id: tenantId,
        company_id: '10000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(true)
    expect(
      exposedToolSchemas.crm_contact_update.safeParse({
        contact_id: tenantId,
        record_version: 4,
      }).success
    ).toBe(false)
  })

  it('fails closed on native research when graph binding or the durable Chat harness is absent', () => {
    const missingBinding = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: {
        toolBrokerHarnessReady: true,
        opportunityResearchReady: true,
        caseResearchReady: true,
      },
    })
    const missingHarness = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: {
        toolBrokerHarnessReady: false,
        opportunityResearchReady: true,
        caseResearchReady: true,
        opportunityResearchChatBindingReady: true,
        caseResearchChatBindingReady: true,
      },
    })

    for (const resolution of [missingBinding, missingHarness]) {
      expect(toolNames(resolution.tools)).not.toEqual(
        expect.arrayContaining(['opportunity_research', 'evidence_dossier_create'])
      )
      expect(resolution.gatedTools.map((entry) => entry.tool)).toEqual(
        expect.arrayContaining(['opportunity_research', 'evidence_dossier_create'])
      )
    }
  })

  it('projects exact native research identities only into Chat definitions', () => {
    const chatTools = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: {
        toolBrokerHarnessReady: true,
        opportunityResearchReady: true,
        caseResearchReady: true,
        opportunityResearchChatBindingReady: true,
        caseResearchChatBindingReady: true,
      },
    }).tools
    const identities = [
      ['opportunity_research', 'opportunity.research'],
      ['evidence_dossier_create', 'case.research'],
    ] as const

    for (const [toolName, capabilityId] of identities) {
      const tool = chatTools.find((candidate) => candidate.name === toolName)!
      const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>
      expect(properties.capability_id?.const).toBe(capabilityId)
      expect(properties.capability_version?.const).toBe('1.0.0')
      expect(tool.inputSchema.required).toEqual(
        expect.arrayContaining(['capability_id', 'capability_version'])
      )
      expect(acceptsPinnedResearchIdentity(tool, {})).toBe(false)
      expect(
        acceptsPinnedResearchIdentity(tool, {
          capability_id: 'retired.research',
          capability_version: '1.0.0',
        })
      ).toBe(false)
      expect(
        acceptsPinnedResearchIdentity(tool, {
          capability_id: capabilityId,
          capability_version: '2.0.0',
        })
      ).toBe(false)
      expect(
        acceptsPinnedResearchIdentity(tool, {
          capability_id: capabilityId,
          capability_version: '1.0.0',
        })
      ).toBe(true)
    }

    const taskResearchTools = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      capabilities: { opportunityResearchReady: true, caseResearchReady: true },
    }).tools.filter(
      (candidate) => candidate.name === 'opportunity_research' || candidate.name === 'evidence_dossier_create'
    )
    const choreResearchTools = resolveCanonicalAgentToolSurface({
      sourceType: 'chore',
      capabilities: { opportunityResearchReady: true, caseResearchReady: true },
    }).tools.filter(
      (candidate) => candidate.name === 'opportunity_research' || candidate.name === 'evidence_dossier_create'
    )
    expect(toolNames(taskResearchTools)).toEqual(
      expect.arrayContaining(['opportunity_research', 'evidence_dossier_create'])
    )
    expect(toolNames(choreResearchTools)).toContain('opportunity_research')
    expect(toolNames(choreResearchTools)).not.toContain('evidence_dossier_create')

    for (const tool of [...taskResearchTools, ...choreResearchTools]) {
      const properties = tool.inputSchema.properties as Record<string, unknown>
      const required = Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : []
      expect(properties).not.toHaveProperty('capability_id')
      expect(properties).not.toHaveProperty('capability_version')
      expect(required).not.toContain('capability_id')
      expect(required).not.toContain('capability_version')
    }
  })

  it('keeps source adapters available to task and chore workers', () => {
    const taskNames = toolNames(canonicalAgentTaskToolDefinitions)
    const choreNames = toolNames(canonicalAgentChoreToolDefinitions)
    const expected = [
      'crm_contact_lookup_one',
      'email_message_lookup_one',
      'email_message_search',
      'email_thread_lookup_one',
      'email_thread_lookup_many',
      'email_thread_search_text',
      'document_find',
      'document_text_read',
    ]

    expect(taskNames).toEqual(expect.arrayContaining(expected))
    expect(choreNames).toEqual(expect.arrayContaining(expected))
  })

  it('exposes task creation and checklist delegation in task sessions', () => {
    const names = toolNames(
      resolveCanonicalAgentToolSurface({
        sourceType: 'task',
        capabilities: { webSearchAvailable: true },
      }).tools
    )
    expect(names).toEqual(expect.arrayContaining(['task_create', 'task_subtask_create']))
  })

  it('keeps subprocess creation hidden until the chat, task, or chore source is explicitly ready', () => {
    const disabled = resolveCanonicalAgentToolSurface({ sourceType: 'task' })
    const enabled = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      capabilities: { subprocessCreationReady: true },
    })
    const disabledChat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' })
    const enabledChat = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: { subprocessCreationReady: true },
    })

    expect(toolNames(disabled.tools)).not.toContain('helper_run_start')
    expect(disabled.gatedTools).toContainEqual(
      expect.objectContaining({
        tool: 'helper_run_start',
        reason: 'subprocess_creation_unavailable',
      })
    )
    expect(toolNames(enabled.tools)).toContain('helper_run_start')
    expect(toolNames(disabledChat.tools)).not.toContain('helper_run_start')
    expect(disabledChat.gatedTools).toContainEqual(
      expect.objectContaining({
        tool: 'helper_run_start',
        reason: 'subprocess_creation_unavailable',
      })
    )
    expect(toolNames(enabledChat.tools)).toContain('helper_run_start')
  })

  it('keeps subprocess cancellation hidden by default and exposes it only to a ready task or chore worker', () => {
    const disabled = resolveCanonicalAgentToolSurface({ sourceType: 'task' })
    const enabledTask = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      capabilities: { subprocessCreationReady: true },
    })
    const enabledChore = resolveCanonicalAgentToolSurface({
      sourceType: 'chore',
      capabilities: { subprocessCreationReady: true },
    })

    expect(toolNames(disabled.tools)).not.toContain('helper_run_cancel')
    expect(disabled.gatedTools).toContainEqual(
      expect.objectContaining({
        tool: 'helper_run_cancel',
        reason: 'subprocess_cancellation_unavailable',
      })
    )
    expect(toolNames(enabledTask.tools)).toContain('helper_run_cancel')
    expect(toolNames(enabledChore.tools)).toContain('helper_run_cancel')
    expect(
      toolNames(
        resolveCanonicalAgentToolSurface({
          sourceType: 'chat',
          capabilities: { subprocessCreationReady: true },
        }).tools
      )
    ).not.toContain('helper_run_cancel')
  })

  it('keeps employee mailbox hidden until its complete gate is ready', () => {
    const disabled = resolveCanonicalAgentToolSurface({ sourceType: 'task' })
    const enabled = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      capabilities: { employeeMailboxReady: true },
    })

    expect(toolNames(disabled.tools)).not.toContain('team_message_send')
    expect(disabled.gatedTools).toContainEqual(
      expect.objectContaining({
        tool: 'team_message_send',
        reason: 'employee_mailbox_unavailable',
      })
    )
    expect(toolNames(enabled.tools)).toContain('team_message_send')
    expect(toolNames(resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools)).not.toContain(
      'team_message_send'
    )
  })

  it('gates calendar tools when a task or chore source has no active user', () => {
    const resolution = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      capabilities: { hasActiveUser: false },
    })
    expect(toolNames(resolution.tools)).not.toContain('calendar_event_lookup_many')
    expect(resolution.gatedTools).toContainEqual(
      expect.objectContaining({
        tool: 'calendar_event_lookup_many',
        reason: 'active_user_required',
      })
    )
  })

  it('never exposes direct item_open_questions_read to Chat and requires an exact task/chore cell', () => {
    const chat = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      tenantId,
      capabilities: {
        atomicContextReadGates: [
          {
            ...contextReadGate('task'),
            consumer: 'chat',
            cell_id: 'au4.context-read.current.v1',
          },
        ],
      },
    })
    const task = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      tenantId,
      capabilities: { atomicContextReadGates: [contextReadGate('task')] },
    })

    expect(toolNames(chat.tools)).not.toContain('item_open_questions_read')
    expect(toolNames(task.tools)).toContain('item_open_questions_read')
  })

  it('exposes proposal-only external writes only to an explicitly ready Chat runtime', () => {
    const disabled = resolveCanonicalAgentToolSurface({ sourceType: 'chat' })
    const enabled = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: { toolBrokerControlledWritesReady: true },
    })

    expect(toolNames(disabled.tools)).not.toContain('connected_change_propose')
    expect(disabled.gatedTools).toContainEqual(
      expect.objectContaining({
        tool: 'connected_change_propose',
        reason: 'tool_broker_controlled_writes_unavailable',
      })
    )
    expect(toolNames(enabled.tools)).toContain('connected_change_propose')
    expect(toolNames(canonicalAgentTaskToolDefinitions)).not.toContain(
      'connected_change_propose'
    )
  })

  it('requires the durable Broker session harness for every Broker read', () => {
    const disabled = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: {
        toolBrokerHarnessReady: false,
        toolBrokerConnectorReadsReady: false,
      },
    })
    const internal = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: {
        toolBrokerHarnessReady: true,
        toolBrokerConnectorReadsReady: false,
      },
    })
    const connectorWithoutHarness = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: {
        toolBrokerHarnessReady: false,
        toolBrokerConnectorReadsReady: true,
      },
    })

    expect(toolNames(disabled.tools)).not.toContain('connected_system_read')
    expect(toolNames(internal.tools)).toContain('connected_system_read')
    expect(toolNames(connectorWithoutHarness.tools)).not.toContain('connected_system_read')
  })

  it('exposes multi-source briefs only when durable readiness is explicit', () => {
    const disabled = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: { toolBrokerBriefReady: false },
    })
    const enabled = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      capabilities: { toolBrokerBriefReady: true },
    })
    expect(toolNames(disabled.tools)).not.toContain('source_summary_create')
    expect(toolNames(enabled.tools)).toContain('source_summary_create')
  })

  it.each([
    ['providers', true, 'determined', 'available', ['web_search', 'web_page_read'], []],
    ['empty', false, 'determined', 'withheld', ['web_page_read'], ['web_search']],
    [
      'undetermined',
      true,
      'undetermined',
      'available_unverified',
      ['web_search', 'web_page_read'],
      [],
    ],
  ] as const)(
    'projects the %s Public Web readiness pole into the exact Task surface',
    (_pole, webSearchAvailable, probeStatus, decision, expectedTools, expectedWithheld) => {
      const resolution = resolveCanonicalAgentToolSurface({
        sourceType: 'task',
        capabilities: {
          webSearchAvailable,
          publicWebSearchReadiness: {
            capability: 'public_web_search_provider_readiness',
            label: 'Public Web Search',
            probe_status: probeStatus,
            decision,
          },
        },
      })
      const publicWebTools = toolNames(resolution.tools).filter(
        (name) => name === 'web_search' || name === 'web_page_read'
      )
      const publicWebWithheld = resolution.gatedTools
        .filter((entry) => entry.tool === 'web_search' || entry.tool === 'web_page_read')
        .map((entry) => entry.tool)

      expect(publicWebTools).toEqual(expectedTools)
      expect(publicWebWithheld).toEqual(expectedWithheld)
    }
  )

  it('resolves canonical contracts and aliases from one registry', () => {
    const contract = getCanonicalAgentToolContract('document_find')
    const aliases = getCanonicalAgentToolAliases()

    expect(contract.description).toContain('Discover tenant-scoped PDF/document assets')
    expect(contract.definition.description).toBe(contract.description)
    expect(aliases.get('tasks_create')).toBe('task_create')
    expect(aliases.get('tasks.subtask.create')).toBe('task_subtask_create')
  })

  it('exposes DAM placement as a chat-only native mutation with action-specific inputs', () => {
    const entry = getCanonicalAgentToolRegistryEntry('document_place')
    const chat = resolveCanonicalAgentToolSurface({ sourceType: 'chat' }).tools
    const task = resolveCanonicalAgentToolSurface({ sourceType: 'task' }).tools
    const chore = resolveCanonicalAgentToolSurface({ sourceType: 'chore' }).tools
    const assetId = '10000000-0000-4000-8000-000000000001'
    const folderId = '20000000-0000-4000-8000-000000000001'

    expect(entry.scopes).toEqual(['chat'])
    expect(entry.handlerKind).toBe('canonical_agent_native')
    expect(entry.metadata).toMatchObject({ side_effects: true, idempotent: true })
    expect(toolNames(chat)).toContain('document_place')
    expect(toolNames(task)).not.toContain('document_place')
    expect(toolNames(chore)).not.toContain('document_place')
    expect(
      exposedToolSchemas.document_place.safeParse({
        action: 'place',
        asset_id: assetId,
        folder_id: folderId,
      }).success
    ).toBe(true)
    expect(
      exposedToolSchemas.document_place.safeParse({
        action: 'move',
        asset_id: assetId,
        folder_id: folderId,
      }).success
    ).toBe(false)
    expect(
      exposedToolSchemas.document_place.safeParse({
        action: 'link',
        asset_id: assetId,
        entity_type: 'company',
        entity_id: folderId,
      }).success
    ).toBe(false)
  })

  it('mirrors canonical task tools into the DB catalog source list', () => {
    const keys = TOOL_DEFS.map((tool) => tool.tool_key)
    expect(keys).toEqual(
      expect.arrayContaining(['task_create', 'task_subtask_create', 'task_result_create'])
    )
  })
})

/*
 * PPW-101-T01 / T02(scopes) — rename-surface + intent identity.
 * The canonical task-result trio is available in Chat for the native artifact handoff and remains
 * available to Task runs; Chore stays excluded. Legacy names remain retired and aliases resolve
 * only toward the canonical registry entries.
 */
// PPW-101-SED-EXEMPT begin (legacy vocabulary on purpose)
const NEW_TASK_RESULT_TOOLS = ['task_result_create', 'task_result_update', 'task_result_finalize']
const LEGACY_TASK_RESULT_TOOLS = [
  'workspace_artifact_create',
  'workspace_artifact_update',
  'workspace_artifact_finalize',
]

function countName(names: string[], name: string): number {
  return names.filter((entry) => entry === name).length
}
// PPW-101-SED-EXEMPT end

describe('PPW-101-T01 task result rename surface', () => {
  it.each([
    ['chat', 1],
    ['task', 1],
    ['chore', 0],
  ] as const)(
    'keeps the %s surface at %i hit(s) per canonical task-result tool and zero per legacy name',
    (sourceType, expectedCount) => {
      const names = toolNames(resolveCanonicalAgentToolSurface({ sourceType }).tools)
      for (const legacy of LEGACY_TASK_RESULT_TOOLS) {
        expect(countName(names, legacy)).toBe(0)
      }
      for (const name of NEW_TASK_RESULT_TOOLS) {
        expect(countName(names, name)).toBe(expectedCount)
      }
    }
  )

  it('carries the renamed trio exactly once through the task wrapper and the native registry', () => {
    const taskNames = toolNames(canonicalAgentTaskToolDefinitions)
    const nativeNames = toolNames(canonicalAgentNativeToolDefinitions)
    for (const name of NEW_TASK_RESULT_TOOLS) {
      expect(countName(taskNames, name)).toBe(1)
      expect(countName(nativeNames, name)).toBe(1)
    }
    for (const legacy of LEGACY_TASK_RESULT_TOOLS) {
      expect(countName(taskNames, legacy)).toBe(0)
      expect(countName(nativeNames, legacy)).toBe(0)
    }
  })

  it('retires the legacy names from exposedToolSchemas and carries the renamed keys', () => {
    const keys = Object.keys(exposedToolSchemas)
    for (const name of NEW_TASK_RESULT_TOOLS) {
      expect(countName(keys, name)).toBe(1)
    }
    for (const legacy of LEGACY_TASK_RESULT_TOOLS) {
      expect(keys).not.toContain(legacy)
    }
  })

  it('resolves every tasks.result alias onto the renamed canonical name, never the reverse', () => {
    const aliases = getCanonicalAgentToolAliases()
    expect(aliases.get('tasks.result.create')).toBe('task_result_create')
    expect(aliases.get('tasks.result.update')).toBe('task_result_update')
    expect(aliases.get('tasks.result.finalize')).toBe('task_result_finalize')
    for (const canonical of aliases.values()) {
      expect(LEGACY_TASK_RESULT_TOOLS).not.toContain(canonical)
    }
    for (const [key, canonical] of aliases) {
      if (key.startsWith('workspace_artifact_')) {
        expect(key.replace('workspace_artifact_', 'task_result_')).toBe(canonical)
      }
    }
  })

  it('mirrors the renamed task tools into the DB catalog source list with no legacy survivors', () => {
    const keys = TOOL_DEFS.map((tool) => tool.tool_key)
    expect(keys).toEqual(expect.arrayContaining([...NEW_TASK_RESULT_TOOLS]))
    for (const legacy of LEGACY_TASK_RESULT_TOOLS) {
      expect(keys).not.toContain(legacy)
    }
  })
})

describe('PPW-101-T02 task-result entries keep their tasks.result intent and authorized scopes', () => {
  it.each([
    ['task_result_create', 'tasks.result.create'],
    ['task_result_update', 'tasks.result.update'],
    ['task_result_finalize', 'tasks.result.finalize'],
  ] as const)(
    'binds %s to intent %s on the coreengine handler with Chat and Task scopes',
    (toolName, intent) => {
      const entry = getCanonicalAgentToolRegistryEntry(toolName)
      expect(entry.coreEngineIntent).toBe(intent)
      expect(entry.handlerKind).toBe('coreengine_intent')
      expect(entry.scopes).toEqual(['chat', 'task'])
    }
  )

  it('leaves the legacy name unresolvable in the registry after the cutover', () => {
    // Compat liegt an der Policy-/Executor-Grenze, nicht in der Registry: eine
    // Legacy-Zweitregistrierung würde den Doppel-Dispatch-Pfad von PPW-101-T03 wieder öffnen.
    for (const legacy of LEGACY_TASK_RESULT_TOOLS) {
      expect(() =>
        getCanonicalAgentToolRegistryEntry(legacy as ExposedCanonicalAgentToolName)
      ).toThrow(/entry not found/u)
    }
  })
})
