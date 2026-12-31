import { describe, expect, it, vi } from 'vitest'
import { WORKSPACE_READ_DOMAINS } from '../../services/read-adapters/domains'

import {
  MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES,
  MAX_TOOL_BROKER_MODEL_MANIFEST_FLOOR_BYTES,
  modelManifestByteLength,
  assertModelManifestBudget,
  type ToolBrokerCapabilityCardV2,
} from './CapabilityGraphContracts'
import {
  annotateModelManifestFloorOverflow,
  buildBoundedToolBrokerModelManifest,
  TOOL_BROKER_CORE_CAPABILITY_IDS,
  TOOL_BROKER_CORE_ENTITY_KINDS,
} from './CapabilityGraphSnapshotService'
import { buildEvidenceResearchCapability } from './InternalCapabilityCards'

/**
 * Disclosure of the model-facing capability surface.
 *
 * The rule this file exists to hold: **a capability the model cannot see does not exist to it, and
 * a list that quietly shortens itself is worse than an honest refusal.** decided 2026-08-20:
 * *"Stille Kürzung in einem Tool, auf das man sich verlässt, ist schlimmer als das Tool gar nicht
 * zu haben."*
 *
 * The load-bearing test is `states what it withheld instead of returning a shorter list` — the
 * budget is driven until it binds and the assertion is about *what the model is told*, not about
 * how many entries survived. Everything else here is plumbing around that.
 */

function internalCapability(input: {
  id: string
  version?: string
  tool?: string
  tools?: string[]
  profiles?: string[]
  extra?: Record<string, unknown>
}): Record<string, unknown> {
  return {
    id: input.id,
    version: input.version ?? '1.0.0',
    provider: 'sara',
    available: true,
    purpose: `Purpose of ${input.id}, stated at the length a real card states it at.`,
    when_to_use: `Use ${input.id} when the matching workflow is the correct source of truth.`,
    when_not_to_use: `Do not use ${input.id} for writes or for a raw provider operation.`,
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.tools ? { tools: input.tools } : {}),
    profiles: input.profiles ?? [],
    unavailable_reason: null,
    coverage: { ready: true, message_count: 18_906 },
    rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
    ...input.extra,
  }
}

