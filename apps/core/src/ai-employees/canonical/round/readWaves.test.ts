// What runs at once. The expected effect of every tool stands here in words of its own and is never taken from the
// registry: a wrong entry there has to turn this file red.
import { describe, expect, it } from 'vitest'
import { listCanonicalAgentToolRegistryEntries } from '../tools/registry'
import { TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS } from '../tools/schemas'
import { callKind, readWaves } from './readWaves'

type Args = Record<string, unknown>
const handles: Record<string, { tool: string; defaults?: Args }> = {
  'operation:mail': { tool: 'connected_system_read' }, 'operation:draft': { tool: 'email_draft_create' },
  'operation:research': { tool: 'connected_system_read', defaults: { capability_id: 'workspace.evidence-research' } },
}
const kind = (name: string, args: Args = {}) =>
  callKind({ name, arguments: args }, async operation => operation.startsWith('operation:') ? handles[operation] ?? null : { tool: operation })
const execute = (operation: unknown, args: unknown = {}) => kind('execute', { operation, arguments: args })
/** Called directly, through execute, and through execute with the arguments as text. */
const kinds = async (name: string, args: Args = {}) =>
  [await kind(name, args), await execute(name, args), await execute(name, JSON.stringify(args))]
const three = (value: string) => [value, value, value]

// They show what is stored or what another system holds. Nothing the user or SARA can find exists afterwards that did not before.
const READS = `calculate get_my_capabilities team_work_discover crm_contact_lookup_one crm_contact_photo_candidates crm_contact_lookup_many
  crm_contact_search_text email_thread_lookup_one email_thread_lookup_many email_thread_search_text email_message_lookup_one
  email_message_lookup_many email_message_search email_message_search_text evidence_research_status_read workspace_read
  connected_system_read connected_result_read connected_system_operations_list connected_record_find connected_search_status_read
  email_classification_read opportunity_research source_chain_trace signature_status_verification evidence_dossier_get
  item_find_by_name pending_proposals_read item_open_questions_read calendar_event_lookup_many calendar_event_lookup_one
  calendar_account_list known_item_lookup_one known_item_lookup_many known_item_bundle_read item_facts_read document_facts_read
  item_relationships_read task_lookup_one note_lookup_one document_find document_lookup_one document_text_read document_text_search
  company_lookup_one company_acceptance_list initiative_lookup_one project_work_read initiative_goal_lookup_one
  initiative_deliverable_lookup_one ai_proposal_lookup_one employee_work_item_lookup_one web_search web_browse web_page_read`.split(/\s+/)

