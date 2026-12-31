import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { artifactCreateSchema } from '../../tools/schemas'
import { pageSpecSchema } from '../../../../artifacts/render/pageSpec'
import { canonicalAgentNativeToolDefinitions } from '../../tools/definitions'
import { getTwoRailChatToolDefinitions } from '../../tools/surfaces/chat'
import { compactCapabilityCards, renderCanonicalAgentChatPrompt, renderOwnerSystemPromptPrefix } from './prompt'

// Decode the lossless transport before the existing field-level disclosure assertions.
function expandCapabilityCards(prompt: string): string {
  const heading = '## Fähigkeitskarten\n'
  const start = prompt.indexOf(heading)
  if (start < 0) return prompt
  const lineEnd = prompt.indexOf('\n', start + heading.length)
  const json = prompt.slice(start + heading.length, lineEnd < 0 ? undefined : lineEnd)
  const { columns, rows } = JSON.parse(json)
  const cards = rows.map((row: unknown[]) => {
    const record = Object.fromEntries(columns.map((column: string, index: number) => [column, row[index]]))
    return [`### Fähigkeit ${record.id} (${record.version})`,
      ...columns.filter((key: string) => key !== 'id' && key !== 'version' && record[key] !== null).map((key: string) =>
        Array.isArray(record[key]) ? `- ${key}: (none)` : `- ${key}: ${record[key]}`)].join('\n')
  }).join('\n')
  return prompt.slice(0, start) + cards + prompt.slice(lineEnd < 0 ? prompt.length : lineEnd)
}

function markdownBlock(prompt: string, heading: string, level: 2 | 3 = 2): string {
  const start = prompt.indexOf(`${'#'.repeat(level)} ${heading}`)
  if (start < 0) return ''
  const next = prompt.slice(start + 1).search(new RegExp(`\\n#{1,${level}} `))
  return next < 0 ? prompt.slice(start) : prompt.slice(start, start + 1 + next)
}

function cardBlock(prompt: string, id: string): string {
  return markdownBlock(prompt, `Fähigkeit ${id} (`, 3)
}

it('losslessly transports every card, nested field and empty element', () => {
  const cards = Array.from({ length: 35 }, (_, i) => `### Fähigkeit card.${i} (1.0.0)\n- purpose: A < B & C\n- readiness: status=${i % 2 ? 'unknown' : 'not_ready'}\n- unavailable_reason: (none)\n- tool: reader`)
  expect(expandCapabilityCards(compactCapabilityCards(cards))).toBe(cards.join('\n'))
  const table = JSON.parse(compactCapabilityCards(cards).split('\n')[1]!)
  expect(table.rows).toHaveLength(35)
  expect(table.columns).toEqual(['id', 'version', 'purpose', 'readiness', 'unavailable_reason', 'tool'])
})

function render(
  manifest: Record<string, unknown>,
  toolNames = ['connected_system_read', 'connected_system_operations_list', 'chat_message_create'],
  chatCapabilities: Record<string, unknown> = {},
  chatUploads: Array<Record<string, unknown>> = []
) {
  return expandCapabilityCards(renderCanonicalAgentChatPrompt({
    context: {
      loadedAt: new Date('2026-08-22T20:00:00.000Z'),
      agent: { name: 'SARA' },
      currentInteraction: null,
      transcript_messages: [],
      mail_source_identities: [],
      uconnector_connections: [],
      selected_tool_hints: [],
      chat_uploads: chatUploads,
      tool_broker_manifest: manifest,
      chat_capabilities: {
        toolBrokerHarnessReady: true,
        opportunityResearchReady: true,
        caseResearchReady: true,
        opportunityResearchChatBindingReady: true,
        caseResearchChatBindingReady: true,
        ...chatCapabilities,
      },
    } as any,
    toolDefinitions: canonicalAgentNativeToolDefinitions.filter((tool) =>
      toolNames.includes(tool.name)
    ),
  }))
}