/** A raw snapshot carrying all internal capabilities in their live-shaped form. */
function snapshot(input: {
  connectedCapabilityCount: number
  /** Entity assigned to every connected capability. Defaults to a non-core entity. */
  connectedEntity?: string
  uniqueConnectedCapabilityIds?: boolean
  omitCore?: string[]
}): Record<string, unknown> {
  const omit = new Set(input.omitCore ?? [])
  const internal = {
    email_intelligence: internalCapability({
      id: 'sara.email_intelligence.signals',
      tool: 'email_classification_read',
    }),
    source_summary_create: internalCapability({
      id: 'toolbroker.brief',
      tool: 'source_summary_create',
      extra: {
        source_kinds: ['email_retrieval', 'semantic_connector_read'],
        budget_profiles: ['fast', 'balanced', 'deep'],
        result_modes: ['preview', 'summary'],
        constraints: { min_sources: 2, max_sources: 8 },
      },
    }),
    evidence_research: {
      ...buildEvidenceResearchCapability(),
      rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
    },
    atomic_context_read: internalCapability({
      id: 'atomic-context.read',
      tool: 'item_open_questions_read',
      profiles: ['current', 'decisions', 'timeline'],
      extra: { constraints: { max_items: 100 } },
    }),
    public_web: internalCapability({
      id: 'sara.web.research',
      tool: 'connected_system_read',
      extra: {
        operations: ['read'],
        modes: ['search', 'page_read'],
        constraints: { raw_native_web_tools_exposed_to_chat: false },
      },
    }),
    task_retrieval: internalCapability({
      id: 'sara.task.retrieval',
      tool: 'connected_system_read',
      extra: {
        operations: ['read'],
        modes: ['search'],
      },
    }),
    document_retrieval: internalCapability({
      id: 'sara.document.retrieval',
      tool: 'connected_system_read',
      extra: {
        operations: ['read'],
        modes: ['search'],
      },
    }),
    note_retrieval: internalCapability({
      id: 'sara.note.retrieval',
      tool: 'connected_system_read',
      extra: {
        operations: ['read'],
        modes: ['search', 'read'],
      },
    }),
    workspace_read: internalCapability({
      id: 'workspace.read',
      version: '2.0.0',
      tool: 'workspace_read',
      extra: {
        operations: ['read'],
        modes: ['read'],
      },
    }),
    opportunity_research: internalCapability({
      id: 'opportunity.research',
      tool: 'opportunity_research',
      profiles: ['missed_unanswered_inbound_requests'],
    }),
    source_chain: internalCapability({ id: 'sara.source_chain.trace', tool: 'source_chain_trace' }),
    evidence_dossier_create: internalCapability({ id: 'case.research', tool: 'evidence_dossier_create' }),
    memory_firewall: internalCapability({
      id: 'memory.firewall',
      tools: ['item_find_by_name', 'knowledge_entry_propose'],
    }),
  }
  const present = Object.fromEntries(
    Object.entries(internal).filter(([, value]) => !omit.has(String(value.id)))
  )
  return {
    schema: 'sara.toolbroker.capability-snapshot.v1',
    capabilities: Array.from({ length: input.connectedCapabilityCount }, (_, index) => ({
      id: input.uniqueConnectedCapabilityIds
        ? `provider${index % 4}.resource_${index}.semantic`
        : `provider${index % 4}.resource.semantic`,
      version: '1.0.0',
      provider: `provider${index % 4}`,
      purpose: 'Read normalized records from one connected provider resource in provider order.',
      when_to_use: 'Use for a read-only question about this connected provider resource.',
      when_not_to_use: 'Do not use for writes, raw provider paths, or another connected system.',
      entities: [input.connectedEntity ?? 'invoice'],
      modes: ['search', 'get_detail'],
      risk: 'read_only',
      available: true,
      unavailable_reason: null,
      source_modes: ['live'],
      connection: {
        id: `connection-${index}`,
        display_name: `Connected system ${index}`,
        base_host: `system-${index}.example.test`,
        status: 'connected',
      },
      resource: {
        id: `resource-${index}`,
        resource_key: `resource_${index}`,
        display_name: `Resource ${index}`,
      },
      coverage: { cached_record_count: index, latest_sync_status: 'succeeded' },
      rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      binding: {
        capability_id: input.uniqueConnectedCapabilityIds
          ? `provider${index % 4}.resource_${index}.semantic`
          : `provider${index % 4}.resource.semantic`,
        capability_version: '1.0.0',
        provider: `provider${index % 4}`,
        adapter_id: `provider${index % 4}.resource.semantic`,
        adapter_version: '1.0.0',
        adapter_manifest_version: 'provider.semantic.v1',
        adapter_manifest_hash: 'a'.repeat(64),
        credential_revision: 2,
        credential_verified_revision: 2,
        credential_verified_at: '2026-09-24T20:00:00.000Z',
        credential_stale_at: null,
        normalized_schema_version: 'sara.toolbroker.connector-preview.v1',
        resource_schema_hash: 'b'.repeat(64),
        connection_id: `connection-${index}`,
        resource_id: `resource-${index}`,
      },
    })),
    connector_catalog: [],
    ...present,
    errors: [],
  }
}

function cards(): ToolBrokerCapabilityCardV2[] {
  const card = (id: string): ToolBrokerCapabilityCardV2 => ({
    schema: 'sara.toolbroker.capability-card.v2',
    id,
    version: id === 'workspace.read' ? '2.0.0' : '1.0.0',
    name: id,
    provider: 'sara',
    purpose: 'internal',
    when_to_use: 'internal',
    when_not_to_use: 'internal',
    operations: ['read'],
    entities: ['evidence'],
    modes: ['search'],
    profiles: [],
    required_prepared_data: [],
    optional_prepared_data: [],
    coverage_requirements: [],
    result_levels: ['preview'],
    risk: 'read_only',
    risk_class: 'medium',
    latency_class: 'balanced',
    cost_class: 'low',
    normalized_schema_version: 'sara.toolbroker.internal-preview.v1',
    output_artifact: 'candidate_set',
    fallbacks: [],
    eval_gate: 'internal_eval',
    adapter: {
      id: 'sara.internal',
      version: id === 'workspace.read' ? '2.0.0' : '1.0.0',
      manifest_version: 'sara.internal.v1',
    },
  })
  return [
    'sara.email_intelligence.signals',
    'toolbroker.brief',
    'atomic-context.read',
    'sara.web.research',
    'sara.task.retrieval',
    'sara.document.retrieval',
    'sara.note.retrieval',
    'workspace.read',
    'opportunity.research',
    'sara.source_chain.trace',
    'case.research',
    'memory.firewall',
  ].map(card)
}

const DIRECTORY_ID = 'sara.capability-directory'

