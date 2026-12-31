import { expect, it, vi } from 'vitest'
vi.mock('../../../../config/env', () => ({ env: {} }))
vi.mock('../../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { buildCapabilityCatalog } from '../../catalog/capabilityCatalog'
import { searchCapabilityCatalog } from '../../catalog/capabilityCatalogSearch'
import { briefly, usableMatches, withDataChangeEntry, withoutState } from '../../catalog/dataChangeEntry'
import { chatToolModelView } from '../../runtime/chatToolModelView'
import { listCanonicalAgentToolRegistryEntries } from '../registry'
import { DATA_CHANGE_NATIVE_TOOL_NAMES } from '../schemas'
import { DATA_CHANGE_CHAT_CONTRACT } from '../surfaces/dataChangeContract'
import { askedParts, loadAndSearch } from './capabilityLoadAndSearch'

const registry = listCanonicalAgentToolRegistryEntries()
const catalogue = (availableTools: readonly string[]) => withDataChangeEntry(buildCapabilityCatalog({ registry, snapshot: null, authority: null, availableTools, loadedTools: [], writeFlowReady: null }))
const chat = catalogue(registry.map(tool => tool.name))

it('shows one way to create or change every kind of record', () => {
  for (const query of ['contact update change position phone', 'company create', 'Firma ändern', 'project create', 'initiative update', 'task create', 'Aufgabe ändern status', 'note create', 'Notiz anlegen']) {
    const names = searchCapabilityCatalog(chat, query).map(entry => entry.source_id)
    expect(names.slice(0, 10), query).toContain('operation:data.change')
    expect(names.filter(name => DATA_CHANGE_NATIVE_TOOL_NAMES.includes(name.slice(5))), query).toEqual([])
  }
  // What data.change does not do keeps its own entry.
  expect(searchCapabilityCatalog(chat, 'contact merge').map(entry => entry.source_id)).toContain('tool:crm_contact_merge')
  // A run that may not write is not told that it can.
  expect(catalogue(['workspace_read']).some(entry => entry.source_id === 'operation:data.change')).toBe(false)
})

it('loads what is named and searches beside it', async () => {
  const asked = { query: 'contact change', tool_names: ['data.change'], page: 'next' as const }
  expect(askedParts(asked)).toEqual([{ tool_names: ['data.change'], page: 'next', include_schemas: true }, { query: 'contact change', page: 'next' }])
  const parts: unknown[] = []
  const result = await loadAndSearch(asked, async part => { parts.push(part); return JSON.stringify({ status: 'success', operation: 'data.change', loaded: true, contract: 'THE CONTRACT' }) },
    async part => { parts.push(part); return JSON.stringify({ schema: 'sara.capability-search.v1', entries: searchCapabilityCatalog(chat, 'contact change').slice(0, 5), source_total: 9, has_more: true }) })
  expect(parts).toEqual(askedParts(asked))
  const text = chatToolModelView('get_my_capabilities', asked, result, true)
  expect(text.indexOf('THE CONTRACT')).toBeGreaterThan(-1)
  expect(text.indexOf('## Operations found')).toBeGreaterThan(text.indexOf('THE CONTRACT'))
  expect(text).toContain('### `data.change` · Create or change a record\nchanges data in SARA · ready\nLoaded above.')
})

it('names a loaded action only, and says of the others what they are for', () => {
  const loaded = (names: string[]) => withDataChangeEntry(buildCapabilityCatalog({ registry, snapshot: null, authority: null, availableTools: registry.map(tool => tool.name), loadedTools: names, writeFlowReady: null }))
  const entry = (name: string, names: string[]) => loaded(names).find(item => item.source_id === 'tool:' + name)!
  expect(briefly(entry('workspace_read', ['workspace_read'])).description).toBe('')
  const purpose = briefly(entry('connected_system_read', [])).description
  expect(purpose.length).toBeGreaterThan(50)
  expect(purpose.length).toBeLessThan(entry('connected_system_read', []).description.length / 2)
  // A further page still belongs to the same list after something was loaded.
  expect(withoutState(loaded(['workspace_read', 'crm_contact_merge']))).toEqual(withoutState(loaded(['workspace_read'])))
})

it('counts what this chat cannot use instead of listing it', () => {
  const [usable] = chat.filter(entry => entry.source_id === 'operation:data.change')
  const foreign = { ...usable!, source_id: 'x', handle: 'x', state: 'blocked' as const, connection_display: 'Moco' }
  const { usable: entries, unavailable } = usableMatches([foreign, usable!, { ...foreign, handle: 'y' }])
  expect(entries).toEqual([usable])
  const text = chatToolModelView('get_my_capabilities', { query: 'task' }, JSON.stringify({ schema: 'sara.capability-search.v1', entries, unavailable, source_total: 1, has_more: false }), true)
  expect(text).toContain('1 of 1 shown · no further page')
  expect(text).toContain('2 further matches cannot be used in this chat (`Moco` 2). The same query with include_unavailable=true shows them with the reason.')
})

it('says which fields belong to a contact alone and what no action deletes', () => {
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('arguments={entity, reference?, fields}). Beside fields, field_provenance goes only with a contact or contact_company, and evidence only with a contact. Leave both out for any other record.')
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('nor does any change of a task, company or note.')
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('No action deletes a company, project or note.')
})
