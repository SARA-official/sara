import { expect, it } from 'vitest'
import { createModelReferenceEgress, resolveModelReferences } from '../../../toolbroker/ModelReferenceBroker'
import { createCitationChoices } from '../session/knowledgeCitations'
import { chatToolModelView } from './chatToolModelView'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const snapshot = (over: object) => ({ schema: 'sara.runtime-capability-snapshot.v3', runtime: { agent_session_run_id: id(1) }, native_schema_activation: { accepted_tool_names: ['knowledge_retract'] },
  inventory_index: { available_tool_keys: ['knowledge_retract', 'note_create', 'task_create'], unavailable_tool_keys: [] }, schema_selection: { requested: true, scope: 'exact_tool_names', selected_tool_names: ['knowledge_retract'] },
  tools: { available: [{ key: 'knowledge_retract', write: true, description: 'Withdraw one entry. Give its unit_id.' }], unavailable: [], input_schema_fragments: [{ tool_key: 'knowledge_retract', fragment_index: 0, fragment_count: 1,
    json_text: JSON.stringify({ type: 'object', properties: { action: { type: 'string', enum: ['retract', 'restore'] }, unit_id: { type: 'string', format: 'uuid' }, user_quote: { type: 'string', maxLength: 40, description: 'The exact words.' },
      parts: { type: 'array', minItems: 1, items: { oneOf: [{ type: 'object', required: ['name'], properties: { name: { type: 'string' } } }, { type: 'string' }] } } }, required: ['action', 'unit_id'], additionalProperties: false }) }] },
  semantic_capabilities: {}, operations: [], pagination: { item_count: 2, total_item_count: 2, has_more: false }, ...over })

