import { describe, expect, it } from 'vitest'
import {
  ATOMIC_CONTEXT_READ_PROFILES,
  buildAtomicContextReadCapability,
  buildDocumentRetrievalCapability,
  buildMemoryFirewallCapability,
  buildNoteRetrievalCapability,
  buildOpportunityResearchCapability,
  buildPublicWebResearchCapability,
  buildTaskRetrievalCapability,
  buildToolBrokerBriefCapability,
  internalToolBrokerCapabilityRefs,
  reservedDisabledSemanticCapabilityRefs,
} from './InternalCapabilityCards'

describe('internal Tool Broker capability cards', () => {
  it('reserves disabled semantic capability identities without runtime exposure', () => {
    const expected = [
      'semantics.resolve',
      'semantics.represent',
      'semantics.evidence.read',
      'semantics.explain',
      'semantics.procedure.resolve',
      'semantics.source.configure',
      'semantics.processing.reprocess',
    ]
    const ids = reservedDisabledSemanticCapabilityRefs.map((capability) => capability.capability_id)

    expect(ids).toEqual(expected)
    expect(new Set(ids).size).toBe(ids.length)
    expect(
      reservedDisabledSemanticCapabilityRefs.every(
        (capability) =>
          capability.capability_version === '1.0.0' &&
          capability.state === 'reserved_disabled' &&
          capability.instruction_authority === false
      )
    ).toBe(true)
    for (const capability of reservedDisabledSemanticCapabilityRefs) {
      expect(internalToolBrokerCapabilityRefs).not.toContainEqual({
        capability_id: capability.capability_id,
        capability_version: capability.capability_version,
      })
    }
  })

  it('promotes semantics.context.read out of the reserved-disabled semantic list (AU4.context-read C5)', () => {
    const ids = reservedDisabledSemanticCapabilityRefs.map((capability) => capability.capability_id)
    expect(ids).not.toContain('semantics.context.read')
  })

  it('promotes semantics.wiki.edit out of the reserved list without giving it a card (AU7 wiki actions)', () => {
    const ids = reservedDisabledSemanticCapabilityRefs.map((capability) => capability.capability_id)
    expect(ids).not.toContain('semantics.wiki.edit')
    // A promoted WRITE identity must still not become a model-visible tool.
    expect(internalToolBrokerCapabilityRefs).not.toContainEqual({
      capability_id: 'semantics.wiki.edit',
      capability_version: '1.0.0',
    })
  })

  it('registers the bounded read-only Atomic Context capability without a write surface', () => {
    expect(internalToolBrokerCapabilityRefs).toContainEqual({
      capability_id: 'atomic-context.read',
      capability_version: '1.0.0',
    })
    expect(
      internalToolBrokerCapabilityRefs.some((item) => item.capability_id.includes('write'))
    ).toBe(false)
    expect(buildAtomicContextReadCapability({ available: true, unavailableReason: null })).toEqual(
      expect.objectContaining({
        id: 'atomic-context.read',
        version: '1.0.0',
        tool: 'connected_system_read',
        profiles: ATOMIC_CONTEXT_READ_PROFILES,
        operations: ['read'],
        raw_atomic_unit_write_allowed: false,
      })
    )
  })

  it('registers public web research as a reviewed Broker read without native Chat web tools', () => {
    expect(internalToolBrokerCapabilityRefs).toContainEqual({
      capability_id: 'sara.web.research',
      capability_version: '1.0.0',
    })
    expect(
      buildPublicWebResearchCapability({
        readiness: {
          probe_id: 'public_web_search_provider_readiness',
          label: 'Public Web Search',
          probe_status: 'determined',
          providers: ['brave'],
        },
      })
    ).toMatchObject({
      id: 'sara.web.research',
      version: '1.0.0',
      available: true,
      tool: 'connected_system_read',
      operations: ['read'],
      modes: ['search', 'page_read'],
      coverage: { search_available: true, page_read_available: true },
      readiness: { probe_status: 'determined', decision: 'available' },
      constraints: {
        tenant_scoped_search_credentials: true,
        public_http_urls_only: true,
        raw_native_web_tools_exposed_to_chat: false,
      },
    })
  })

  it('discloses the task page as an optional mechanical first-page default', () => {
    expect(buildTaskRetrievalCapability()).toMatchObject({
      id: 'sara.task.retrieval',
      tool: 'connected_system_read',
      constraints: {
        default_page: 1,
        literal_query_fields: ['title', 'description'],
        omit_query_for_unfiltered_list: true,
      },
    })
  })

  it('discloses optional opaque continuation for document metadata without changing the capability identity', () => {
    expect(buildDocumentRetrievalCapability()).toMatchObject({
      id: 'sara.document.retrieval',
      version: '1.0.0',
      constraints: {
        continuation_field: 'document_cursor',
        continuation_token: 'opaque_tenant_and_query_bound',
      },
      coverage: { resumable_pagination: true },
    })
  })

  it('registers Workspace Notes as the primary paginated read model', () => {
    expect(internalToolBrokerCapabilityRefs).toContainEqual({
      capability_id: 'sara.note.retrieval',
      capability_version: '1.0.0',
    })
    expect(buildNoteRetrievalCapability()).toMatchObject({
      id: 'sara.note.retrieval',
      available: true,
      tool: 'connected_system_read',
      modes: ['search', 'read'],
      constraints: {
        workspace_model: 'notes',
        connector_notes_secondary_only: true,
        max_page_size: 100,
        content_page_chars: 12_000,
      },
      coverage: {
        truthful_pagination: true,
        exact_content_pagination: true,
      },
    })
  })
  it('reports a schema-ready opportunity capability without inventing coverage counts', () => {
    const card = buildOpportunityResearchCapability({
      available: true,
      unavailableReason: null,
      coverage: null,
    })

    expect(card.available).toBe(true)
    expect(card.coverage).toEqual({
      measurement_status: 'undetermined',
      coverage_loaded: false,
      message_count: null,
      prepared_signal_count: null,
      configured_mailbox_count: null,
      metadata_candidate_retrieval_available: false,
    })
  })

  it('exposes proposal-only Memory Firewall policy boundaries', () => {
    const card = buildMemoryFirewallCapability({ available: true, unavailableReason: null })

    expect(card.available).toBe(true)
    expect(card.tools).toEqual([
      'item_find_by_name',
      'relationship_propose',
      'knowledge_entry_propose',
      'pending_proposals_read',
    ])
    expect(card.policies).toEqual({
      model_can_propose: true,
      model_can_promote: false,
      deterministic_auto_accept_only: true,
      sensitive_memory_requires_human_review: true,
    })
  })

  it('describes the generic multi-source brief boundary without provider assumptions', () => {
    const card = buildToolBrokerBriefCapability({
      available: true,
      unavailableReason: null,
      brokerSchemaReady: true,
      workplannerSchemaReady: true,
      workerQueueEnabled: true,
    })

    expect(card).toMatchObject({
      id: 'toolbroker.brief',
      version: '1.0.0',
      tool: 'source_summary_create',
      source_kinds: ['email_retrieval', 'semantic_connector_read'],
      budget_profiles: ['fast', 'balanced', 'deep'],
      result_modes: ['preview', 'summary'],
      constraints: {
        min_sources: 2,
        max_sources: 8,
        normalized_previews_only: true,
        raw_provider_payloads_allowed: false,
      },
      coverage: {
        broker_schema_ready: true,
        workplanner_schema_ready: true,
        worker_queue_enabled: true,
      },
    })
    expect(JSON.stringify(card)).not.toMatch(/moco|dolibarr|pipedrive/i)
  })
})