describe('kind of a call', () => {
  it('is a read for the tools that only show something, and a change for every other tool', async () => {
    const names = listCanonicalAgentToolRegistryEntries().map(entry => entry.name as string).filter(name => name !== 'execute')
    expect(READS.filter(name => !names.includes(name))).toEqual([])
    for (const name of names) expect([name, ...await kinds(name)]).toEqual([name, ...three(READS.includes(name) ? 'read' : 'change')])
    expect(await kind('mail_latest')).toBe('read')
    expect(await execute('data.query', { entity: 'task' })).toBe('read')
  })
  it.each<[string, string, Args]>([
    ['a screenshot is a new file', 'web_browse', { url: 'https://example.com', operation: 'screenshot' }],
    ['a PDF is a new file', 'web_browse', { url: 'https://example.com', operation: 'pdf' }],
    ['an operation nobody listed', 'web_browse', { url: 'https://example.com', operation: 'Extract' }],
    ['evidence research starts a run', 'connected_system_read', { capability_id: 'workspace.evidence-research', entity: 'evidence', mode: 'research' }],
    ['a video import creates files', 'connected_system_read', { capability_id: 'sara.youtube.transcript', mode: 'import' }],
    ['a video analysis starts a run', 'connected_system_read', { capability_id: 'sara.youtube.transcript', mode: 'analyze' }],
    ['a video without a mode', 'connected_system_read', { capability_id: 'sara.youtube.transcript' }],
    ['a capability nobody listed', 'connected_system_read', { capability_id: 'broker_reference_7', mode: 'search' }],
    ['a summary of sources starts a run', 'source_summary_create', { subject: { entity: 'company', query: 'Acme' } }],
    ['a dossier starts a run', 'evidence_dossier_create', {}],
  ])('is a change: %s', async (_, name, args) => { expect(await kinds(name, args)).toEqual(three('change')) })
  it.each<[string, Args]>([
    ['web_browse', { url: 'https://example.com' }], ['web_browse', { url: 'https://example.com', operation: 'extract' }],
    ['web_browse', { url: 'https://example.com', operation: 'render' }],
    ['connected_system_read', { provider: 'moco', entity: 'invoice', mode: 'latest_n' }],
    ['connected_system_read', { capability_id: 'sara.web.research', mode: 'page_read' }],
    ['connected_system_read', { capability_id: 'sara.youtube.transcript', mode: 'source' }],
    ['connected_system_read', { capability_id: 'sara.youtube.transcript', mode: 'result' }],
  ])('is a read: %s %j', async (name, args) => { expect((await kinds(name, args)).slice(0, 2)).toEqual(['read', 'read']) })
  it('has an answer for every capability a connector read can address', async () => {
    const changing = []
    for (const id of TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS)
      if (await kind('connected_system_read', { capability_id: id, mode: 'search' }) === 'change') changing.push(id)
    // A new capability appears here until somebody has decided whether it only reads.
    expect(changing).toEqual(['sara.youtube.transcript', 'workspace.evidence-research'])
  })
  it('reads arguments sent as text the way admission does', async () => {
    expect(await execute('web_browse', '{"url":"https://example.com","operation":"extract"}')).toBe('read')
    // Text that names a provider or a capability is never opened. Admission refuses that call, so it is no read either.
    expect(await execute('connected_system_read', '{"provider":"moco","mode":"latest_n"}')).toBe('change')
  })
  it('counts everything it cannot name or read as a change', async () => {
    expect(await Promise.all([kind('unknown'), execute('unknown'), execute(undefined), execute('data.change'), execute('operation:gone'),
      execute('web_browse', '{"operation":'), execute('connected_system_read', 7)])).toEqual(Array(7).fill('change'))
  })
  it('resolves a handle of the catalogue to its tool and to what the handle sets', async () => {
    expect([await execute('operation:mail'), await execute('operation:draft'), await execute('operation:research', { question: 'Q' })])
      .toEqual(['read', 'change', 'change'])
  })
  it.each([
    'const name = ["knowledge", "remember"].join("_"); return await sara[name]({})',
    'const tools = sara; return await tools.tasks.list({})', 'return await call("knowledge_" + "remember", {})',
  ])('counts a program as writing when the name of an operation is hidden: %s', async source => {
    expect(await kind('sara_code_mode', { source })).toBe('writing_program')
  })
  it('knows from its source whether a program names a write', async () => {
    const reads = 'return await sara.tasks.list({})', writes = 'return await sara.knowledge_remember({})'
    expect([await kind('sara_code_mode', { source: reads }), await kind('sara_code_mode', { source: writes }), await kind('sara_code_mode')])
      .toEqual(['program', 'writing_program', 'writing_program'])
    expect([await execute('code.run', { source: reads }), await execute('code.run', JSON.stringify({ source: writes }))])
      .toEqual(['program', 'writing_program'])
  })
})

it('separates only at a change and after a program that writes', () => {
  const shape = (...kinds: Parameters<typeof readWaves>[0][number]['kind'][]) => readWaves(kinds.map(kind => ({ kind }))).map(wave => wave.length)
  expect(shape('read', 'read', 'program', 'read', 'program')).toEqual([5])
  expect(shape('read', 'writing_program', 'read')).toEqual([2, 1])
  expect(shape('read', 'change', 'change', 'read', 'read')).toEqual([1, 1, 1, 2])
  expect(shape()).toEqual([])
})
