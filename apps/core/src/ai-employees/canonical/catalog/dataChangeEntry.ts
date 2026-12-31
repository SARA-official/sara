// In a chat every record of SARA is created and changed with data.change. Its search shows that one way, not the
// commands behind it. They stay loadable by name, for what the one form does not do.
import { operationHandle, type CapabilityCatalogEntry } from './capabilityCatalog'
import { descriptionMap } from '../tools/metadata'
import { DATA_CHANGE_NATIVE_TOOL_NAMES } from '../tools/schemas'

const BEHIND = new Set(DATA_CHANGE_NATIVE_TOOL_NAMES.map(name => 'tool:' + name))

export function withDataChangeEntry(entries: readonly CapabilityCatalogEntry[]): CapabilityCatalogEntry[] {
  const behind = entries.filter(entry => BEHIND.has(entry.source_id)), offered = behind.filter(entry => entry.state !== 'blocked')
  if (!offered.length) return [...entries]
  return [...entries.filter(entry => !behind.includes(entry)), {
    handle: operationHandle('operation:data.change'), source_id: 'operation:data.change', kind: 'tool',
    display: { en: 'Create or change a record', de: 'Einen Datensatz anlegen oder ändern' },
    description: 'The one way to create or change a contact, a role at a company, a company, project, task, note or board record.',
    effect: 'write_internal', state: 'loadable', reason: null,
    connection_state: null, read_enabled: null, write_enabled: null, write_flow_ready: null,
    invocation: { tool: 'execute', operation: 'data.change', load: { tool_names: ['data.change'], include_schemas: true } },
    // Whoever searches for one of the commands finds the way they are reached.
    search_text: ['data change record contact company project task note board Datensatz Kontakt Firma Projekt Aufgabe Notiz Board', ...offered.map(entry => entry.search_text)].join(' '),
  }]
}

/** What a match says. A loaded action is known by its contract, so its name is enough. Of the others it says the
 * purpose, which is the first sentence of the description. The whole contract comes with loading it. */
export function briefly(entry: CapabilityCatalogEntry): CapabilityCatalogEntry {
  if (entry.kind !== 'tool' || !entry.source_id.startsWith('tool:')) return entry
  const description = descriptionMap[entry.source_id.slice(5) as keyof typeof descriptionMap] ?? entry.description
  return { ...entry, description: entry.state === 'callable' ? '' : description.split(/(?<=[.!?])\s+/u)[0]! }
}
/** What this chat can use, and of the rest only how much there is and where it belongs. */
export function usableMatches(matches: readonly CapabilityCatalogEntry[]) {
  const usable = matches.filter(entry => entry.state === 'callable' || entry.state === 'loadable'), of: Record<string, number> = {}
  for (const entry of matches) if (!usable.includes(entry)) of[entry.connection_display ?? 'SARA'] = (of[entry.connection_display ?? 'SARA'] ?? 0) + 1
  return { usable, unavailable: { count: matches.length - usable.length, of } }
}

/** Loading an action changes its state, not the list. A further page goes on. */
export const withoutState = (entries: readonly CapabilityCatalogEntry[]) =>
  entries.map(entry => entry.state === 'callable' ? { ...entry, state: 'loadable' } : entry)