function capabilities(manifest: Record<string, unknown>): Array<Record<string, unknown>> {
  return manifest.capabilities as Array<Record<string, unknown>>
}

function directory(manifest: Record<string, unknown>): Record<string, unknown> {
  const first = capabilities(manifest)[0]
  expect(
    first?.id,
    'The directory is the entry that states what is missing, so it must never be the entry that ' +
      'goes missing. It is pinned first, ahead of everything the budget can evict.'
  ).toBe(DIRECTORY_ID)
  return first!
}

describe('capability disclosure: the declared core is always fully present', () => {
  it('lists the directory, then the declared core in declaration order, then the connected tail', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 1 }),
      cards()
    )
    const ids = capabilities(manifest).map((entry) => String(entry.id))

    // Order is asserted, not membership: the eviction loop consumes this list from the end, so an
    // ordering regression is exactly how a core capability would start disappearing.
    expect(ids.slice(0, 8)).toEqual([
      DIRECTORY_ID,
      'workspace.read',
      'sara.email_intelligence.signals',
      'sara.web.research',
      'sara.task.retrieval',
      'sara.document.retrieval',
      'sara.note.retrieval',
      'workspace.evidence-research',
    ])
    expect(ids.slice(8)).toEqual(['provider0.resource.semantic'])
    expect(manifest.manifest_truncated).toBe(false)
  })

  it('gives every core capability the parameters needed to call it without a second round trip', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 2 }),
      cards()
    )
    const byId = new Map(capabilities(manifest).map((entry) => [String(entry.id), entry]))

    // Enumerated parameter domains come from the snapshot, so they cannot drift from the contract.
    expect(String(byId.get('sara.note.retrieval')?.call_shape)).toContain('count=1..100')
    expect(String(byId.get('sara.web.research')?.call_shape)).toContain(
      'connected_system_read(capability_id=sara.web.research, capability_version=1.0.0, entity=web, mode=search'
    )
    expect(byId.get('sara.web.research')?.invocation).toEqual({
      tool: 'connected_system_read',
      capability_id: 'sara.web.research',
      capability_version: '1.0.0',
      modes: ['search', 'page_read'],
    })
    expect(String(byId.get('sara.task.retrieval')?.call_shape)).toContain(
      'connected_system_read(capability_id=sara.task.retrieval, capability_version=1.0.0, entity=task, mode=search'
    )
    expect(String(byId.get('sara.task.retrieval')?.call_shape)).toContain(
      'status?:backlog|todo|in_progress|review|done|cancelled'
    )
    expect(String(byId.get('sara.task.retrieval')?.call_shape)).toContain(
      'page?:positive integer (default 1)'
    )
    expect(String(byId.get('sara.task.retrieval')?.call_shape)).toContain(
      'query=<optional literal title/description substring; omit for unfiltered list>'
    )
    expect(String(byId.get('sara.task.retrieval')?.call_shape)).toContain(
      'example date_range={from:"2026-09-01T00:00:00.000Z",to:"2026-09-30T23:59:59.999Z"}; ' +
        "supply full UTC ISO timestamps ending in Z and replace example dates with the user's requested period"
    )
    expect(byId.get('sara.task.retrieval')?.invocation).toEqual({
      tool: 'connected_system_read',
      capability_id: 'sara.task.retrieval',
      capability_version: '1.0.0',
      modes: ['search'],
    })
    expect(String(byId.get('sara.document.retrieval')?.call_shape)).toContain(
      'connected_system_read(capability_id=sara.document.retrieval, capability_version=1.0.0, entity=document, mode=search'
    )
    expect(String(byId.get('sara.document.retrieval')?.call_shape)).toContain(
      'sort={semantic_field:created_at,direction:desc}'
    )
    expect(String(byId.get('sara.document.retrieval')?.call_shape)).toContain(
      'document_cursor=<optional opaque continuation token returned as result.continuation.token>'
    )
    expect(byId.get('sara.document.retrieval')?.invocation).toEqual({
      tool: 'connected_system_read',
      capability_id: 'sara.document.retrieval',
      capability_version: '1.0.0',
      modes: ['search'],
    })
    expect(String(byId.get('sara.note.retrieval')?.call_shape)).toContain(
      'connected_system_read(capability_id=sara.note.retrieval, capability_version=1.0.0, entity=note'
    )
    expect(byId.get('sara.note.retrieval')?.invocation).toEqual({
      tool: 'connected_system_read',
      capability_id: 'sara.note.retrieval',
      capability_version: '1.0.0',
      modes: ['search', 'read'],
    })
    // The call shape is the ONLY per-argument guidance that survives into the prompt, so the domain
    // list has to be in it: a domain named nowhere the model reads is a domain that does not exist
    // to it, however well the server serves it.
    const workspaceShape = String(byId.get('workspace.read')?.call_shape)
    expect(workspaceShape).toContain(`workspace_read(domain=${WORKSPACE_READ_DOMAINS.join('|')}`)
    expect(workspaceShape).toContain(
      'workspace_read(domain=calendar|email|contact|task|note|document'
    )
    expect(workspaceShape).toContain('answer_contract=')
    // Each domain's own fields are named under that domain, because the model sees one merged
    // object and the description is the only thing that tells it which field belongs where.
    expect(workspaceShape).toContain('calendar: read_mode=')
    expect(workspaceShape).toContain('email: participants=')
    expect(workspaceShape).toContain('contact: read_mode=')
    // The task domain's own shape selector, for the same reason: due_scan is the only shape
    // ordered by due date, and a model that never learns it exists answers "was ist heute fällig"
    // from an enumeration.
    expect(workspaceShape).toContain('task: read_mode=due_scan')
    expect(workspaceShape).toContain('due_range=')
    expect(workspaceShape).toContain('note: read_mode=')
    expect(workspaceShape).toContain('document: read_mode=')
    expect(workspaceShape).toContain('chat: read_mode=')
    expect(workspaceShape).toContain('product_help: read_mode=search|detail|for_route')
    expect(workspaceShape).toContain('knowledge: read_mode=')
    expect(workspaceShape).not.toContain('scope_hint')
    expect(byId.get('workspace.read')?.invocation).toEqual({ tool: 'workspace_read' })
    for (const id of [
      'sara.web.research',
      'sara.task.retrieval',
      'sara.document.retrieval',
      'sara.note.retrieval',
      'workspace.read',
    ]) {
      expect(byId.get(id)?.capability_class, `${id} must be declared core`).toBe('core')
      expect(String(byId.get(id)?.tool)).toBeTruthy()
    }
    const signals = byId.get('sara.email_intelligence.signals')!
    expect(signals).toMatchObject({
      id: 'sara.email_intelligence.signals',
      version: '1.0.0',
      provider: 'sara',
      modes: ['signals'],
      available: false,
      unavailable_reason: 'No matching runtime capability owner admits this invocation.',
      purpose:
        'Purpose of sara.email_intelligence.signals, stated at the length a real card states it at.',
      rollout: { stage: 'default', execution_allowed: true, emergency_disabled: false },
      capability_class: 'core',
    })
    for (const field of ['tool', 'invocation', 'call_shape', 'binding', 'request_parameters']) {
      expect(signals).not.toHaveProperty(field)
    }
  })

  it('discloses page_read without advertising search when tenant search is not ready', () => {
    const input = snapshot({ connectedCapabilityCount: 0 })
    ;(input.public_web as Record<string, unknown>).modes = ['page_read']
    ;(input.public_web as Record<string, unknown>).coverage = {
      search_available: false,
      page_read_available: true,
    }
    const manifest = buildBoundedToolBrokerModelManifest(input, cards())
    const web = capabilities(manifest).find((entry) => entry.id === 'sara.web.research')!

    expect(web.modes).toEqual(['page_read'])
    expect(web.call_shape).toBe(
      'connected_system_read(capability_id=sara.web.research, capability_version=1.0.0, entity=web, mode=page_read, ' +
        'url=<selected public URL>, max_chars=500..30000, include_links=false|true)'
    )
    expect(String(web.call_shape)).not.toContain('mode=search')
    expect(web.invocation).toEqual({
      tool: 'connected_system_read',
      capability_id: 'sara.web.research',
      capability_version: '1.0.0',
      modes: ['page_read'],
    })
  })

  it('emits source_summary_create on the top level, in the shape the chat prompt reads', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 2 }),
      cards()
    )
    // prompt.ts:126 reads `manifest.source_summary_create`; when the key is absent it renders
    // `<tool_broker_brief_capability available="false" />` — which it did on the happy path, at
    // zero omissions, for the only live chat route to the mailbox (TD-087).
    const brief = manifest.source_summary_create as Record<string, unknown>
    expect(brief).toBeTruthy()
    expect(brief.id).toBe('toolbroker.brief')
    expect(brief.version).toBe('1.0.0')
    expect(brief.provider).toBe('sara')
    expect(brief.modes).toEqual(['brief'])
    expect(brief.available).toBe(true)
    expect(brief.invocation).toEqual({ tool: 'source_summary_create' })

    // Reduced to the identity in the available case. The tool is on the surface with its own
    // description and schema, so purpose, when-to-use, when-not-to-use and a call shape here were
    // a second full description of one capability, paid on every turn.
    expect(brief.when_to_use).toBeUndefined()
    expect(brief.purpose).toBeUndefined()
    expect(brief.when_not_to_use).toBeUndefined()

    // It is disclosed there instead of a second time inside `capabilities`.
    expect(capabilities(manifest).map((entry) => entry.id)).not.toContain('toolbroker.brief')
  })

  it('keeps the full brief card in the unavailable case, where it is the only teacher', () => {
    // The asymmetry is the whole point of the reduction. When the brief is not ready the tool is
    // withheld from the surface, so this card is the only place the model can learn that the
    // capability exists, that it cannot be used, and why. Reducing THAT case would replace a
    // stated reason with silence.
    const raw = snapshot({ connectedCapabilityCount: 2 })
    raw.source_summary_create = {
      ...(raw.source_summary_create as Record<string, unknown>),
      available: false,
      unavailable_reason: 'WorkPlanner schema is not ready in this environment.',
    }
    const manifest = buildBoundedToolBrokerModelManifest(raw, cards())
    const brief = manifest.source_summary_create as Record<string, unknown>

    expect(brief).toMatchObject({
      id: 'toolbroker.brief',
      version: '1.0.0',
      provider: 'sara',
      modes: ['brief'],
      available: false,
      unavailable_reason: 'WorkPlanner schema is not ready in this environment.',
      purpose: 'Purpose of toolbroker.brief, stated at the length a real card states it at.',
    })
    for (const field of ['tool', 'invocation', 'call_shape', 'binding', 'request_parameters']) {
      expect(brief).not.toHaveProperty(field)
    }
  })

  it('says so when the snapshot does not carry a declared core capability', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 2, omitCore: ['sara.note.retrieval'] }),
      cards()
    )
    const disclosure = manifest.capability_disclosure as Record<string, unknown>
    expect(disclosure.missing_core_capability_ids).toEqual(['sara.note.retrieval'])
    expect(String(directory(manifest).when_to_use)).toContain(
      'Declared core capabilities absent from this snapshot: sara.note.retrieval'
    )
  })
})