it('gives the contract that was asked for, and the others as a number with a way to them', () => {
  const text = chatToolModelView('get_my_capabilities', { tool_names: ['knowledge_retract'], include_schemas: true }, JSON.stringify(snapshot({})))
  for (const part of ['## Loaded: knowledge_retract. You can use it now with execute.\n\n### `knowledge_retract`\nchanges data · execute(operation="knowledge_retract", arguments={...})', 'Withdraw one entry. Give its unit_id.',
    '- `action`: required, string, one of "retract", "restore"', '- `unit_id`: required, the sign of the entry, for example "[18]"', '- `user_quote`: optional, string, max length 40. The exact words.',
    '- `parts`: optional, array, min items 1', '- `name`: required, string', '2 other operations are not listed here.']) expect(text).toContain(part)
  expect(text).not.toMatch(/note_create|json_text|\{"|agent_session|00000000|page next/)
  // A part of a long contract is never passed off as the whole.
  const cut = snapshot({ native_schema_activation: { accepted_tool_names: [] }, tools: { available: [], unavailable: [], input_schema_fragments: [{ tool_key: 'knowledge_retract', fragment_index: 1, fragment_count: 3, json_text: '"action":' }] } })
  expect(chatToolModelView('get_my_capabilities', {}, JSON.stringify(cut))).toContain('## Not complete yet: knowledge_retract. Repeat the same call with page next for the rest.\n\n### `knowledge_retract`\nArguments, part 2 of 3\n"action":')
})

it('offers the sign of an entry only where the server resolves it', () => {
  const uuid = { type: 'string', format: 'uuid' }, json_text = JSON.stringify({ type: 'object', properties: { target_contact_id: uuid, source_account_ids: { type: 'array', items: uuid }, field_choices: { type: 'object', additionalProperties: uuid },
    selections: { type: 'array', items: { type: 'object', properties: { sourceMailId: uuid } } }, board_filter: { type: 'object', properties: { field_id: uuid, values: { type: 'array', items: { anyOf: [uuid, { type: 'number' }] } } } } } })
  const text = chatToolModelView('get_my_capabilities', {}, JSON.stringify(snapshot({ tools: { available: [], unavailable: [], input_schema_fragments: [{ tool_key: 'knowledge_retract', fragment_index: 0, fragment_count: 1, json_text }] } })))
  for (const part of ['- `target_contact_id`: optional, the sign of the entry', '- `field_choices`: optional, object, any other field: - the sign of the entry', '- `sourceMailId`: optional, the sign of the entry', '- `field_id`: optional, the sign of the entry', '    - string, format uuid']) expect(text).toContain(part)
  expect(text.match(/the sign of the entry/g)).toHaveLength(5)
})

it('names found operations by the name that runs them', () => {
  const text = chatToolModelView('get_my_capabilities', { query: 'forget' }, JSON.stringify({ schema: 'sara.capability-search.v1', source_total: 122, has_more: true, errors: [], entries: [
    { handle: 'operation:' + 'a'.repeat(64), kind: 'tool', display: { en: 'Withdraw knowledge' }, description: 'Withdraw one entry.', effect: 'write_internal', state: 'loadable', invocation: { tool: 'knowledge_retract', load: { tool_names: ['knowledge_retract'], include_schemas: true } } },
    { handle: 'operation:' + 'b'.repeat(64), kind: 'connection_operation', display: { en: 'Read invoices' }, description: 'Read.', effect: 'read', state: 'blocked', reason: 'not_connected', connection_display: 'sevDesk', invocation: { tool: 'connected_system_read', capability_id: 'sevdesk.invoice.semantic', connection_id: id(4) } }] }),
    true, undefined, createCitationChoices().headings([]))
  for (const part of ['2 of 122 shown · more with page next', '### `knowledge_retract` · Withdraw knowledge\nchanges data in SARA · loads on use\nContract: get_my_capabilities(tool_names=["knowledge_retract"], include_schemas=true)\nWithdraw one entry.',
    'not available: not connected · connection sevDesk', 'capability_id=sevdesk.invoice.semantic, connection_id=Connection 1']) expect(text).toContain(part)
  expect(text).not.toMatch(/operation:|00000000|\{"/)
})

it('shows what a program computed as text, without fields of the server, and entries by signs that can be given back', () => {
  const choices = createCitationChoices(), cite = choices.headings([])
  const text = chatToolModelView('sara_code_mode', { source: '' }, JSON.stringify({ operation: 'code.run', pageCalls: null, reads: [{ call: 1, operation: 'workspace_read', rows: 2, complete: false, nextCursor: 'pg_' + 'a'.repeat(32), workspaceScope: { entity: 'board', selectors: { read_mode: 'list' } } }],
    result: { incomplete: true, result: { boards: [{ entity: 'board', id: id(7), name: 'Karten', tenantId: id(8), initiative_id: id(9), object_count: 591 }], empty: [], failed: { error_code: 'NOT_FOUND', message: '[NOT_FOUND] Gone.', detected: { provider: 'x' } }, page: { status: 'partial', items: [{ ref: 'company:' + id(5), name: 'Acme' }], read_adapter_meta: { query_shape: 'company.list', limitations: [], coverage: {} } }, note: '## Not a heading\nsecond line', text: JSON.stringify({ found: null }) } }, delivery_coverage: { complete_for_request: false } }), true, undefined, cite)
  for (const part of ['## Program output', '- Read 1 · workspace_read · board · list · 2 entries · more exists', 'Board 1', 'name Karten', 'initiative Initiative 1', 'object count 591', 'empty empty list', '> ## Not a heading', 'found none', 'failed entry not available · message Gone.', 'page page 1 below', '## Page 1 the program passed on · Companies', 'Company 1 `Acme`']) expect(text).toContain(part)
  expect(text).not.toMatch(/00000000|\{"|tenant|pg_|^## Not/m)
  expect(choices.resolve({ board_id: 'Board 1', record_ref: 'Board 1' })).toEqual({ board_id: id(7), record_ref: 'board:' + id(7) })
})

it('says why an operation did not run and what to do', () => {
  const text = chatToolModelView('execute', { operation: 'knowledge_retract', arguments: {} }, JSON.stringify({ status: 'rejected', error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', executed: false,
    message: JSON.stringify({ message: 'This operation is unavailable here.', handle: 'operation:' + 'a'.repeat(64) }) }), false)
  expect(text).toBe('## `knowledge_retract` did not run\nThis operation is unavailable here.')
})

it('says once what was saved, and names the entry by the sign that changes it', () => {
  const sentence = 'Ada prefers short answers.', choices = createCitationChoices(), cite = choices.headings([])
  const entry = { saved_at: '2026-12-25T08:30:00.000Z', valid_from: '2026-12-25T08:30:00.000Z', valid_until: null, said_by: 'owner', wording: sentence, unit_id: id(3), action: 'stored', activated: true, kind: 'preference',
    value: { type: 'string', value: sentence }, source: { source_message_id: id(4), thread_id: id(5), source_quote: 'Remember: short answers for Ada' }, provenance: { source: 'owner', form: 'literal', origin: 'chat' } }
  const receipt = { status: 'activated', unitId: id(3), operationId: id(6), statement: sentence, activated: true, remembered_sentence: sentence, canonical_receipt: 'Gemerkt: ' + sentence, receipt_locale: 'de', receipt_rule: 'The server appends it.', entries: [entry], source_fence_note: 'turn_not_running', what: null, where: null, state_after: null, applies_to_note: 'Saved for this chat only.' }
  const text = chatToolModelView('knowledge_remember', { statement: sentence }, JSON.stringify(receipt), true, undefined, cite)
  expect(text).toBe('## Saved\nAtomic unit 1 · preference · said by the user · valid from Friday 2026-12-25 09:30 Vienna until withdrawn\n> ' + sentence + '\nWords it comes from\n> Remember: short answers for Ada\n\n' +
    'applies to note Saved for this chat only.\n\nThe server adds a receipt line to the answer itself, so do not write one. To correct or withdraw the entry later, give its sign as unit_id.')
  // The sign is the one a read prints for the same entry, and it opens and changes that entry.
  expect(cite.handle!('atomic_unit:' + id(3))).toBe('Atomic unit 1')
  expect(choices.resolve({ unit_id: 'Atomic unit 1', record_ref: 'Atomic unit 1' })).toEqual({ unit_id: id(3), record_ref: 'atomic_unit:' + id(3) })
  // An entry that a read already numbered keeps its number.
  const again = createCitationChoices(), read = again.headings([{ tool: 'workspace_read', purpose: 'result', title: 'Ada', entity_type: 'atomic_unit', entity_id: 'atomic_unit:' + id(3), evidence_ids: ['atomic_unit:' + id(3)] } as never]); read('Ada', 'atomic_unit:' + id(3))
  expect(chatToolModelView('knowledge_correct', {}, JSON.stringify({ status: 'ok', entries: [{ ...entry, action: 'updated' }] }), true, undefined, read)).toContain('## Corrected\n[1] · preference')
  // The same through the carrier.
  expect(chatToolModelView('execute', { operation: 'knowledge_remember' }, JSON.stringify(receipt), true, undefined, cite)).toBe(text)
})

it('says what was not saved and which entry a correction can name', () => {
  const none = { unit_id: null, activated: false, kind: null, value: null, saved_at: null, valid_from: null, valid_until: null, said_by: null, wording: null, source: { source_message_id: null, thread_id: null, source_quote: null } }
  const choices = createCitationChoices(), cite = choices.headings([]), show = (body: object) => chatToolModelView('knowledge_remember', {}, JSON.stringify(body), true, undefined, cite)
  expect(show({ status: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE', message: 'The quote is not in the message.', entries: [{ ...none, action: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE', message: 'The quote is not in the message.' }] }))
    .toBe('## Not saved · quote not in owner message\nThe quote is not in the message.')
  const asked = show({ status: 'correction_required', activated: false, stored_unit_id: id(3), correction_candidates: [{ unit_id: id(7), label_key: 'chat.preference', current_sentence: 'Ada likes long answers.' }],
    entries: [{ ...none, unit_id: id(3), action: 'stored', kind: 'preference', wording: 'Ada prefers short answers.', message: 'Stored as inactive history; this is not active knowledge.' }] })
  for (const part of ['## Saved\nAtomic unit 1 · preference · not active', 'status correction required', 'Atomic unit 2', 'Ada likes long answers.']) expect(asked).toContain(part)
  expect(choices.resolve({ unit_id: 'Atomic unit 2' })).toEqual({ unit_id: id(7) })
  expect(asked).not.toMatch(/00000000|\{"/)
})

it('keeps the name of a capability and still hides opaque values', () => {
  const scope = { tenantId: 't', actorId: 'a', sessionId: 's', runId: 'r', turnId: 'u' }, store = {}
  const shown = createModelReferenceEgress(store, scope).project({ capability_id: 'sara.web.research', capability: { id: 'sara.web.research' }, cursor: 'v1.abc.def', id: 'opaque' }) as Record<string, string>
  expect(shown).toMatchObject({ capability_id: 'sara.web.research', capability: { id: 'sara.web.research' } })
  expect(shown.cursor).toMatch(/^broker_reference_\d+$/)
  expect(resolveModelReferences(shown, store, scope)).toMatchObject({ cursor: 'v1.abc.def', id: 'opaque' })
})
