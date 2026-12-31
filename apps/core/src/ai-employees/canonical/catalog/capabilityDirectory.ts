import { createHash } from 'node:crypto'
import type { ToolBrokerConnectorCatalogConnection } from '../../../toolbroker/types'
import type { CanonicalAgentToolRegistryEntry } from '../tools/registry'
import { WORKSPACE_READ_DOMAINS } from '../../../services/read-adapters/domains'
import { catalogDomainKey, directoryTextLines, DOMAIN_DIRECTORY_TEXTS, TOOL_DIRECTORY_TEXTS } from './directoryTexts'

/** Provider display data is rendered verbatim, including brand spelling. */
export function directoryDisplayName(text: string): string {
  return text
}

const DATA_CHANGE_ENTITY: Partial<Record<CanonicalAgentToolRegistryEntry['name'], string>> = {
  task_create: 'task',
  task_update: 'task',
  task_status_move: 'task',
  note_create: 'note',
  company_create: 'company',
  company_update: 'company',
}

export function renderCapabilityDirectory(input: {
  registry: readonly CanonicalAgentToolRegistryEntry[]
  offered: ReadonlySet<string>
  dataChangeCarrier: boolean
  connections: readonly ToolBrokerConnectorCatalogConnection[] | null
  locale: 'en' | 'de'
}) {
  const { locale } = input
  const offeredTools = input.registry.filter(tool => input.offered.has(tool.name))
  const labelsByName = new Map<string, string[]>()
  for (const tool of offeredTools) {
    const entity = input.dataChangeCarrier ? DATA_CHANGE_ENTITY[tool.name] : undefined
    const name = entity ? `execute data.change entity=${entity}` : tool.name
    const labels = directoryTextLines(tool.directory ?? TOOL_DIRECTORY_TEXTS[tool.name], locale)
    labelsByName.set(name, [...(labelsByName.get(name) ?? []), ...labels])
  }
  const toolLines = [...labelsByName.entries()]
    .map(([name, labels]) => `${name}: ${labels.join('; ')}`)
    .sort((a, b) => a.localeCompare(b, locale))
  const omitted = input.registry.length - offeredTools.length
  const domainLines = WORKSPACE_READ_DOMAINS
    .flatMap(domain => directoryTextLines(DOMAIN_DIRECTORY_TEXTS[catalogDomainKey(domain)], locale))
    .sort((a, b) => a.localeCompare(b, locale))
  const global = [
    ...toolLines,
    `${omitted} further operations run only in task, background or routine runs or are switched off here; get_my_capabilities(query, include_unavailable=true) lists each with its reason.`,
    ...domainLines,
  ]
  const resources = input.connections ? [...input.connections]
    .sort((a, b) => a.display_name.localeCompare(b.display_name, locale) || a.id.localeCompare(b.id))
    .flatMap(connection => {
      // The MCP server authors its own tool names. Keep them in connector exploration results,
      // outside the directory rendered into the prompt.
      if (connection.resources.some(resource => resource.source_type === 'mcp')) {
        const label = locale === 'de' ? 'MCP-Werkzeuge im Verbindungskatalog' : 'MCP tools in the connector catalog'
        return [`${directoryDisplayName(connection.display_name)} / ${label}`]
      }
      return [...connection.resources]
        .sort((a, b) => a.display_name.localeCompare(b.display_name, locale) || a.id.localeCompare(b.id))
        .map((resource, index) => `${index === 0 ? `${directoryDisplayName(connection.display_name)} / ` : '  / '}${directoryDisplayName(resource.display_name)}`)
    }) : []
  const lines = [...global, ...resources]
  const text = lines.join('\n')
  return { text, lines, global, resources, connections_complete: input.connections !== null,
    sha256: createHash('sha256').update(text).digest('hex') }
}