describe('capability disclosure: the tail is findable, not merely fetchable', () => {
  it('names every capability it did not fully describe, and how to ask for it', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 2 }),
      cards()
    )
    const text = String(directory(manifest).when_to_use)
    for (const id of [
      'opportunity.research',
      'sara.source_chain.trace',
      'case.research',
      'memory.firewall',
    ]) {
      expect(
        text,
        `${id} exists and must be named even though it is not fully described`
      ).toContain(id)
    }
    expect(text).toContain('connected_system_operations_list')
    expect(text).toContain('get_my_capabilities(include_schemas=true)')

    // A named capability must also be callable by name: the tool key is the capability's identity
    // and `compactInternalCapability` used to strip it.
    const internal = manifest.internal_capabilities as Array<Record<string, unknown>>
    const firewall = internal.find((entry) => entry.id === 'memory.firewall')
    expect(firewall?.tools).toEqual(['item_find_by_name', 'knowledge_entry_propose'])
    expect(internal.find((entry) => entry.id === 'opportunity.research')?.invocation).toEqual({
      tool: 'opportunity_research',
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
    })
    expect(internal.find((entry) => entry.id === 'case.research')?.invocation).toEqual({
      tool: 'evidence_dossier_create',
      capability_id: 'case.research',
      capability_version: '1.0.0',
    })
    expect(internal.every((entry) => entry.detail === 'on_request')).toBe(true)
  })

  it('names atomic-context.read in the tail rather than describing it in full', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 2 }),
      cards()
    )
    const disclosure = manifest.capability_disclosure as Record<string, unknown>

    // The card was withdrawn from the declared core because it is unreachable from chat: no chat
    // turn can produce the object_ref_id UUID it requires. See AtomicContextChatReachability.test.
    //
    // Withdrawn is not the same as vanished, and that distinction is the whole point of this
    // block. An earlier defect had this capability produced by `toModelManifest` yet absent from
    // the list the bounding step read, so it reached no model on any turn and nobody could tell.
    // It must still be NAMED and fetchable on request; only the 964 bytes of full description
    // every turn are gone.
    expect(capabilities(manifest).map((entry) => entry.id)).not.toContain('atomic-context.read')
    expect(disclosure.named_only_capability_ids).toContain('atomic-context.read')
  })
})

