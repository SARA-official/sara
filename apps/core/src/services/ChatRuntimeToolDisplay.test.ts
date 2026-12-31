import { describe, expect, it } from 'vitest'
import { CHAT_TOOL_DISPLAY_KEY_BY_NAME, DISPLAY_KEYS } from '@sara/contracts'
import { canonicalAgentChatToolNames } from '../ai-employees/canonical/tools/surfaces/resolver'
import {
  CHAT_RUNTIME_SYNTHETIC_TOOL_NAMES,
  chatToolDisplayKey,
  chatToolProgressKey,
  chatToolRequestedSource,
  chatToolSourceFromParams,
  chatToolSourceFromResult,
  chatToolSourceParams,
  describeChatToolActivity,
  normalizeChatToolName,
  settleDeliveredChatTrace,
  workspaceReadActivityParams,
} from './ChatRuntimeToolDisplay'

describe('describeChatToolActivity', () => {
  it('uses the same activity text for stored steps under the previous registry name', () => {
    const historical = { tool_key: 'tool_broker_read', input_json: { capability_id: 'dolibarr.invoice.semantic' } }
    expect(workspaceReadActivityParams(historical.tool_key, historical.input_json))
      .toEqual(workspaceReadActivityParams('connected_system_read', historical.input_json))
    expect(describeChatToolActivity(historical.tool_key, historical.input_json))
      .toEqual(describeChatToolActivity('connected_system_read', historical.input_json))
  })

  it('resolves requested source only from an unambiguous admitted run binding', () => {
    const refs = [{ id: 'dolibarr.invoice.semantic', version: '1.0.0',
      provider: 'dolibarr', connection_id: 'dolibarr-account' }]
    const payload = { capability_id: refs[0].id, provider: 'sevdesk', status_message: 'sevDesk' }
    expect(chatToolRequestedSource('connected_system_read', payload, refs)).toEqual({
      provider: 'dolibarr', capability_id: refs[0].id, capability_version: '1.0.0',
      connection_id: 'dolibarr-account', phase: 'requested',
    })
    const ambiguous = [...refs, { ...refs[0], connection_id: 'other-account' }]
    expect(chatToolRequestedSource('connected_system_read', payload, ambiguous)).toBeNull()
    expect(chatToolRequestedSource('connected_system_read', { ...payload,
      connection_id: 'other-account' }, ambiguous)?.connection_id).toBe('other-account')
    expect(chatToolRequestedSource('connected_system_read', { provider: 'sevdesk' }, refs)).toBeNull()
    expect(chatToolRequestedSource('connected_system_read', payload, [])).toBeNull()
  })

  it('describes batch search across uploaded files in human terms', () => {
    expect(
      describeChatToolActivity('document_text_search', {
        assets: [{ asset_id: 'asset-1' }, { asset_id: 'asset-2' }],
        query: 'SK',
      })
    ).toEqual({
      label: 'Searching uploaded files',
      detail: '2 files · search "SK"',
      progressKey: 'asset_text:search_many',
      displayKey: 'chat.tools.assetTextSearchMany',
    })
  })

  it('maps every canonical chat tool to a registered display key', () => {
    for (const toolName of canonicalAgentChatToolNames) {
      const displayKey = chatToolDisplayKey(toolName)
      expect(displayKey, toolName).not.toBeNull()
      expect(DISPLAY_KEYS, toolName).toContain(displayKey)
      expect(CHAT_TOOL_DISPLAY_KEY_BY_NAME, toolName).toHaveProperty(toolName, displayKey)
    }
  })

  it('registers trash and merge as readable contact activities', () => {
    for (const [name, label, displayKey] of [
      ['crm_contact_trash', 'Moving contact to Trash', 'chat.tools.crmContactTrash'],
      ['crm_contact_merge', 'Merging contacts', 'chat.tools.crmContactMerge'],
    ]) {
      expect(canonicalAgentChatToolNames).toContain(name)
      expect(describeChatToolActivity(name)).toMatchObject({ label, displayKey })
      expect(DISPLAY_KEYS).toContain(displayKey)
      expect(CHAT_TOOL_DISPLAY_KEY_BY_NAME).toHaveProperty(name, displayKey)
    }
  })

  it('describes first-level Workspace Note writes without connector language', () => {
    expect(describeChatToolActivity('note_create')).toMatchObject({
      label: 'Creating note',
      displayKey: 'chat.tools.noteCreate',
    })
    expect(describeChatToolActivity('note_append')).toMatchObject({
      label: 'Appending to note',
      displayKey: 'chat.tools.noteAppend',
    })
  })

  it('maps every synthetic chat runtime tool to a registered display key', () => {
    for (const toolName of CHAT_RUNTIME_SYNTHETIC_TOOL_NAMES) {
      const displayKey = chatToolDisplayKey(toolName)
      expect(displayKey, toolName).not.toBeNull()
      expect(DISPLAY_KEYS, toolName).toContain(displayKey)
    }
  })

  it('emits the canonical tool key while preserving explicit evidence-research progress', () => {
    const emittedProgressKey = chatToolProgressKey('chat_message_create', null)
    expect(emittedProgressKey).toBe('chat.tools.chatMessageCreate')
    expect(DISPLAY_KEYS).toContain(emittedProgressKey)

    expect(
      chatToolProgressKey('evidence_research_start', 'chat.research.progress.coverage')
    ).toBe('chat.research.progress.coverage')
    expect(chatToolProgressKey('foreign_runtime_tool', null)).toBeNull()
    expect(chatToolProgressKey('foreign_runtime_tool', 'unknown')).toBeNull()
  })

  it('uses the reply activity label instead of a previous step status', () => {
    const payload = { status_message: 'Searching the files' }
    for (const phase of ['started', 'completed', 'errored'] as const) {
      expect(workspaceReadActivityParams('chat_message_create', payload, phase)).toEqual({})
    }
    expect(describeChatToolActivity('chat_message_create', payload, null, 'completed'))
      .toMatchObject({ label: 'Writing reply' })
    expect(describeChatToolActivity('chat_message_create', payload, null, 'completed').label)
      .toBe(describeChatToolActivity('chat_message_create', {}, null, 'completed').label)
    expect(workspaceReadActivityParams('task_create', { status_message: 'x' }, 'completed'))
      .toEqual({ status_message: 'x' })
  })

  it('describes Evidence Research status inspection with a registered display label', () => {
    expect(describeChatToolActivity('evidence_research_status_read')).toMatchObject({
      label: 'Checking research status',
      displayKey: 'chat.tools.workspaceEvidenceResearchStatus',
    })
  })

  it('rejects missing tool names instead of inventing an unknown fallback', () => {
    expect(normalizeChatToolName(undefined)).toBeNull()
    expect(normalizeChatToolName('   ')).toBeNull()
    expect(normalizeChatToolName(' chat_message_create ')).toBe('chat_message_create')
  })

  it('describes semantic external write proposals as confirmation preparation', () => {
    expect(
      describeChatToolActivity('connected_change_propose', {
        intent: 'Mark the selected deal as won.',
        connection: { connection_name: 'Pipedrive' },
        resource: { resource_key: 'deals' },
        operation: { role: 'update' },
      })
    ).toMatchObject({
      label: 'Preparing external change for human confirmation',
      detail: expect.stringContaining('Pipedrive'),
      progressKey: 'tool_broker:write_proposal_create',
    })
  })

  it('keeps a trusted Dolibarr request visible despite model-authored sevDesk text', () => {
    const source = {
      provider: 'dolibarr', capability_id: 'dolibarr.invoice.semantic',
      capability_version: '1.0.0', connection_id: 'dolibarr-1', phase: 'requested' as const,
    }
    expect(describeChatToolActivity('connected_system_read', {
      status_message: 'Ich suche in sevDesk',
    }, source)).toMatchObject({
      label: 'Reading workspace data (Dolibarr)',
      detail: 'Ich suche in sevDesk',
    })
    expect(chatToolSourceFromParams(chatToolSourceParams(source))).toEqual(source)
  })

  it('does not promote model provider prose when an old Broker step has no trusted source', () => {
    expect(describeChatToolActivity('connected_system_read', {
      status_message: 'Ich suche in sevDesk',
      capability_id: 'dolibarr.invoice.semantic',
    })).toMatchObject({
      label: 'Reading workspace data',
      detail: 'Ich suche in sevDesk',
    })
  })

  it('confirms the actual Broker provider from a nested stored result and typed error only', () => {
    const requested = {
      provider: 'dolibarr', capability_id: 'dolibarr.invoice.semantic',
      capability_version: '1.0.0', connection_id: 'dolibarr-1', phase: 'requested' as const,
    }
    expect(chatToolSourceFromResult({ tool_result: JSON.stringify({
      capability: { id: 'moco.invoice.semantic', version: '2.0.0' },
      result: { provenance: { provider: 'moco', connection_ref: 'moco-1' } },
    }) }, requested)).toEqual({
      provider: 'moco', capability_id: 'moco.invoice.semantic', capability_version: '2.0.0',
      connection_id: 'moco-1', phase: 'confirmed',
    })
    expect(chatToolSourceFromResult(JSON.stringify({
      error_code: 'UPSTREAM_UNAVAILABLE',
      detected: { tool_broker_error: { provider: 'dolibarr' } },
    }), requested)).toEqual({ ...requested, phase: 'confirmed' })
    expect(chatToolSourceFromResult({ status_message: 'sevDesk succeeded' }, requested)).toBeNull()
  })

  it('describes missing external reference resolution as a broader search adjustment', () => {
    const display = describeChatToolActivity('uconnector_connection_action', {
      action: 'resolve_reference',
      connection_keyword: 'pipedrive',
      search: 'SIMStation GmbH Hr. Schuhfleck',
    })

    expect(display.label).toBe('Adjusting external search')
    expect(display.progressKey).toBe('uconnector:resolve_reference')
    expect(display.detail).toContain('No exact #id was provided')
  })

  it('describes exact external reference resolution', () => {
    const display = describeChatToolActivity('uconnector_connection_action', {
      action: 'resolve_reference',
      connection_keyword: 'pipedrive',
      target_external_id: '306',
    })

    expect(display.label).toBe('Resolving external reference')
    expect(display.progressKey).toBe('uconnector:resolve_reference')
    expect(display.detail).toContain('#306')
  })

  it('describes external note searches', () => {
    const display = describeChatToolActivity('uconnector_connection_action', {
      action: 'execute_read_operation',
      connection_keyword: 'pipedrive',
      resource_key: 'notes',
      operation_keyword: 'getNotes',
      search: 'Fabian',
    })

    expect(display.label).toBe('Searching external notes')
    expect(display.progressKey).toBe('uconnector:execute_read_operation:notes:notes')
    expect(display.detail).toContain('search "Fabian"')
  })

  it('describes linked deal timeline reads', () => {
    const display = describeChatToolActivity('uconnector_connection_action', {
      action: 'execute_read_operation',
      connection_keyword: 'pipedrive',
      resource_key: 'deals',
      operation_path: '/deals/{deal_id}/flow',
      path_params: { deal_id: 112 },
    })

    expect(display.label).toBe('Reading linked deal timeline')
    expect(display.progressKey).toBe('uconnector:execute_read_operation:deals:timeline')
    expect(display.detail).toContain('#112')
  })

  it('describes linked deal follow-up reads', () => {
    expect(
      describeChatToolActivity('uconnector_connection_action', {
        action: 'execute_read_operation',
        resource_key: 'deals',
        operation_keyword: 'getDealMailMessages',
      }).label
    ).toBe('Checking linked emails')

    expect(
      describeChatToolActivity('uconnector_connection_action', {
        action: 'execute_read_operation',
        resource_key: 'deals',
        operation_keyword: 'getDealFiles',
      }).label
    ).toBe('Checking linked files')

    expect(
      describeChatToolActivity('uconnector_connection_action', {
        action: 'execute_read_operation',
        resource_key: 'deals',
        operation_keyword: 'getDealParticipants',
      }).label
    ).toBe('Checking deal participants')
  })
})


