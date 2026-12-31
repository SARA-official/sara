import { expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { createModelReferenceEgress } from '../../../toolbroker/ModelReferenceBroker'
import { metadataMap } from '../tools/metadata'
import { canonicalAgentToolRegistryEntries } from '../tools/registry'
import { chatToolModelView } from './chatToolModelView'

const definitions = canonicalAgentToolRegistryEntries.map(entry => entry.definition)
// An example names records by signs. Everything else stands as written.
const plain = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/"artifact_ref":"art_a+"/g, '"artifact_ref":<sign of the artifact>').replace(/"revision_ref":"[0-9a-f-]{36}"/g, '"revision_ref":<sign of the revision>')
/** Every field of a schema in its own order, as the text has to name it. */
const fields = (schema: any): string[] => !schema || typeof schema !== 'object' ? [] : [
  ...Object.entries(schema.properties ?? {}).flatMap(([name, value]) => [name, ...fields(value)]), ...fields(schema.items), ...[...schema.oneOf ?? schema.anyOf ?? [], ...schema.allOf ?? []].flatMap(fields)]
const differs = (shown: string, meant: string) => { const at = [...meant].findIndex((sign, n) => shown[n] !== sign); return 'description changed: ' + JSON.stringify([shown.slice(at - 40, at + 60), meant.slice(at - 40, at + 60)]) }
const snapshot = (names: string[]) => {
  const asked = definitions.filter(tool => names.includes(tool.name))
  return JSON.stringify({ schema: 'sara.runtime-capability-snapshot.v3', runtime: { agent_session_run_id: 'r' }, native_schema_activation: { accepted_tool_names: names }, semantic_capabilities: {}, operations: [], pagination: { has_more: false },
    inventory_index: { available_tool_keys: definitions.map(tool => tool.name), unavailable_tool_keys: [] }, schema_selection: { requested: true, scope: 'exact_tool_names', selected_tool_names: names },
    tools: { available: asked.map(tool => ({ key: tool.name, description: tool.description })), unavailable: [], input_schema_fragments: asked.map(tool => ({ tool_key: tool.name, fragment_index: 0, fragment_count: 1, json_text: JSON.stringify(tool.inputSchema) })) } })
}
const show = (names: string[]) => {
  const text = chatToolModelView('get_my_capabilities', { include_schemas: true, tool_names: names }, snapshot(names))
  // The last step before the model replaces private values. A contract holds none.
  return createModelReferenceEgress({}, { tenantId: 't', actorId: 'a', sessionId: 's', runId: 'r', turnId: 'u' }).text(text)
}

it('names every field of every contract as the schema does, with its own words, and says that it is loaded', () => {
  const problems: Record<string, unknown> = {}
  for (const { name, description, inputSchema } of definitions) {
    const text = show([name]), named = [...text.matchAll(/^ *- `([^`]+)`: /gm)].map(match => match[1])
    const wrong = [!text.startsWith('## Loaded: ' + name + '. You can use it now with execute.\n') && text.slice(0, 80), JSON.stringify(named) !== JSON.stringify(fields(inputSchema)) && { named: named.length, fields: fields(inputSchema).length, first: fields(inputSchema).find((field, at) => named[at] !== field) },
      !text.includes(plain(description)) && differs(text.split('\n').find(line => line.startsWith(plain(description).slice(0, 40))) ?? '', plain(description)), /page next/.test(text.replace(plain(description), '').split('\nArguments\n')[0]!) && 'page next'].filter(Boolean)
    if (wrong.length) problems[name] = wrong
  }
  console.info('[contracts]', definitions.length, JSON.stringify(problems))
  expect(problems).toEqual({})
  expect(show(['task_delete', 'task_status_move', 'task_update']).split('\n')[0]).toBe('## Loaded: task_delete, task_status_move, task_update. You can use them now with execute.')
})

it('has room for the three largest contracts in one answer', () => {
  // The big reader is always offered, nobody loads it.
  const sizes = definitions.filter(tool => tool.name !== 'workspace_read').map(tool => ({ name: tool.name, bytes: Buffer.byteLength(JSON.stringify(JSON.stringify(tool.inputSchema)) + JSON.stringify(tool.description)) })).sort((a, b) => b.bytes - a.bytes)
  console.info('[contract sizes]', JSON.stringify(sizes.slice(0, 5)))
  // The answer carries up to 32 KB beside the contracts.
  expect(sizes.slice(0, 3).reduce((sum, { bytes }) => sum + bytes, 0) + 32 * 1024).toBeLessThan(metadataMap.get_my_capabilities.max_result_bytes - 8 * 1024)
})