describe('capability disclosure: the budget states what it withheld', () => {
  /**
   * The test that matters. The budget is driven until it binds, and the assertion is about what
   * the model is *told* — not about how many entries survived.
   */
  it('states what it withheld instead of returning a shorter list', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 200 }),
      cards()
    )

    // The fixture must actually reach the cliff, or every assertion below is about nothing.
    expect(
      manifest.manifest_truncated,
      'The fixture no longer forces the budget to bind. Raise connectedCapabilityCount.'
    ).toBe(true)
    expect(modelManifestByteLength(manifest)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
    )

    const shown = capabilities(manifest).map((entry) => String(entry.id))
    expect(shown.length).toBeLessThan(200)

    // 1. The count is exact and the identity is named, not only counted.
    const omittedIds = manifest.omitted_capability_ids as string[]
    expect(Number(manifest.omitted_capability_count)).toBeGreaterThan(0)
    expect(omittedIds.length).toBeGreaterThan(0)
    expect(omittedIds.length).toBeLessThanOrEqual(
      Number(manifest.omitted_distinct_capability_count)
    )
    expect(new Set(omittedIds).size).toBe(omittedIds.length)
    expect(manifest.omitted_capability_ids_truncated).toBe(
      omittedIds.length < Number(manifest.omitted_distinct_capability_count)
    )

    // 2. The statement has to correspond to the list. Shown connected instances plus withheld
    //    instances must equal the input exactly — a count that does not close is a silent drop
    //    wearing a number.
    const connectedShown = shown.length - 1 - (TOOL_BROKER_CORE_CAPABILITY_IDS.length - 1)
    expect(connectedShown + Number(manifest.omitted_capability_count)).toBe(200)
    const inputIds = new Set(
      Array.from({ length: 200 }, (_, index) => `provider${index % 4}.resource.semantic`)
    )
    expect(Number(manifest.omitted_distinct_capability_count)).toBe(inputIds.size)
    expect(omittedIds.every((id) => inputIds.has(id))).toBe(true)

    // 3. The statement reaches the model through a field the chat prompt already renders, with the
    //    instance count, the distinct identities, and the call that fetches the rest.
    const text = String(directory(manifest).when_to_use)
    expect(text).toContain(
      `${String(manifest.omitted_capability_count)} connected capabilities were withheld by the byte budget`
    )
    expect(text).toContain('not because they are missing')
    for (const id of omittedIds) expect(text).not.toContain(id)
    expect(text).toContain('structured capability_omissions block')
    expect(text).toContain('connected_system_operations_list')

    // 4. The declared core is untouched by the pressure — that is what "always fully present" means.
    expect(shown.slice(0, 8)).toEqual([
      DIRECTORY_ID,
      'workspace.read',
      'sara.email_intelligence.signals',
      'sara.web.research',
      'sara.task.retrieval',
      'sara.document.retrieval',
      'sara.note.retrieval',
      'workspace.evidence-research',
    ])
    expect((manifest.source_summary_create as Record<string, unknown>).available).toBe(true)
    expect((manifest.source_summary_create as Record<string, unknown>).invocation).toEqual({
      tool: 'source_summary_create',
    })
  })

  it('keeps the honest statement when nothing connected fits at all', () => {
    // 4 000 connected capabilities: even the compact base is over budget, so the bounding step
    // takes its floor path. The floor must still be a statement, not an empty list.
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 4_000 }),
      cards()
    )
    expect(modelManifestByteLength(manifest)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
    )
    expect(manifest.manifest_truncated).toBe(true)
    expect(Number(manifest.omitted_capability_count)).toBeGreaterThan(0)
    expect((manifest.omitted_capability_ids as string[]).length).toBeGreaterThan(0)
    expect(String(directory(manifest).when_to_use)).toContain('withheld by the byte budget')
    expect((manifest.source_summary_create as Record<string, unknown>).id).toBe('toolbroker.brief')
  })

  it('stays bounded for a large catalog with thousands of distinct capability identities', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 4_000, uniqueConnectedCapabilityIds: true }),
      cards()
    )

    expect(modelManifestByteLength(manifest)).toBeLessThanOrEqual(
      MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
    )
    const connectedShown =
      capabilities(manifest).length - 1 - (TOOL_BROKER_CORE_CAPABILITY_IDS.length - 1)
    expect(connectedShown + Number(manifest.omitted_capability_count)).toBe(4_000)
    expect(manifest.omitted_distinct_capability_count).toBe(manifest.omitted_capability_count)
    expect((manifest.omitted_capability_ids as string[]).length).toBeGreaterThan(0)
    expect((manifest.omitted_capability_ids as string[]).length).toBeLessThan(4_000)
    expect(manifest.omitted_capability_ids_truncated).toBe(true)
    expect(String(directory(manifest).when_to_use)).not.toContain('resource_3999.semantic')
  })

  it('does not claim an omission when there is none', () => {
    // Control arm. A statement that fires unconditionally carries no information; this is the arm
    // that must stay silent.
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 1 }),
      cards()
    )
    expect(manifest.manifest_truncated).toBe(false)
    expect(manifest.omitted_capability_count).toBe(0)
    expect(manifest.omitted_capability_ids).toEqual([])
    expect(String(directory(manifest).when_to_use)).not.toContain('byte budget')
  })

  it('counts one capability id per connected system rather than collapsing duplicates', () => {
    // Positional accounting. Four provider ids repeat across 200 connected systems; an id-keyed
    // difference would report zero omissions here while dropping 190 of them.
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 200 }),
      cards()
    )
    expect(Number(manifest.omitted_capability_count)).toBeGreaterThan(
      Number(manifest.omitted_distinct_capability_count)
    )
  })
})