it.each(['sara', 'SARA'])('uses the real native workspace activity rather than provider %s', provider => {
  const source = { provider, capability_id: 'workspace.read', capability_version: '2.0.0', connection_id: 'sara', phase: 'confirmed' as const }
  const display = describeChatToolActivity('workspace_read', { domain: 'task', status_message: 'Ich prüfe deine offenen Aufgaben.' }, source)
  expect(display.label).toBe('Ich prüfe deine offenen Aufgaben.')
  expect(chatToolSourceFromParams(chatToolSourceParams(source))).toEqual(source)
})
it('keeps an internal provider token out of the status_message fallback too', () => {
  expect(describeChatToolActivity('workspace_read', { status_message: 'sara' }, {
    provider: 'sara', capability_id: 'workspace.read', capability_version: '2.0.0', connection_id: 'sara', phase: 'confirmed',
  }).label).toBe('Reading workspace data')
})


it('does not promote an unregistered provider namespace to an activity label', () => {
  expect(describeChatToolActivity('workspace_read', { status_message: 'internal_plugin.namespace' }, {
    provider: 'internal_plugin.namespace', capability_id: 'plugin.read', capability_version: '1.0.0', connection_id: 'plugin-1', phase: 'confirmed',
  }).label).toBe('Reading workspace data')
})
it('uses a meaningful neutral label when no readable tool label has been registered', () => {
  expect(describeChatToolActivity('internal_unknown_step').label).toBe('Working on the current step')
})