describe('Canonical agent runtime capability omission disclosure', () => {
  it('names inserted-text provenance, the thought-number form and what stays unreadable', () => {
    const prompt = render({}, ['get_my_capabilities', 'workspace_read', 'chat_message_create'])
    expect(prompt).toContain('content inside <inserted_text author="…">')
    expect(prompt).toContain('unless author="owner"')
    expect(prompt).toContain('The historical form <eingefuegt verfasser="…">')
    expect(prompt).toContain('Thought numbers: name a thought number only together with its title')
    expect(prompt).toContain('"<Title> (T<n>)"')
    const directory = markdownBlock(prompt, 'Capability directory')
    expect(directory).toContain('- not readable: development evidence, repository')
    expect(directory).toContain('- editable: only the artifacts')
    expect(directory).toContain('artifact_create')
    expect(directory).toContain('artifact_ref, revision_ref and outputs')
  })

  it('5.2 renders the core tool names and every withheld tool with its reason as markdown lines', () => {
    const names = ['get_my_capabilities', 'workspace_read', 'knowledge_remember', 'board_field_archive', 'company_update']
    const prompt = render({}, names)
    expect(prompt).toContain('## Tools')
    expect(prompt).toContain('## Capability directory')
    expect(prompt).toContain('Connections complete: ')
    expect(prompt).not.toContain('sha256')
    const coreTools = prompt.match(/^- core tools: (.+)$/m)![1]!.split(', ')
    expect(coreTools.sort()).toEqual(['get_my_capabilities', 'workspace_read', 'knowledge_remember'].sort())
    const withheld = [...prompt.matchAll(/^- withheld: ([^ ]+) \(([^)]+)\): (.+)$/gm)]
    for (const tool of withheld) {
      expect(tool[2]).toEqual(expect.any(String))
      expect(tool[3]).toEqual(expect.any(String))
    }
  })

  it('projects every connection to its stable reference, name and status without resource or private metadata', () => {
    const connections = Array.from({ length: 35 }, (_, index) => ({
      id: `connection-${index}`,
      display_name: `Service ${index} & team`,
      status: index === 34 ? 'failed' : 'connected',
      health: { auth_state: 'verified', verified_at: '2026-10-18T13:49:34.821Z',
        checked_at: '2026-10-18T13:49:30.000Z', stale_at: null },
      status_message: 'private-status-detail',
      base_host: 'private-provider-host',
      keywords: ['private-keyword'],
      resource_count: 40,
      resources_listed: 30,
      resources: [{ resource_key: 'private-resource', operations: ['private-operation'] }],
    }))
    const renderConnections = (available: boolean, explore = false) => renderCanonicalAgentChatPrompt({
      context: {
        loadedAt: new Date('2026-10-17T21:00:00Z'),
        mail_source_identities: [], selected_tool_hints: [], chat_uploads: [], transcript_messages: [],
        uconnector_connections_load_state: { status: 'loaded' },
        uconnector_connections: connections,
      } as any,
      toolDefinitions: canonicalAgentNativeToolDefinitions.filter((tool) =>
        (available && tool.name === 'uconnector_connection_action') ||
        (explore && tool.name === 'connected_system_operations_list')
      ),
    }).match(/## Verbindungen\n[\s\S]*?(?=\n## |\n# |$)/)![0]
    const inventory = renderConnections(true)
    expect(inventory.match(/^### Verbindung /gm)).toHaveLength(connections.length)
    for (const connection of connections) {
      expect(inventory).toContain(`### Verbindung ${connection.id}`)
      expect(inventory).toContain(`- display_name: ${connection.display_name}`)
      expect(inventory).toContain(`- status: ${connection.status}`)
      expect(inventory).toContain(`- verified_at: ${connection.health.verified_at}`)
      expect(inventory).toContain(`- checked_at: ${connection.health.checked_at}`)
    }
    expect(inventory).not.toContain('private-')
    expect(inventory).not.toContain('resources:')
    expect(inventory).toContain('- resource_inventory: status=on_demand, tool=uconnector_connection_action, action=list_resources')
    expect(inventory).toContain(
      'get_my_capabilities(include_schemas=true, tool_names=["uconnector_connection_action"])'
    )
    expect(renderConnections(false)).toContain('- resource_inventory: status=unavailable')
    expect(connections[34].resources).toHaveLength(1)
    const exploreInventory = renderConnections(false, true)
    expect(exploreInventory.match(/^### Verbindung /gm)).toHaveLength(connections.length)
    expect(exploreInventory).toContain('- auth_state: verified')
    expect(exploreInventory).toContain('- verified_at: 2026-10-18T13:49:34.821Z')
    expect(exploreInventory).toContain('- checked_at: 2026-10-18T13:49:30.000Z')
    expect(exploreInventory).toContain('- stale_at: unknown')
    expect(exploreInventory).not.toContain('private-')
    expect(exploreInventory).not.toContain('2026-10-17T21:00:00')
  })

  it.each([
    [{ status: 'failed', reason: 'load_failed' }, [], 'failed'],
    [undefined, [], 'failed'],
    [{ status: 'loaded' }, [], 'empty'],
  ])('preserves failed or empty connection inventory state %j', (state, connections, expected) => {
    const prompt = renderCanonicalAgentChatPrompt({
      context: {
        loadedAt: new Date('2026-10-17T21:00:00Z'),
        mail_source_identities: [], selected_tool_hints: [], chat_uploads: [], transcript_messages: [],
        uconnector_connections_load_state: state,
        uconnector_connections: connections,
      } as any,
      toolDefinitions: [],
    })
    expect(prompt.includes('- Verbindungen: keine')).toBe(expected === 'empty')
    expect(prompt.includes('- load_status: failed')).toBe(expected === 'failed')
  })

  it('treats an attached excerpt as a preview with exact-version provenance', () => {
    const assetId = '11111111-1111-4111-8111-111111111111'
    const versionId = '22222222-2222-4222-8222-222222222222'
    const prompt = render(
      {},
      ['connected_system_read', 'connected_system_operations_list', 'chat_message_create'],
      {},
      [
        {
          attached_message_id: '33333333-3333-4333-8333-333333333333',
          context_scope: 'current_turn',
          asset_id: assetId,
          asset_version_id: versionId,
          filename: 'recording.mp3',
          mime: 'audio/mpeg',
          readiness: 'ready',
          coverage_status: 'complete_for_request',
          excerpt_char_count: 2_000,
          full_text_char_count: 8_420,
          has_more: true,
          text_excerpt: 'Preview text',
          audio: { transcript: 'available' },
        },
      ]
    )

    expect(prompt).toContain(`### Upload ${assetId}`)
    expect(prompt).toContain(`- asset_version_id: ${versionId}`)
    expect(prompt).toContain('- full_text_char_count: 8420')
    expect(prompt).toContain('- excerpt_char_count: 2000')
    expect(prompt).toContain('- has_more: true')
    expect(prompt).toContain('An excerpt is a preview, not the stored-text limit')
    expect(prompt).toContain('If no reviewed exact-version text read is available')
    expect(prompt).toContain('disclose that only the available preview can be used')
    expect(prompt).toContain('disclose the returned coverage and its limitation')
    expect(prompt).not.toContain('use `document_text_read` with its listed `asset_id`')
  })

  it('guides complete reads of a pinned attachment through the advertised Broker capability', () => {
    const assetId = '11111111-1111-4111-8111-111111111111'
    const versionId = '22222222-2222-4222-8222-222222222222'
    const prompt = render(
      {
        capabilities: [
          {
            id: 'sara.asset.text.read',
            version: '1.0.0',
            provider: 'sara',
            purpose: 'Read exact extracted text for one asset.',
            when_to_use: 'Use for the complete text of an exact attached source.',
            entities: ['asset'],
            modes: ['read'],
            available: true,
            invocation: { tool_name: 'connected_system_read' },
          },
        ],
      },
      ['connected_system_read', 'connected_system_operations_list', 'chat_message_create'],
      {},
      [
        {
          attached_message_id: '33333333-3333-4333-8333-333333333333',
          context_scope: 'current_turn',
          asset_id: assetId,
          asset_version_id: versionId,
          filename: 'recording.mp3',
          mime: 'audio/mpeg',
          readiness: 'ready',
          coverage_status: 'complete_for_request',
          excerpt_char_count: 2_000,
          full_text_char_count: 8_420,
          has_more: true,
          text_excerpt: 'Preview text',
          audio: { transcript: 'available' },
        },
      ]
    )

    const capability = cardBlock(prompt, 'sara.asset.text.read')
    expect(capability).toContain('(1.0.0)')
    expect(capability).toContain('- available: true')
    expect(capability).toContain('- tool: connected_system_read')
    expect(capability).not.toContain('- invocation:')
    expect(prompt).toContain('get_my_capabilities(include_schemas=true)')
    expect(prompt).toContain('capability_id: "sara.asset.text.read"')
    expect(prompt).toContain('capability_version: "1.0.0"')
    expect(prompt).toContain('the exact attached `asset_id` and `asset_version_id`')
    expect(prompt).toContain('max_chars: 12000')
    expect(prompt).toContain('result.records[0].text_exact')
    expect(prompt).toContain('asset_text_cursor')
    expect(prompt).toContain('result.records[0].access.next_cursor')
    expect(prompt).toContain('continue until `has_more` is false')
    expect(prompt).toContain('do not answer from the preview')
    expect(prompt).toContain(
      'exhausting text ranges does not prove the underlying extraction itself was complete'
    )
    expect(prompt).not.toContain('document_text_read')
  })

  it.each(['opportunity.research', 'case.research'])(
    'renders %s uncertainty on the actual internal-tail prompt surface',
    (id) => {
      const prompt = render({
        capabilities: [],
        internal_capabilities: [
          {
            id,
            version: '1.0.0',
            provider: 'sara',
            available: false,
            readiness: { probe_status: 'undetermined', raw_exception: 'secret' },
          },
        ],
      })
      const block = cardBlock(prompt, id)
      expect(block).toContain('- available: false')
      expect(block).toContain('- readiness: probe_status=undetermined')
      expect(block).not.toContain('secret')
    }
  )

  it('renders Public Web undetermined readiness with only its human label', () => {
    const prompt = render({
      capabilities: [
        {
          id: 'sara.web.research',
          version: '1.0.0',
          provider: 'sara',
          modes: ['search', 'page_read'],
          available: true,
          unavailable_reason: null,
          readiness: {
            probe_id: 'public_web_search_provider_readiness',
            label: 'Public Web Search',
            probe_status: 'undetermined',
            providers: null,
            decision: 'available_unverified',
            raw_exception: 'credential key=raw-secret provider=brave',
          },
          invocation: { tool: 'connected_system_read' },
        },
      ],
    })
    const block = cardBlock(prompt, 'sara.web.research')

    expect(block).toContain('- available: true')
    expect(block).toContain('- readiness: label=Public Web Search, probe_status=undetermined')
    expect(block).not.toMatch(
      /public_web_search_provider_readiness|raw-secret|credential|brave|serper|raw_exception|chat\.notice/i
    )
  })

  it.each([
    [['search', 'page_read'], 'available'],
    [['page_read'], 'unavailable'],
  ] as const)('renders no uncertainty notice for determined Public Web %s', (modes, decision) => {
    const prompt = render({
      capabilities: [
        {
          id: 'sara.web.research',
          version: '1.0.0',
          provider: 'sara',
          modes: [...modes],
          available: true,
          readiness: {
            probe_id: 'public_web_search_provider_readiness',
            label: 'Public Web Search',
            probe_status: 'determined',
            providers: decision === 'available' ? ['brave'] : [],
            decision,
          },
          invocation: { tool: 'connected_system_read' },
        },
      ],
    })
    const block = cardBlock(prompt, 'sara.web.research')

    expect(block).not.toContain('- readiness: label=Public Web Search')
    expect(block).not.toContain('probe_status=undetermined')
  })

  it('keeps rollout denial authoritative over an undetermined Public Web probe', () => {
    const prompt = render({
      capabilities: [
        {
          id: 'sara.web.research',
          version: '1.0.0',
          provider: 'sara',
          modes: ['search', 'page_read'],
          available: false,
          unavailable_reason: 'Rollout denied.',
          readiness: {
            probe_id: 'public_web_search_provider_readiness',
            label: 'Public Web Search',
            probe_status: 'undetermined',
            providers: null,
            decision: 'available_unverified',
          },
          invocation: { tool: 'connected_system_read' },
        },
      ],
    })
    const block = cardBlock(prompt, 'sara.web.research')

    expect(block).toContain('- available: false')
    expect(block).toContain('- unavailable_reason: Rollout denied.')
    expect(block).not.toContain('- invocation:')
  })

  it('keeps the frozen Core Rule 3 workspace_read sentence intact', () => {
    expect(render({ capabilities: [] })).toContain(
      "3. Every semantic read of connected-system data must go through `connected_system_read` and a durable Broker session. The user's own workspace - calendar, mailbox, contacts, tasks, notes, documents, initiatives, companies, and your own past conversations with this user - is read with `workspace_read`, which is itself a governed Broker capability."
    )
  })

  it('tells workspace_read to continue only with its supported cursor or disclose partial scope', () => {
    const prompt = render({ capabilities: [] }, ['workspace_read', 'chat_message_create'])

    expect(prompt).toContain(
      'For `workspace_read`, treat `coverage.has_more=true` as an incomplete page.'
    )
    expect(prompt).toContain('pass the returned token unchanged with the same read parameters')
    expect(prompt).toContain('(EMAIL uses `email_cursor`)')
    expect(prompt).toContain(
      'If you stop before `coverage.has_more=false`, coverage remains partial for another reason'
    )
    expect(prompt).toContain('clearly disclose the bounded scope and do not claim completeness.')
  })

  it('renders the bounded structured identity list with truthful totals and truncation', () => {
    const prompt = render({
      capabilities: [
        {
          id: 'sara.capability-directory',
          version: '1.0.0',
          provider: 'sara',
          purpose: 'Directory.',
          when_to_use: 'Use the structured capability_omissions block.',
          when_not_to_use: 'Never use as a data source.',
          entities: ['capability'],
          modes: ['directory'],
          available: true,
        },
      ],
      manifest_truncated: true,
      omitted_capability_count: 4_000,
      omitted_distinct_capability_count: 4_000,
      omitted_capability_ids: ['alpha.records.semantic', 'beta&records.semantic'],
      omitted_capability_ids_truncated: true,
    })

    expect(prompt).toContain('## Nicht gezeigte Fähigkeiten')
    expect(prompt).toContain('- omitted_instance_count: 4000')
    expect(prompt).toContain('- omitted_distinct_capability_count: 4000')
    expect(prompt).toContain('- omitted_capability_ids_truncated: true')
    expect(prompt).toContain('- omitted_capability_ids: alpha.records.semantic, beta&records.semantic')
    expect(prompt).toContain('connected_system_operations_list(user_intent=...)')
  })

  it('stamps the block with the snapshot it was rendered from and says which source wins', () => {
    const prompt = render({
      capabilities: [{ id: 'workspace.read', version: '2.0.0', available: true }],
      snapshot_ref: {
        id: '33333333-3333-4333-8333-333333333333',
        generated_at: '2026-08-30T22:04:19.000Z',
      },
      snapshot_verified_at: '2026-08-30T22:09:20.000Z',
    })

    expect(prompt).toContain('- snapshot_ref: 33333333-3333-4333-8333-333333333333')
    expect(prompt).toContain('- as_of: 2026-08-30T22:09:20.000Z')
    expect(prompt).toContain(
      'If a later get_my_capabilities result carries a different capability_snapshot_ref, that result is newer and wins.'
    )
  })

  it('stamps an empty capability block too, and says so when there is nothing to stamp', () => {
    const stamped = render({
      capabilities: [],
      snapshot_ref: { id: 'snapshot-1' },
      snapshot_verified_at: '2026-08-30T22:09:20.000Z',
    })
    expect(stamped).toContain('- snapshot_ref: snapshot-1')
    expect(stamped).toContain('- Fähigkeiten: keine')

    // An unresolvable snapshot must read as unknown, never as a plausible-looking value.
    const unstamped = render({ capabilities: [] })
    expect(unstamped).toContain('- snapshot_ref: unknown')
    expect(unstamped).toContain('- as_of: unknown')
  })

  it('uses one graph-backed Evidence Research card and keeps its admission separate from readiness', () => {
    const callShape =
      'connected_system_read(capability_id=workspace.evidence-research, capability_version=2.0.0, entity=evidence, mode=research, question=<question>, intent=evidence_dossier|timeline|first_contact|relationship_history|document_contract, entities=[{kind:person|company|email|account_email|document|order|project,value:<anchor>}], should_any_terms=[terms], source_account_ids=[optional owned IDs], account_emails=[optional owned emails], selected_candidate_refs=[optional email_message:<uuid> refs], coverage_goal=bounded|sufficient|exhaustive (default exhaustive) => queued durable WorkPlanner handoff (no inline report))'
    const capability = {
      id: 'workspace.evidence-research',
      version: '2.0.0',
      provider: 'sara',
      purpose: 'Plan proof-oriented workspace research as one durable Tool Broker run.',
      entities: ['evidence'],
      modes: ['research'],
      available: true,
      readiness: { status: 'unknown', reason: 'not_measured' },
      invocation: {
        tool_name: 'connected_system_read',
        capability_id: 'workspace.evidence-research',
        capability_version: '2.0.0',
      },
      call_shape: callShape,
    }
    const prompt = render({ capabilities: [capability] }, ['connected_system_read', 'chat_message_create'])
    const block = cardBlock(prompt, 'workspace.evidence-research')

    expect(prompt).not.toContain('<evidence_research_capability>')
    expect(prompt).not.toContain('this block cannot offer the durable research path as callable')
    expect(prompt.match(/### Fähigkeit workspace\.evidence-research \(/g)).toHaveLength(1)
    expect(block).toContain('- available: true')
    expect(block).toContain('- readiness: status=unknown, reason=not_measured')
    const expectedCallShape = [
      '- call_shape: connected_system_read(capability_id=workspace.evidence-research, capability_version=2.0.0, entity=evidence, mode=research, question=<question>, ',
      'intent=evidence_dossier|timeline|first_contact|relationship_history|document_contract, entities=[{kind:person|company|email|account_email|document|order|project,value:<anchor>}], ',
      'should_any_terms=[terms], source_account_ids=[optional owned IDs], account_emails=[optional owned emails], selected_candidate_refs=[optional email_message:<uuid> refs], ',
      'coverage_goal=bounded|sufficient|exhaustive (default exhaustive) => queued durable WorkPlanner handoff (no inline report))',
    ].join('')
    expect(block).toContain(expectedCallShape)
    expect(block).toContain(
      '- invocation: {"tool_name":"connected_system_read","capability_id":"workspace.evidence-research","capability_version":"2.0.0"}'
    )
    const source = readFileSync(
      resolve(process.cwd(), 'src/ai-employees/canonical/sources/chat/prompt.ts'),
      'utf8'
    )
    expect(source).not.toContain("renderField('available', 'true')")

    const deniedPrompt = render(
      {
        capabilities: [
          {
            ...capability,
            available: false,
            unavailable_reason: 'Disabled by the pinned rollout decision.',
          },
        ],
      },
      ['connected_system_read', 'chat_message_create']
    )
    const deniedBlock = cardBlock(deniedPrompt, 'workspace.evidence-research')
    expect(deniedBlock).toContain('- available: false')
    expect(deniedBlock).toContain('- unavailable_reason: Disabled by the pinned rollout decision.')
    expect(deniedBlock).not.toContain('- call_shape:')
    expect(deniedBlock).not.toContain('- invocation:')

    const missingPrompt = render({ capabilities: [] })
    expect(missingPrompt).not.toContain('workspace.evidence-research')
    expect(missingPrompt).not.toContain('<evidence_research_capability>')
  })

  it('renders invocation details only for a currently callable bound tool', () => {
    const prompt = render({
      capabilities: [
        {
          id: 'moco.invoice.semantic',
          version: '2.0.0',
          provider: 'moco',
          entities: ['invoice'],
          modes: ['search'],
          available: false,
          unavailable_reason: 'Rollout denied.',
          invocation: { tool: 'connected_system_read', capability_id: 'moco.invoice.semantic' },
          binding: { capability_id: 'moco.invoice.semantic' },
        },
      ],
    })
    const block = cardBlock(prompt, 'moco.invoice.semantic')

    expect(block).toContain('- available: false')
    expect(block).not.toContain('- invocation:')
    expect(block).not.toContain('- binding:')
  })

  it.each([
    ['sara.task.retrieval', '1.0.0', 'connected_system_read'],
    ['sara.document.retrieval', '1.0.0', 'connected_system_read'],
    ['sara.note.retrieval', '1.0.0', 'connected_system_read'],
    ['workspace.read', '2.0.0', 'workspace_read'],
  ] as const)(
    'renders callable %s with explicit unknown readiness instead of unavailability',
    (id, version, tool) => {
      const prompt = render(
        {
          capabilities: [
            {
              id,
              version,
              provider: 'sara',
              entities: ['workspace'],
              modes: ['read'],
              available: true,
              unavailable_reason: null,
              readiness: { status: 'unknown', reason: 'not_measured' },
              invocation: { tool },
            },
          ],
        },
        ['connected_system_read', 'workspace_read', 'chat_message_create']
      )
      const block = cardBlock(prompt, id)

      expect(block).toContain('- available: true')
      expect(block).toContain('- readiness: status=unknown, reason=not_measured')
      expect(block).toContain('- unavailable_reason: (none)')
      expect(block).not.toContain('- available: false')
      expect(block).not.toContain('not ready')
    }
  )

  it('keeps an unavailable capability denied while disclosing its independent unknown readiness', () => {
    const unavailableReason =
      'No matching internal Tool Broker executor is registered in this runtime.'
    const prompt = render({
      capabilities: [
        {
          id: 'workspace.read',
          version: '2.0.0',
          provider: 'sara',
          entities: ['workspace'],
          modes: ['read'],
          available: false,
          unavailable_reason: unavailableReason,
          readiness: { status: 'unknown', reason: 'not_measured' },
          invocation: { tool: 'workspace_read' },
        },
      ],
    })
    const block = cardBlock(prompt, 'workspace.read')

    expect(block).toContain('- available: false')
    expect(block).toContain('- readiness: status=unknown, reason=not_measured')
    expect(block).toContain(`- unavailable_reason: ${unavailableReason}`)
    expect(block).not.toContain('- invocation:')
  })

  it('does not expose the Broker brief invocation while its admission is unavailable', () => {
    const prompt = render(
      {
        capabilities: [],
        source_summary_create: {
          id: 'toolbroker.brief',
          version: '1.0.0',
          provider: 'sara',
          modes: ['brief'],
          available: false,
          unavailable_reason: 'WorkPlanner readiness is unavailable.',
          invocation: { tool: 'source_summary_create' },
        },
      },
      ['connected_system_read', 'connected_system_operations_list', 'source_summary_create', 'chat_message_create']
    )
    const block = markdownBlock(prompt, 'Kurzbrief-Fähigkeit')

    expect(block).toContain('- available: false')
    expect(block).toContain('- provider: sara')
    expect(block).toContain('- modes: brief')
    expect(block).not.toContain('- tool: source_summary_create')
    expect(block).not.toContain('- call_shape:')
    expect(block).not.toContain('- invocation:')
    expect(prompt).not.toContain('use `source_summary_create`')
  })

  it('advertises the Broker brief only with graph admission, the native tool, and its exact invocation', () => {
    const prompt = render(
      {
        capabilities: [],
        source_summary_create: {
          id: 'toolbroker.brief',
          version: '1.0.0',
          provider: 'sara',
          modes: ['brief'],
          available: true,
          invocation: { tool: 'source_summary_create' },
        },
      },
      ['connected_system_read', 'connected_system_operations_list', 'source_summary_create', 'chat_message_create']
    )
    const block = markdownBlock(prompt, 'Kurzbrief-Fähigkeit')

    expect(block).toContain('- available: true')
    expect(block).toContain('- invocation: {"tool":"source_summary_create"}')
    expect(prompt).toContain('use `source_summary_create`')
  })

  it.each([
    {
      caseName: 'native tool absent',
      invocation: { tool: 'source_summary_create' },
      tools: ['connected_system_read', 'connected_system_operations_list', 'chat_message_create'],
    },
    {
      caseName: 'malformed invocation',
      invocation: { tool: 'connected_system_read' },
      tools: [
        'connected_system_read',
        'connected_system_operations_list',
        'source_summary_create',
        'chat_message_create',
      ],
    },
    {
      caseName: 'extra invocation key',
      invocation: { tool: 'source_summary_create', capability_id: 'toolbroker.brief' },
      tools: [
        'connected_system_read',
        'connected_system_operations_list',
        'source_summary_create',
        'chat_message_create',
      ],
    },
  ])('withholds Broker brief invocation when $caseName', ({ invocation, tools }) => {
    const prompt = render(
      {
        capabilities: [],
        source_summary_create: {
          id: 'toolbroker.brief',
          version: '1.0.0',
          provider: 'sara',
          modes: ['brief'],
          available: true,
          invocation,
        },
      },
      tools
    )
    const block = markdownBlock(prompt, 'Kurzbrief-Fähigkeit')

    expect(block).toContain('- available: false')
    expect(block).toContain('- provider: sara')
    expect(block).toContain('- modes: brief')
    expect(block).not.toContain('- invocation:')
    expect(prompt).not.toContain('use `source_summary_create`')
  })

  it('advertises native research only through exact graph-backed, version-bound invocations', () => {
    const prompt = render(
      {
        capabilities: [],
        snapshot_ref: { id: 'snapshot-1' },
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
      [
        'connected_system_read',
        'connected_system_operations_list',
        'opportunity_research',
        'evidence_dossier_create',
        'chat_message_create',
      ]
    )
    const opportunityBlock = cardBlock(prompt, 'opportunity.research')
    const caseBlock = cardBlock(prompt, 'case.research')

    expect(opportunityBlock).toContain('- available: true')
    expect(opportunityBlock).toContain(
      '- invocation: {"tool":"opportunity_research","capability_id":"opportunity.research","capability_version":"1.0.0"}'
    )
    expect(caseBlock).toContain('- available: true')
    expect(caseBlock).toContain(
      '- invocation: {"tool":"evidence_dossier_create","capability_id":"case.research","capability_version":"1.0.0"}'
    )
    expect(prompt).toContain('use `opportunity_research` before making any claim')
    expect(prompt).toContain('use `evidence_dossier_create` after identifying exact source refs')
  })

  it('renders measured, partial, and undetermined coverage truth without raw loader details', () => {
    for (const measurementStatus of ['measured', 'partial', 'undetermined'] as const) {
      const prompt = render({
        capabilities: [
          {
            id: `coverage.${measurementStatus}`,
            version: '1.0.0',
            provider: 'sara',
            modes: ['search'],
            available: measurementStatus !== 'undetermined',
            unavailable_reason:
              measurementStatus === 'undetermined' ? 'Coverage could not be determined.' : null,
            coverage: {
              measurement_status: measurementStatus,
              message_count: measurementStatus === 'undetermined' ? null : 0,
              raw_exception: 'database password and prepared_object_signal',
            },
            invocation: { tool: 'connected_system_read' },
          },
        ],
      })
      const block = cardBlock(prompt, `coverage.${measurementStatus}`)

      expect(block).toContain(`- coverage_measurement_status: ${measurementStatus}`)
      expect(block).toContain('- coverage_interpretation:')
      expect(block).not.toMatch(/database password|prepared_object_signal|raw_exception/i)
      if (measurementStatus === 'undetermined') {
        expect(block).toContain('do not establish absence')
        expect(block).not.toContain('numeric zero is a measured empty result')
      }
    }
  })

  it.each([
    {
      caseName: 'the graph reference is missing',
      manifest: {},
      tools: ['opportunity_research'],
      chatCapabilities: {},
      rolloutExecutionAllowed: true,
      invocationExtra: undefined,
    },
    {
      caseName: 'the durable Chat harness is unavailable',
      manifest: { snapshot_ref: { id: 'snapshot-1' } },
      tools: ['opportunity_research'],
      chatCapabilities: { toolBrokerHarnessReady: false },
      rolloutExecutionAllowed: true,
      invocationExtra: undefined,
    },
    {
      caseName: 'the source readiness probe failed',
      manifest: { snapshot_ref: { id: 'snapshot-1' } },
      tools: ['opportunity_research'],
      chatCapabilities: { opportunityResearchReady: false },
      rolloutExecutionAllowed: true,
      invocationExtra: undefined,
    },
    {
      caseName: 'the context did not verify the binding',
      manifest: { snapshot_ref: { id: 'snapshot-1' } },
      tools: ['opportunity_research'],
      chatCapabilities: { opportunityResearchChatBindingReady: false },
      rolloutExecutionAllowed: true,
      invocationExtra: undefined,
    },
    {
      caseName: 'the native tool is absent',
      manifest: { snapshot_ref: { id: 'snapshot-1' } },
      tools: [],
      chatCapabilities: {},
      rolloutExecutionAllowed: true,
      invocationExtra: undefined,
    },
    {
      caseName: 'rollout execution is not allowed',
      manifest: { snapshot_ref: { id: 'snapshot-1' } },
      tools: ['opportunity_research'],
      chatCapabilities: {},
      rolloutExecutionAllowed: false,
      invocationExtra: undefined,
    },
    {
      caseName: 'the invocation carries an extra compatibility field',
      manifest: { snapshot_ref: { id: 'snapshot-1' } },
      tools: ['opportunity_research'],
      chatCapabilities: {},
      rolloutExecutionAllowed: true,
      invocationExtra: { fallback_tool: 'evidence_research_start' },
    },
  ])(
    'retains native research identity without call metadata when $caseName',
    ({ manifest, tools, chatCapabilities, rolloutExecutionAllowed, invocationExtra }) => {
      const prompt = render(
        {
          capabilities: [],
          internal_capabilities: [
            {
              id: 'opportunity.research',
              version: '1.0.0',
              provider: 'sara',
              modes: ['search'],
              available: true,
              rollout: { execution_allowed: rolloutExecutionAllowed },
              invocation: {
                tool: 'opportunity_research',
                capability_id: 'opportunity.research',
                capability_version: '1.0.0',
                ...(invocationExtra ?? {}),
              },
            },
          ],
          ...manifest,
        },
        [...tools, 'chat_message_create'],
        chatCapabilities
      )
      const block = cardBlock(prompt, 'opportunity.research')

      expect(block).toContain('- id: opportunity.research')
      expect(block).toContain('- version: 1.0.0')
      expect(block).toContain('- available: false')
      expect(block).toContain('- unavailable_reason:')
      expect(block).not.toContain('- invocation:')
      expect(prompt).not.toContain('use `opportunity_research` before making any claim')
    }
  )

  it('does not advertise omissions when the manifest is complete', () => {
    expect(
      render({
        capabilities: [],
        manifest_truncated: false,
        omitted_capability_count: 0,
        omitted_distinct_capability_count: 0,
        omitted_capability_ids: [],
        omitted_capability_ids_truncated: false,
      })
    ).not.toContain('## Nicht gezeigte Fähigkeiten')
  })
  it('routes requested meeting decks through presentation and requires both exported formats', () => {
    const prompt = render(
      {},
      ['artifact_create', 'chat_message_create']
    )

    expect(prompt).toContain('`artifact_create`')
    expect(prompt).toContain('meeting deck is `presentation`')
    expect(prompt).toContain("outputs: ['pdf', 'pptx']")
    expect(prompt).toContain('never claim an output is ready unless its slot is `ready`')
  })
  it('routes slides from an audio recording to the background job and forbids a finished-claim', () => {
    const prompt = render({}, ['audio_presentation_create', 'artifact_create', 'chat_message_create'])
    expect(prompt).toContain('6e. When the person attaches or refers to an AUDIO recording')
    expect(prompt).toContain("call `audio_presentation_create` with that recording's `asset_id`")
    expect(prompt).toContain('whose `mime` starts with `audio/`')
    expect(prompt).toContain('never say it is finished')
    expect(prompt).toContain('call the tool again with the same `asset_id`')
    expect(prompt).toContain('Ich möchte das vorhandene Transkript verwenden.')
    expect(prompt).toContain('Bitte neu transkribieren.')
    expect(prompt).toContain("transcript: 'reuse'")
    expect(prompt).toContain("transcript: 'fresh'")
    expect(prompt).toContain('legacy value `transcript=reuse`')
    expect(prompt).toContain('legacy value `transcript=fresh`')
    // Without the tool on the surface the rule is absent, not dangling.
    expect(render({}, ['artifact_create', 'chat_message_create'])).not.toContain(
      'audio_presentation_create'
    )
  })
  it('composes a requested chart Page through the canonical pinned-reference contract in one turn', () => {
    const prompt = render({}, ['artifact_create', 'chat_message_create'])
    expect(prompt).toContain('use TWO `artifact_create` calls in this same user turn')
    expect(prompt).toContain("type: 'page', schema: 'page.v1'")
    expect(prompt).toContain("template: 'custom'")
    expect(prompt).toContain('{ kind: \'chart\', artifact_ref, revision_ref }')
    expect(prompt).toContain('KPI and table content in `kind: \'text\'` sections')

    const chart = artifactCreateSchema.parse({
      type: 'chart',
      title: 'Fake 2025 monthly revenue',
      vega_lite_spec: {
        $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
        data: {
          values: [
            { month: 'Jan', revenue: 10 },
            { month: 'Feb', revenue: 12 },
          ],
        },
        mark: 'bar',
        encoding: {
          x: { field: 'month', type: 'ordinal' },
          y: { field: 'revenue', type: 'quantitative' },
        },
      },
    })
    expect(chart.type).toBe('chart')

    const page = artifactCreateSchema.parse({
      type: 'page',
      schema: 'page.v1',
      title: 'Fake 2025 revenue dashboard',
      spec: {
        schema: 'page.v1',
        template: 'custom',
        title: 'Fake 2025 revenue dashboard',
        sections: [
          {
            kind: 'chart',
            artifact_ref: 'art_chart0000000000000000000a',
            revision_ref: '44444444-4444-4444-8444-444444444444',
          },
          {
            kind: 'text',
            text: 'KPI: annual revenue $132\\n\\n| Month | Revenue |\\n| --- | ---: |\\n| Jan | $10 |\\n| Feb | $12 |',
          },
        ],
      },
    })
    expect(page.type).toBe('page')
    expect(pageSpecSchema.safeParse(page.spec).success).toBe(true)
    expect(
      pageSpecSchema.safeParse({
        ...page.spec,
        sections: [{ kind: 'chart', artifact_ref: 'art_chart0000000000000000000a' }],
      }).success
    ).toBe(false)
  })
})


it('retains routing hints and callable shapes in compact Broker cards without executable schema duplication', () => {
  const capabilities = [
    { id: 'connected.first', version: '1.0.0', provider: 'connector', name: 'First readable resource',
      available: true, tool: 'connected_system_read', purpose: 'Read <stored> source text & its metadata',
      when_to_use: 'Use for complete stored transcripts and named documents.',
      call_shape: 'connected_system_read(query=<selected query>)',
      readiness: { status: 'ready', reason: 'measured' }, invocation: { tool: 'connected_system_read', secret_shape: 'NOT_AN_ACTIVE_SCHEMA' } },
    { id: 'connected.second', version: '2.0.0', provider: 'connector', name: 'Second resource', available: false,
      purpose: 'Discover another complete source', when_to_use: 'Use when this source is ready.',
      call_shape: 'UNAVAILABLE_CALL_SHAPE',
      unavailable_reason: 'not_ready', readiness: { status: 'unknown', reason: 'not_measured' } },
  ]
  const before = JSON.stringify(capabilities), prompt = render({ capabilities }, ['get_my_capabilities', 'connected_system_read', 'connected_system_operations_list', 'chat_message_create'])
  const block = markdownBlock(prompt, 'Werkzeugbroker-Fähigkeiten')
  for (const capability of capabilities) {
    expect(block).toContain(`### Fähigkeit ${capability.id} (${capability.version})`)
    expect(block).toContain(`- label: ${capability.name}`)
  }
  expect(block).toContain('- available: true')
  expect(block).toContain('- available: false')
  expect(block).toContain('- readiness: status=unknown, reason=not_measured')
  expect(block).toContain('- unavailable_reason: not_ready')
  expect(block).toContain('get_my_capabilities(include_schemas=true)')
  expect(block).not.toContain('NOT_AN_ACTIVE_SCHEMA')
  expect(block).toContain('- purpose: Read <stored> source text & its metadata')
  expect(block).toContain(`- when_to_use: ${capabilities[0]!.when_to_use}`)
  expect(block).toContain(`- purpose: ${capabilities[1]!.purpose}`)
  expect(block).toContain(`- when_to_use: ${capabilities[1]!.when_to_use}`)
  expect(block).toContain('- call_shape: connected_system_read(query=<selected query>)')
  expect(block).not.toContain('UNAVAILABLE_CALL_SHAPE')
  expect(JSON.stringify(capabilities)).toBe(before)
})


it('retains full Broker-card details when no authorized discovery tool can recover them', () => {
  const prompt = render({ capabilities: [{ id: 'connected.full', version: '1.0.0', available: true,
    purpose: 'Complete unavailable-on-demand description', invocation: { tool: 'connected_system_read', capability_id: 'connected.full' },
    binding: { capability_id: 'connected.full' } }] }, ['connected_system_read', 'chat_message_create'])
  expect(prompt).toContain('- purpose: Complete unavailable-on-demand description')
  expect(prompt).toContain('- invocation: {"tool":"connected_system_read","capability_id":"connected.full"}')
  expect(prompt).not.toContain('Complete identities/readiness of the admitted cards below')
})


it('renders every chat context frame as markdown headings and field lines without XML scaffolding', () => {
  const owner = renderOwnerSystemPromptPrefix([
    { scope: 'tenant_default', id: 'p1', profile_id: 'prof-1', version: 1, content: 'Erster Text\n' },
    { scope: 'selected_profile', id: 'p2', profile_id: 'prof-2', version: 2, content: 'Zweiter Text' },
  ])
  expect(owner).toContain('# Owner-Systemtexte')
  expect(owner).toContain('## Mandant-Standard · Profil prof-1 · p1 · Version 1 · 12 von 12 Bytes')
  expect(owner).toContain('## Ausgewähltes Profil · Profil prof-2 · p2 · Version 2 · 12 von 12 Bytes')
  expect(owner).toContain('Erster Text\n')
  expect(owner).not.toContain('<owner_system_prompt')

  const prompt = renderCanonicalAgentChatPrompt({
    context: {
      loadedAt: new Date('2026-12-11T10:00:00Z'),
      owner_system_prompt_prefix: owner,
      agent: { name: 'SARA', role_name: 'Assistenz' },
      currentInteraction: { id: 'u1', full_name: 'Owner', email: 'o@example.test' },
      transcript_messages: [],
      chat_message_sent_at: { m1: '2026-12-11T09:00:00.000Z' },
      messages: [{ id: 'm1', role: 'user', content: 'Hallo' }],
      mail_source_identities: [{ source_account_id: 'a1', account_email: 'o@example.test', provider: 'gmail',
        account_label: null, status: 'ok', is_primary: true }],
      mail_accounts: [{ address: 'o@example.test', provider: 'gmail', read: true, mail_product_enabled: true,
        last_account_delta_sync_at: null, send: false, reason: 'kein Versand', mail_count: 3, import_runs: [] }],
      uconnector_connections_load_state: { status: 'loaded' },
      uconnector_connections: [],
      capability_directory_connections: [],
      selected_tool_hints: [{ key: 'k', label: 'Label', category: null, description: null,
        tool_keys: ['connected_system_read'] }],
      chat_uploads: [{ asset_id: 'as1', context_scope: 'current_turn', filename: 'f.txt', readiness: 'ready',
        excerpt_char_count: 0, has_more: false, text_excerpt: null }],
      conversation_files: { status: 'available', files: [{ asset_id: 'as1', filename: 'f.txt', kind: 'text',
        provenance: ['upload'] }], unavailable_reference_count: 0 },
      presentation_templates: { status: 'unavailable' },
      tool_broker_manifest: { capabilities: [], snapshot_ref: { id: 's1' } },
    } as any,
    toolDefinitions: canonicalAgentNativeToolDefinitions.filter((tool) => tool.name === 'chat_message_create'),
  })

  for (const heading of ['## Auftrag', '## Tools', '## Capability directory',
    '## Werkzeugbroker-Fähigkeiten', '## Ausgewählte Werkzeughinweise', '## Chat-Uploads',
    '## Gesprächsdateien', '## Präsentationsvorlagen', '## Verbindungen',
    '## Chat-Nachrichtenzeitpunkte', '## Aktuelle Interaktion', '## Mail-Konten',
    '## Werkzeugbroker-Schnappschuss']) {
    expect(prompt).toContain(heading)
  }
  expect(prompt).toContain('Connections complete: yes')
  expect(prompt).toContain('- active_user_name: Owner')
  expect(prompt).toContain('- message: id=m1, role=user')
  expect(prompt).toContain('### Konto o@example.test')
  expect(prompt).toContain('- is_primary: true')
  expect(prompt).toContain('### Upload as1')
  expect(prompt).toContain('### Hinweis k')
  expect(prompt).toContain('- Verbindungen: keine')
  expect(prompt).not.toMatch(/<\/?(owner_authored_system_prompts|owner_system_prompt|native_tool_catalog|capability_directory|uconnector_connections|tool_broker_capabilities|tool_broker_brief_capability|selected_tool_hints|chat_uploads|mail_identity|mail_accounts|current_interaction|conversation_files|chat_message_timestamps|capability_omissions|capability_cards|presentation_templates|assignment|tool_broker_snapshot)[\s>/]/)
  expect(prompt).not.toContain('{"type":')
})

it('supplies the complete authorized native read contract once in the two-rail fixed policy', () => {
  const read = canonicalAgentNativeToolDefinitions.find(tool => tool.name === 'workspace_read')!
  const context = { loadedAt: new Date('2026-11-08T22:00:00Z'), agent: { name: 'SARA' },
    currentInteraction: null, transcript_messages: [], mail_source_identities: [], uconnector_connections: [],
    selected_tool_hints: [], chat_uploads: [], tool_broker_manifest: { capabilities: [] },
    chat_tool_surface: 'two_rail' } as any
  const make = (toolDefinitions = [read], extra = {}) => renderCanonicalAgentChatPrompt({
    context: { ...context, ...extra }, toolDefinitions,
  })
  const prompt = make()
  const marker = '[IMPLICIT NATIVE SCHEMA; preflight-owned]'
  expect(prompt.split(marker)).toHaveLength(2)
  const supplied = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length).trimStart().split('\n')[0]!)
  expect(supplied).toEqual(read)
  expect(prompt).toContain('no get_my_capabilities round is required for this reader')
  expect(prompt).not.toContain('workspace_read is NOT implicitly loaded')
  expect(make([])).not.toContain(marker)
  expect(make([read], { chat_tool_surface: 'classic' })).not.toContain(marker)
  expect(make([read], { chat_tool_surface: undefined })).not.toContain(marker)
})

it('replaces the bare load-workspace_read-first instruction with the IMPLICIT NATIVE SCHEMA reference in the two-rail execute description', () => {
  const execute = getTwoRailChatToolDefinitions().find(tool => tool.name === 'execute')!
  expect(execute.description).toContain('IMPLICIT NATIVE SCHEMA')
  expect(execute.description).toContain('in proactive turns load it with include_schemas=true first')
  expect(execute.description).not.toMatch(/load\s+workspace_read\b[^.]*first(?!.*in proactive turns)/)
})

it('names an owner mail identity once: no login line next to the same mailbox address', () => {
  const base = {
    loadedAt: new Date('2026-12-11T10:00:00Z'),
    agent: { name: 'SARA' },
    transcript_messages: [], mail_accounts: [], uconnector_connections: [],
    selected_tool_hints: [], chat_uploads: [], tool_broker_manifest: { capabilities: [] },
    mail_source_identities: [{ source_account_id: 'acc-1', account_email: 'owner@example.test',
      provider: 'microsoft', account_label: 'Haupt', status: 'active', is_primary: true }],
  } as any
  const renderWith = (email: string | null) => renderCanonicalAgentChatPrompt({
    context: { ...base, currentInteraction: { id: 'u1', display_name: 'Owner', email } }, toolDefinitions: [],
  })
  const duplicate = renderWith('Owner@Example.Test')
  expect(duplicate.match(/owner@example\.test/gi)).toHaveLength(1)
  expect(duplicate).not.toContain('- login_profile_email:')
  expect(duplicate).toContain('- account_email: owner@example.test')
  expect(renderWith('login@example.test')).toContain('- login_profile_email: login@example.test')
})