describe('capability disclosure: the declared core is a declaration, not a byte-order accident', () => {
  it('evicts a non-core connected capability before a core-area one', () => {
    // A tenant with far more invoice reads than contact reads. Byte order alone would evict by
    // provider rotation and take the contact reads with it; the declaration is what keeps them.
    const mixed = snapshot({ connectedCapabilityCount: 200 }) as Record<string, unknown>
    const entries = mixed.capabilities as Array<Record<string, unknown>>
    // The contact reads are given ids that sort *last* inside their provider queue, so alphabetical
    // order alone would push them over the cliff. Only the declared entity kinds pull them back.
    for (const [index, entry] of entries.entries()) {
      const isContact = index % 25 === 0
      entry.entities = [isContact ? 'contact' : 'invoice']
      entry.id = `provider${index % 4}.${isContact ? 'zzz-people' : 'aaa-billing'}.semantic`
      // This test isolates priority rather than card prose size. Keep enough byte budget for at
      // least one tail entry so the ordering decision is observable after adding another core card.
      entry.purpose = 'Read records.'
      entry.when_to_use = 'Use for this resource.'
      entry.when_not_to_use = 'Do not use for writes.'
    }
    const manifest = buildBoundedToolBrokerModelManifest(mixed, cards())
    expect(TOOL_BROKER_CORE_ENTITY_KINDS).toContain('contact')
    expect(TOOL_BROKER_CORE_ENTITY_KINDS).not.toContain('invoice')
    expect(manifest.manifest_truncated).toBe(true)

    const shown = capabilities(manifest).map((entry) => String(entry.id))
    const shownContact = shown.filter((id) => id.includes('.zzz-people.')).length
    const shownInvoice = shown.filter((id) => id.includes('.aaa-billing.')).length
    // 8 contact instances exist against 192 invoice instances, and the budget fits far fewer than
    // 200. Without the declaration the survivors would be ~4% contact; with it, contact goes first.
    expect(shownContact).toBeGreaterThan(0)
    expect(shownContact).toBeGreaterThan(shownInvoice)
  })

  it('publishes the declared core as data, so a reader can check it without reading the code', () => {
    const manifest = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 2 }),
      cards()
    )
    const disclosure = manifest.capability_disclosure as Record<string, unknown>
    expect(disclosure.core_capability_ids).toEqual([...TOOL_BROKER_CORE_CAPABILITY_IDS])
    expect(disclosure.policy).toBe('declared-core-in-full-plus-named-tail-on-request')
    expect(disclosure.named_only_capability_ids).toEqual([
      'atomic-context.read',
      'opportunity.research',
      'sara.source_chain.trace',
      'case.research',
      'memory.firewall',
    ])
  })
})

