// What the directory of operations answers, as text: the matches of a search, and the contracts that were asked for.
// The server keeps the loading state from the raw result. Nothing here is read back.
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { recordFields } from './recordMarkdown'
import { readable } from './resultMarkdown'

type Row = Record<string, unknown>
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(object) : []
const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
const effects = (effect: unknown) => effect === 'read' ? 'reads only' : effect === 'write_internal' ? 'changes data in SARA' : effect === 'write_external' ? 'acts outside SARA' : text(effect).replaceAll('_', ' ')
const load = (names: unknown) => 'get_my_capabilities(tool_names=' + JSON.stringify(names) + ', include_schemas=true)'

/** An example in a contract says where a sign belongs. A made-up identifier would reach the model as a stand-in. */
const contractText = (value: unknown) => text(value).replace(/("([a-z][a-z_]*)_ref"\s*:\s*)"(?:art_[a-z0-9]+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})"/g,
  (_, before: string, kind: string) => before + '<sign of the ' + kind.replaceAll('_', ' ') + '>')

/** Undefined for anything else the directory returns. */
export function capabilitySearchMarkdown(data: Row, cite?: CitationHeading): string | undefined {
  if (data.schema !== 'sara.capability-search.v1' || !Array.isArray(data.entries) || rows(data.entries).length !== data.entries.length) return
  const total = typeof data.source_total === 'number' ? data.source_total : undefined
  const entries = rows(data.entries).map(entry => {
    const call = object(entry.invocation) ? entry.invocation : {}, name = text(call.operation) || text(call.tool)
    const title = object(entry.display) ? text(entry.display.en) || text(entry.display.de) : ''
    const names = object(call.load) ? call.load.tool_names : undefined
    const connection = text(call.connection_id ?? entry.connection_id)
    const fields = Object.entries(call).filter(([key]) => !['tool', 'operation', 'load', 'connection_id'].includes(key))
      .map(([key, value]) => key + '=' + (typeof value === 'string' ? value : JSON.stringify(value)))
    return ['### ' + literal(name || title || 'operation without a name') + (name && title && title.length < 90 ? ' · ' + title : ''),
      [effects(entry.effect), entry.reversible === true && 'can be undone', text(entry.confirmation) && 'confirmation: ' + text(entry.confirmation),
        entry.state === 'callable' ? 'ready' : entry.state === 'loadable' ? 'loads on use' : 'not available' + (text(entry.reason) ? ': ' + text(entry.reason).replaceAll('_', ' ') : ''),
        text(entry.connection_display) && 'connection ' + text(entry.connection_display) + (text(entry.resource_display) ? ', ' + text(entry.resource_display) : ''),
        text(entry.connection_state), entry.write_enabled === false && entry.read_enabled === true && 'reading only'].filter(Boolean).join(' · '),
      [fields.length && 'Use it with ' + fields.join(', '), connection && 'connection_id=' + (cite?.handle?.('connection:' + connection) ?? connection)].filter(Boolean).join(', '),
      Array.isArray(names) && names.length && entry.state === 'loadable' && 'Contract: ' + load(names), text(entry.description)].filter(Boolean).join('\n')
  })
  const unusable = object(data.unavailable) ? data.unavailable : {}
  const elsewhere = object(unusable.of) ? Object.entries(unusable.of).map(([place, count]) => literal(place) + ' ' + String(count)).join(', ') : ''
  return ['## Operations found', [entries.length + (total === undefined ? '' : ' of ' + total) + ' shown', data.has_more === true ? 'more with page next' : 'no further page'].join(' · '),
    'Only the descriptions of operations were searched, not the data of the user. A match names its purpose, loading it brings the contract. Finding or loading an operation grants no permission.',
    typeof unusable.count === 'number' && unusable.count > 0 && unusable.count + ' further matches cannot be used in this chat' + (elsewhere && ' (' + elsewhere + ')') + '. The same query with include_unavailable=true shows them with the reason.',
    ...rows(data.errors).map(error => 'Not searched: ' + Object.values(error).map(text).filter(Boolean).join(' · ')), ...entries].filter(Boolean).join('\n\n')
}

/** Fields whose values the server takes as given. A sign from a read is not resolved there. */
const TAKEN_AS_GIVEN = new Set(['values'])

