import { describe, expect, it } from 'vitest'

import {
  buildModelGuidedChatToolIntentResolution,
  ChatToolIntentResolver,
  type ChatToolIntentResolverInput,
} from './ChatToolIntentResolver'

function input(overrides: Partial<ChatToolIntentResolverInput> = {}): ChatToolIntentResolverInput {
  return {
    tenantId: 'tenant-1',
    userId: 'user-1',
    agentId: 'agent-1',
    chatThreadId: 'thread-1',
    chatTurnId: 'turn-1',
    agentSessionId: 'session-1',
    sourceMessageId: 'message-1',
    userText: 'Was findest du in meinen Daten zum Thema Eisenbahnwagons?',
    selectedToolHints: [],
    availableNativeToolNames: ['connected_system_read'],
    modelManifest: {
      capabilities: [
        {
          id: 'moco.invoice.semantic',
          version: '2.0.0',
          provider: 'moco',
          entities: ['invoice'],
          modes: ['latest_n', 'search', 'get_detail'],
          available: true,
          unavailable_reason: null,
          connection: { id: 'connection-moco', display_name: 'MOCO' },
          rollout: { execution_allowed: true },
          binding: {
            capability_id: 'moco.invoice.semantic',
            capability_version: '2.0.0',
            provider: 'moco',
            adapter_id: 'moco.invoice.semantic',
            adapter_version: '2.0.0',
            connection_id: 'connection-moco',
            resource_id: 'resource-invoices',
          },
          invocation: {
            tool: 'connected_system_read',
            capability_id: 'moco.invoice.semantic',
            capability_version: '2.0.0',
            modes: ['latest_n', 'search', 'get_detail'],
          },
        },
      ],
    },
    capabilityGraphSnapshotId: 'snapshot-1',
    ...overrides,
  }
}