describe('capability disclosure: the floor is a budget, not a residue', () => {
  it('admits exactly 32768 UTF-8 bytes and refuses an oversized manifest without changing it', () => {
    expect(MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES).toBe(32768)
    const exact = 'x'.repeat(32766)
    expect(modelManifestByteLength(exact)).toBe(32768)
    expect(() => assertModelManifestBudget(exact)).not.toThrow()
    const over = exact + 'ä'
    expect(modelManifestByteLength(over)).toBe(32770)
    expect(() => assertModelManifestBudget(over)).toThrow('CAPABILITY_MODEL_MANIFEST_TOO_LARGE')
    expect(over).toBe(exact + 'ä')
  })
  /**
   * The floor is everything that is never a candidate for omission: the directory, the declared
   * core in full, the named-only tail, the brief and the omission scaffolding. Connector entries
   * are admitted out of what is left, so every byte the floor gains is a byte the tail loses, one
   * for one, and nothing in between notices.
   *
   * This assertion is what turns adding a declared-core card into a visible policy decision. Under
   * the previous 12-KiB cap the floor alone measured 12,886 B and every connector capability was
   * evicted -- five of them available and carrying all the tenant's completed connector runs --
   * while eight first-party cards stayed, one of them with zero lifetime runs. Nothing failed.
   */
  it('keeps the zero-connector floor inside its own budget, so a core card cannot silently eat the tail', () => {
    const floor = buildBoundedToolBrokerModelManifest(
      snapshot({ connectedCapabilityCount: 0 }),
      cards()
    )

    expect(
      modelManifestByteLength(floor),
      'The declared-core floor no longer leaves the connector tail its guaranteed window. Re-derive the cap as measured floor + measured full connector tail + at least 15% headroom before adding another core card.'
    ).toBeLessThanOrEqual(MAX_TOOL_BROKER_MODEL_MANIFEST_FLOOR_BYTES)

    // The floor is the floor: with nothing connected, nothing can have been withheld.
    expect(floor.manifest_truncated).toBe(false)
    expect(floor.manifest_floor_overflow).toBeUndefined()
    expect(capabilities(floor).map((entry) => String(entry.id))).toEqual([
      DIRECTORY_ID,
      ...TOOL_BROKER_CORE_CAPABILITY_IDS.filter((id) => id !== 'toolbroker.brief'),
    ])
  })

  it('states an over-budget manifest as over budget instead of returning it quietly', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const annotated = annotateModelManifestFloorOverflow(
        { schema: 'x', manifest_truncated: true },
        { connectorEntriesIncluded: 0, baseCandidate: 'reduced' },
        8
      )

      const overflow = annotated.manifest_floor_overflow as Record<string, unknown>
      expect(overflow).toBeDefined()
      expect(Number(overflow.budget_bytes)).toBe(8)
      expect(Number(overflow.bytes)).toBeGreaterThan(8)
      expect(Number(overflow.over_by_bytes)).toBe(Number(overflow.bytes) - 8)
      // The distinction `manifest_truncated` cannot make: the tail did not merely fail to fit,
      // there was nothing left to cut and the result went out over budget anyway.
      expect(overflow.nothing_left_to_cut).toBe(true)
      expect(overflow.base_candidate).toBe('reduced')
      expect(annotated.manifest_truncated).toBe(true)

      // Loud on the server too. Measured 2026-08-26: no log, no metric and no test observed the
      // persisted manifest's size, which is why a 598-byte live overflow ran unnoticed.
      expect(error).toHaveBeenCalledTimes(1)
      expect(String(error.mock.calls[0]?.[0])).toContain('exceeds its own byte budget')
    } finally {
      error.mockRestore()
    }
  })

  it('stays silent and adds no field when the manifest is inside its budget', () => {
    // Control arm. A signal that fires unconditionally carries no information, and a `false` here
    // would spend bytes in the very budget it reports on.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const manifest = { schema: 'x', manifest_truncated: false }
      const annotated = annotateModelManifestFloorOverflow(
        manifest,
        { connectorEntriesIncluded: 3, baseCandidate: 'full' },
        MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
      )

      expect(annotated).toBe(manifest)
      expect('manifest_floor_overflow' in annotated).toBe(false)
      expect(error).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
  })

  it('does not annotate the real fixtures, because they are inside the budget', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const connectedCapabilityCount of [0, 1, 200, 4_000]) {
        const manifest = buildBoundedToolBrokerModelManifest(
          snapshot({ connectedCapabilityCount, uniqueConnectedCapabilityIds: true }),
          cards()
        )
        expect(manifest.manifest_floor_overflow).toBeUndefined()
        expect(modelManifestByteLength(manifest)).toBeLessThanOrEqual(
          MAX_TOOL_BROKER_MODEL_MANIFEST_BYTES
        )
      }
      expect(error).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
  })
})
