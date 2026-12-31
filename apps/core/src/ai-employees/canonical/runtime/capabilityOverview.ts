// Expose the pinned catalogue and its paging instructions. Graph identity,
// credentials, principal, process and technical snapshot references stay local.
import { object } from '../sdk/returnedPages'
import { inputSection, literal } from '../start/firstInputMarkdown'
import { viennaInstants } from './knowledgePresentation'
import { searchContent } from './searchContent'

type Row = Record<string, unknown>
const quote = (value: string) => literal(searchContent(value))
// A description of an action is our own text. The filter for stored content turned its field unit_id into "reference".
const names = (value: unknown): value is string[] => Array.isArray(value) && value.every(x => typeof x === 'string')

export function capabilityOverview(data: Row) {
  const { inventory_index: index, tools, pagination, semantic_capabilities: semantics, operations } = data
  if (data.schema !== 'sara.runtime-capability-snapshot.v3' || !object(index) || !object(tools) ||
      !object(pagination) || !object(semantics) || !Array.isArray(operations) ||
      !names(index.available_tool_keys) || !names(index.unavailable_tool_keys) || !Array.isArray(tools.available) ||
      !Array.isArray(tools.unavailable) || typeof pagination.item_count !== 'number' ||
      typeof pagination.total_item_count !== 'number' || typeof pagination.has_more !== 'boolean') return
  const lines = ['## Capability catalogue · this run · no underlying records read',
    typeof data.generated_at === 'string' && 'As of ' + quote(viennaInstants(data.generated_at)),
    pagination.item_count + ' of ' + pagination.total_item_count + ' catalogue details on this page.',
    pagination.has_more && 'More details available. Repeat the same catalogue request with page next.',
    'This catalogue is runtime guidance. It has no source title for a citation. Do not invent a reference or cite a position.',
    'Availability and detail coverage are separate. Missing details do not imply unavailability.',
    'For a contract ask get_my_capabilities with include_schemas=true.']
  const shown = new Set<string>()
  for (const [status, entries] of [['Available',tools.available], ['Unavailable',tools.unavailable]] as const) {
    for (const tool of entries) {
      if (!object(tool) || typeof tool.key !== 'string') return
      shown.add(tool.key)
      const { key, description, read, write, category, availability_source: _source, ...contract } = tool
      lines.push(['- ' + status, quote(key), read && 'read', write && 'write',
        typeof category === 'string' && quote(category), typeof description === 'string' && literal(description),
        tool.schema_available && !tool.schema_response_selected && 'schema on request'].filter(Boolean).join(' · '))
      const { schema_available, schema_delivery, schema_response_selected, state, ...detail } = contract
      if (Object.keys(detail).length) lines.push(inputSection('Operation details', detail))
    }
  }
  for (const [label, keys] of [['Available', index.available_tool_keys], ['Unavailable', index.unavailable_tool_keys]] as const) {
    const unlisted = keys.filter(key => !shown.has(key))
    lines.push(label + ' · ' + keys.length + ' total' +
      (unlisted.length ? '. Other names: ' + unlisted.map(quote).join(', ') : '.'))
  }
  if (object(tools.unavailable_reason_counts)) lines.push(inputSection('Unavailable by reason', tools.unavailable_reason_counts))
  for (const key of ['description_fragments','input_schema_fragments']) {
    const fragments = tools[key]
    if (Array.isArray(fragments) && fragments.length) lines.push(inputSection('Detail fragments', { fragments }))
  }
  for (const op of operations) {
    if (!object(op) || typeof op.operation !== 'string') return
    lines.push(inputSection('Operation ' + quote(op.operation), op))
  }
  const graph = data.tool_broker_readiness
  if (object(graph)) lines.push('Tool Broker · readiness ' + (graph.ready === true ? 'confirmed' : 'unconfirmed'))
  lines.push(inputSection('Semantic capabilities', {
    status:semantics.inventory_status, callable:index.callable_capabilities, unavailable:index.unavailable_capabilities,
    shown:semantics.page_count, omitted:semantics.omitted_count, total:semantics.total_count,
    details:semantics.callable, unavailable_details:semantics.unavailable, request:semantics.how_to_request,
  }))
  if (object(data.connectors) && data.connectors.requested === true) {
    const {snapshot_ref: _snapshot, ...connectors}=data.connectors
    lines.push(inputSection('Connected systems',connectors))
  }
  if (object(data.runtime_build)) lines.push(inputSection('Runtime', {
    built: typeof data.runtime_build.build_time === 'string' ? viennaInstants(data.runtime_build.build_time) : data.runtime_build.build_time, state:data.runtime_build.build_state, version:data.runtime_build.service_version,
  }))
  return lines.filter(Boolean).join('\n')
}