describe('settleDeliveredChatTrace', () => {
  const open = { status: 'running' as const, currentLabel: 'Writing reply',
    currentPhase: 'started' as const, log: [{ tool_name: 'chat_message_create' }] }

  it('closes the open reply step on a persisted assistant reply', () => {
    expect(settleDeliveredChatTrace(open)).toEqual({
      status: 'complete', currentLabel: 'Reply delivered', currentPhase: 'completed',
      log: [{ tool_name: 'chat_message_create' }],
    })
  })

  it('replaces a completed reply write label without rewriting its history', () => {
    const log = [{ tool_name: 'chat_message_create', phase: 'completed', status: 'complete', label: 'Writing reply' }]
    const trace = { ...open, status: 'complete' as const, currentPhase: 'completed' as const, log }
    expect(settleDeliveredChatTrace(trace)).toEqual({ ...trace, currentLabel: 'Reply delivered' })
    expect(log[0].label).toBe('Writing reply')
    const failed = { ...trace, status: 'error' as const, currentPhase: 'errored' as const }
    expect(settleDeliveredChatTrace(failed)).toBe(failed)
  })

  it('leaves other terminal traces untouched', () => {
    const complete = { status: 'complete' as const, currentLabel: 'Reading emails', currentPhase: 'completed' as const }
    expect(settleDeliveredChatTrace(complete)).toBe(complete)
    const failed = { status: 'error' as const, currentLabel: null, currentPhase: 'errored' as const }
    expect(settleDeliveredChatTrace(failed)).toBe(failed)
  })
})