describe('ChatToolIntentResolver', () => {
  it('provides a compact Broker boundary without interpreting user language', () => {
    const result = buildModelGuidedChatToolIntentResolution(input())

    expect(result).toMatchObject({
      status: 'resolved',
      route: 'model_guided',
      required_tool_keys: ['connected_system_read'],
      preferred_tool_keys: ['connected_system_read'],
      semantic_intent: null,
      normalizer: { source: 'primary_model' },
    })
    expect(result.capability_refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'moco.invoice.semantic',
          provider: 'moco',
          adapter_id: 'moco.invoice.semantic',
          adapter_version: '2.0.0',
          resource_id: 'resource-invoices',
        }),
      ])
    )
  })

  it('returns the same boundary for paraphrases and languages', async () => {
    const resolver = new ChatToolIntentResolver()
    const variants = [
      'Was findest du in meinen Daten zum Thema Eisenbahnwagons?',
      'Find evidence about the railway wagon project.',
      'Recherche les documents du projet ferroviaire.',
      'Winfred ORMAVO',
    ]
    const results = await Promise.all(
      variants.map((userText) => resolver.resolve(input({ userText })))
    )

    expect(
      results.map(({ status, route, capability_refs }) => ({
        status,
        route,
        capability_refs,
      }))
    ).toEqual(
      Array.from({ length: variants.length }, () => ({
        status: 'resolved',
        route: 'model_guided',
        capability_refs: results[0].capability_refs,
      }))
    )
  })

  it('fails closed when the Broker tool is not bound', () => {
    const result = buildModelGuidedChatToolIntentResolution(input({ availableNativeToolNames: [] }))

    expect(result).toMatchObject({
      status: 'unavailable',
      route: 'none',
      required_tool_keys: [],
    })
    expect(result.preflight_errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'NO_SEMANTIC_CAPABILITY_AVAILABLE' }),
      ])
    )
  })

  it('does not invent callability for evidence research without graph admission', () => {
    const result = buildModelGuidedChatToolIntentResolution(
      input({ modelManifest: { capabilities: [] } })
    )

    expect(result.status).toBe('unavailable')
    expect(result.capability_refs).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'workspace.evidence-research' })])
    )
  })

  it('rejects a broker invocation that leaks binding fields into the exact call shape', () => {
    const base = input()
    const capability = (base.modelManifest!.capabilities as Array<Record<string, unknown>>)[0]!
    const result = buildModelGuidedChatToolIntentResolution(
      input({
        modelManifest: {
          capabilities: [
            {
              ...capability,
              invocation: {
                ...(capability.invocation as Record<string, unknown>),
                provider: 'moco',
              },
            },
          ],
        },
      })
    )

    expect(result.status).toBe('unavailable')
    expect(result.capability_refs).toEqual([])
  })

  it('admits exact native research invocations from internal capabilities and preserves their references', () => {
    const result = buildModelGuidedChatToolIntentResolution(
      input({
        availableNativeToolNames: ['opportunity_research', 'evidence_dossier_create'],
        modelManifest: {
          internal_capabilities: [
            {
              id: 'opportunity.research',
              version: '1.0.0',
              provider: 'sara',
              modes: ['search'],
              available: true,
              rollout: { execution_allowed: true },
              invocation: {
                tool: 'opportunity_research',
                capability_id: 'opportunity.research',
                capability_version: '1.0.0',
              },
            },
            {
              id: 'case.research',
              version: '1.0.0',
              provider: 'sara',
              modes: ['search'],
              available: true,
              rollout: { execution_allowed: true },
              invocation: {
                tool: 'evidence_dossier_create',
                capability_id: 'case.research',
                capability_version: '1.0.0',
              },
            },
          ],
        },
      })
    )

    expect(result).toMatchObject({
      status: 'resolved',
      required_tool_keys: ['opportunity_research', 'evidence_dossier_create'],
      preferred_tool_keys: ['opportunity_research', 'evidence_dossier_create'],
    })
    expect(result.capability_refs).toEqual([
      {
        id: 'opportunity.research',
        version: '1.0.0',
        provider: 'sara',
        connection_id: null,
        adapter_id: null,
        adapter_version: null,
        resource_id: null,
      },
      {
        id: 'case.research',
        version: '1.0.0',
        provider: 'sara',
        connection_id: null,
        adapter_id: null,
        adapter_version: null,
        resource_id: null,
      },
    ])
  })

  it.each([
    {
      caseName: 'capability id is missing',
      invocation: { tool: 'opportunity_research', capability_version: '1.0.0' },
    },
    {
      caseName: 'capability version mismatches',
      invocation: {
        tool: 'opportunity_research',
        capability_id: 'opportunity.research',
        capability_version: '2.0.0',
      },
    },
    {
      caseName: 'tool mismatches',
      invocation: {
        tool: 'evidence_research_start',
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
      },
    },
    {
      caseName: 'an extra compatibility field is present',
      invocation: {
        tool: 'opportunity_research',
        capability_id: 'opportunity.research',
        capability_version: '1.0.0',
        fallback_tool: 'evidence_research_start',
      },
    },
  ])('rejects native research when $caseName', ({ invocation }) => {
    const result = buildModelGuidedChatToolIntentResolution(
      input({
        availableNativeToolNames: ['opportunity_research'],
        modelManifest: {
          internal_capabilities: [
            {
              id: 'opportunity.research',
              version: '1.0.0',
              provider: 'sara',
              modes: ['search'],
              available: true,
              rollout: { execution_allowed: true },
              invocation,
            },
          ],
        },
      })
    )

    expect(result.status).toBe('unavailable')
    expect(result.capability_refs).toEqual([])
  })

  it('rejects a native research invocation without explicit rollout execution admission', () => {
    const result = buildModelGuidedChatToolIntentResolution(
      input({
        availableNativeToolNames: ['evidence_dossier_create'],
        modelManifest: {
          internal_capabilities: [
            {
              id: 'case.research',
              version: '1.0.0',
              provider: 'sara',
              modes: ['search'],
              available: true,
              invocation: {
                tool: 'evidence_dossier_create',
                capability_id: 'case.research',
                capability_version: '1.0.0',
              },
            },
          ],
        },
      })
    )

    expect(result.status).toBe('unavailable')
    expect(result.capability_refs).toEqual([])
  })

  it('does not accept a native research invocation from the promoted capability collection', () => {
    const result = buildModelGuidedChatToolIntentResolution(
      input({
        availableNativeToolNames: ['opportunity_research'],
        modelManifest: {
          capabilities: [
            {
              id: 'opportunity.research',
              version: '1.0.0',
              provider: 'sara',
              modes: ['search'],
              available: true,
              rollout: { execution_allowed: true },
              invocation: {
                tool: 'opportunity_research',
                capability_id: 'opportunity.research',
                capability_version: '1.0.0',
              },
            },
          ],
        },
      })
    )

    expect(result.status).toBe('unavailable')
    expect(result.capability_refs).toEqual([])
  })
})