/** Text fields that hold the reference of a record. A sign from a read or a receipt is resolved there, too. */
const REFERENCE = /^(?:(?:record|routine|event|calendar|source|company|contact|person|project|task|board|note|draft|artifact|thread)_)?refs?$/
/** Their references name a place in a report, never a record a read has shown. */
const OWN_REFERENCES = new Set(['helper_run_start', 'evidence_research_status_read'])

/** A contract as a list. Every keyword of the schema is said, also one without words of its own here. */
function contract(schema: Row, indent = '', required = false, name = '', inside = false, records = true, list = ''): string[] {
  const { $schema: _schema, type, properties, required: needed, additionalProperties, description, enum: values, items, format, pattern, anyOf, oneOf, allOf, ...rest } = schema
  const inner = indent + (name ? '  ' : '')
  const kinds = (Array.isArray(type) ? type : [type]).filter(kind => typeof kind === 'string').join(' or ')
  // The other reference fields take the sign that the reads print. The server restores the stored value.
  const given = inside || TAKEN_AS_GIVEN.has(name),
    reference = !given && (format === 'uuid' || records && type === 'string' && format === undefined && !Array.isArray(values) && REFERENCE.test(name || list))
  const facts = [required ? 'required' : name && 'optional', reference ? 'the sign of the entry, for example "[18]"' : kinds, Array.isArray(values) && 'one of ' + values.map(value => JSON.stringify(value)).join(', '),
    !reference && format !== undefined && 'format ' + String(format), !reference && pattern !== undefined && 'pattern ' + literal(String(pattern)),
    ...Object.entries(rest).map(([key, value]) => key.replace(/([A-Z])/g, ' $1').toLowerCase() + ' ' + JSON.stringify(value)),
    object(properties) && additionalProperties === false && 'no other fields', object(additionalProperties) && 'any other field: ' + contract(additionalProperties, '', false, '', given, records).join(' ').trim()].filter(Boolean)
  const lines = name || facts.length || description ? [indent + '- ' + (name ? literal(name) + ': ' : '') + facts.join(', ') + (text(description) ? '. ' + contractText(description) : '')] : []
  if (object(properties)) for (const [key, value] of Object.entries(properties)) if (object(value)) lines.push(...contract(value, inner, Array.isArray(needed) && needed.includes(key), key, given, records))
  if (object(items)) lines.push(inner + '- each entry:', ...contract(items, inner + '  ', false, '', given, records, name))
  for (const [word, forms] of [['one of these forms', oneOf ?? anyOf], ['all of these', allOf]] as const) if (Array.isArray(forms)) {
    lines.push(inner + '- ' + word + ':')
    for (const form of forms.filter(object)) lines.push(...contract(form, inner + '  ', false, '', given, records, name || list))
  }
  // A form can require fields that the outer object declares.
  if (Array.isArray(needed) && !object(properties)) lines.push(inner + '- requires ' + needed.map(String).join(', '))
  return lines
}

// Said in words above, or only for the server.
const CARD = new Set(['id', 'version', 'tool', 'tools', 'available', 'rollout', 'provider', 'description', 'purpose', 'owner_module', 'adapter_id', 'adapter_version', 'invocation', 'unavailable_reason', 'detail', 'risk_class', 'latency_class', 'profiles'])

/** data.change has one form for every kind of record. Its contract is a text of its own. */
export function dataChangeContract(data: Row): string | undefined {
  if (data.operation !== 'data.change' || typeof data.contract !== 'string') return
  return ['## Loaded: data.change. You can use it now with execute.', 'execute(operation="data.change", arguments={...})', data.contract].join('\n\n')
}

/** Only the contracts that were asked for. Undefined when the page is a list of the whole directory. */
export function operationContracts(data: Row): string | undefined {
  const { schema_selection: selection, inventory_index: index, tools, native_schema_activation: activation, pagination } = data
  if (data.schema !== 'sara.runtime-capability-snapshot.v3' || !object(selection) || selection.scope !== 'exact_tool_names' || selection.requested !== true ||
      !object(index) || !object(tools) || !object(pagination) || !Array.isArray(selection.selected_tool_names) || !selection.selected_tool_names.length) return
  const names = selection.selected_tool_names.filter((name): name is string => typeof name === 'string')
  const loaded = object(activation) && Array.isArray(activation.accepted_tool_names) ? activation.accepted_tool_names : []
  const available = Array.isArray(index.available_tool_keys) ? index.available_tool_keys : []
  const runs = Array.isArray(index.callable_capabilities) ? index.callable_capabilities.map(entry => text(Array.isArray(entry) ? entry[0] : entry)).filter(Boolean) : []
  const joined = (fragments: unknown, name: string, field: string) => {
    const parts = rows(fragments).filter(part => part.tool_key === name).sort((a, b) => Number(a.fragment_index) - Number(b.fragment_index))
    return { text: parts.map(part => String(part[field] ?? '')).join(''), shown: parts.length, first: Number(parts[0]?.fragment_index ?? 0), of: Number(parts[0]?.fragment_count ?? 0) }
  }
  // A capability asked for by its own name runs through another operation. The answer says how.
  const cards = object(activation) ? rows(activation.resolved_capabilities) : []
  const through = (name: string) => object(activation) ? rows(activation.normalizations).filter(entry => entry.normalized === name).flatMap(entry => cards.filter(card => card.id === entry.original)) : []
  const complete = (name: string) => { const schema = joined(tools.input_schema_fragments, name, 'json_text'); return schema.shown ? schema.shown === schema.of : object((rows(tools.available).find(entry => entry.key === name) ?? {}).input_schema) }
  const offered = names.filter(name => available.includes(name)), ready = offered.filter(name => loaded.includes(name) && complete(name)), open = offered.filter(name => !ready.includes(name)), missing = names.filter(name => !available.includes(name))
  const head = [ready.length && 'Loaded: ' + ready.join(', ') + '. You can use ' + (ready.length === 1 ? 'it' : 'them') + ' now with execute.',
    open.length && 'Not complete yet: ' + open.join(', ') + '. Repeat the same call with page next for the rest.', missing.length && 'Not available in this chat: ' + missing.join(', ') + '.'].filter(Boolean).join(' ')
  const blocks = offered.map(name => {
    const tool = rows(tools.available).find(entry => entry.key === name) ?? {}
    const description = joined(tools.description_fragments, name, 'text'), schema = joined(tools.input_schema_fragments, name, 'json_text')
    let parsed: unknown = tool.input_schema
    if (schema.shown && schema.shown === schema.of) try { parsed = JSON.parse(schema.text) } catch { /* shown as delivered below */ }
    const part = (piece: typeof schema, label: string) => piece.shown > 0 && piece.shown < piece.of && label + ', part ' + (piece.first + 1) + (piece.shown > 1 ? ' to ' + (piece.first + piece.shown) : '') + ' of ' + piece.of + '\n' + piece.text
    return ['### ' + literal(name), [tool.write === true ? 'changes data' : tool.read === true && 'reads only', ready.includes(name) && 'execute(operation=' + JSON.stringify(name) + ', arguments={...})'].filter(Boolean).join(' · '),
      name === 'connected_system_read' && runs.length > 0 && 'Capabilities it can run: ' + runs.join(', ') + '.',
      ...through(name).map(card => literal(text(card.id)) + ' runs through this operation, with capability_id=' + JSON.stringify(card.id) + '. ' +
        [text(card.description) || text(card.purpose), ...recordFields(object(readable(card)) ? readable(card) as Row : {}, { handle: ref => ref, zone: 'Europe/Vienna' }, CARD)].filter(Boolean).join('\n')),
      description.shown === description.of && description.shown ? contractText(description.text) : part(description, 'Description') || contractText(tool.description),
      object(parsed) ? 'Arguments\n' + (contract(parsed, '', false, '', false, !OWN_REFERENCES.has(name)).join('\n') || '- none') : part(schema, 'Arguments')].filter(Boolean).join('\n')
  })
  const others = available.filter(name => typeof name === 'string' && !names.includes(name)).length
  const beside = dataChangeContract({ operation: data.beside_operation, contract: data.beside_contract })
  return ['## ' + head, ...blocks, beside, others > 0 && others + ' other operations are not listed here. Search them with get_my_capabilities(query="..."), or list them all without tool_names.'].filter(Boolean).join('\n\n')
}
