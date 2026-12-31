import { createHash } from 'node:crypto'
import type { ToolBrokerCapabilitySnapshot } from '../../../toolbroker/types'
import type { CanonicalAgentToolRegistryEntry } from '../tools/registry'
import { WORKSPACE_READ_DOMAINS } from '../../../services/read-adapters/domains'
import { ROUTINE_OWNER_CHAT_REQUIRED } from '../../../toolbroker/writes/RoutineCapabilities'
import { catalogDomainKey, directoryTextLines, DOMAIN_DIRECTORY_TEXTS, TOOL_DIRECTORY_TEXTS, type DirectoryText } from './directoryTexts'

export type CatalogEffect = 'read' | 'write_internal' | 'write_external'
export interface ConnectionAuthority {
  id: string
  status: string
  auth_state: string
  reads_enabled: boolean
  writes_enabled: boolean
}
export interface CapabilityCatalogEntry {
  handle: string
  source_id: string
  kind: 'tool' | 'domain' | 'connection_operation'
  display: DirectoryText
  description: string
  effect: CatalogEffect
  reversible?: boolean
  confirmation?: string
  dispatch?: string
  input_schema?: Record<string, unknown>
  state: 'callable' | 'loadable' | 'catalog_only' | 'blocked'
  reason: DirectoryText | null
  connection_state: 'connected' | 'disconnected' | null
  read_enabled: boolean | null
  write_enabled: boolean | null
  write_flow_ready: boolean | null
  connection_id?: string
  resource_id?: string
  resource_display?: string
  connection_display?: string
  invocation: Record<string, unknown> | null
  /** Search-only source metadata; never a business-data query. */
  search_text: string
}
export const CATALOG_MESSAGES = {
  writing_disabled: {
    en: 'Writing is disabled for this connection. Enable it under Settings > Connections.',
    de: 'Schreiben ist für diese Verbindung ausgeschaltet. Einschalten unter Einstellungen > Verbindungen.',
  },
  reading_disabled: {
    en: 'Reading is disabled for this connection. Enable it under Settings > Connections.',
    de: 'Lesen ist für diese Verbindung ausgeschaltet. Einschalten unter Einstellungen > Verbindungen.',
  },
  disconnected: {
    en: 'This connection is disconnected. Check it under Settings > Connections.',
    de: 'Diese Verbindung ist getrennt. Prüfen unter Einstellungen > Verbindungen.',
  },
  authentication: {
    en: 'Connection authentication is not verified. Check it under Settings > Connections.',
    de: 'Die Anmeldung der Verbindung ist nicht bestätigt. Prüfen unter Einstellungen > Verbindungen.',
  },
  authority_unknown: {
    en: 'Current connection permissions could not be verified. Retry the capability search.',
    de: 'Die aktuellen Verbindungsrechte konnten nicht geprüft werden. Die Fähigkeitensuche erneut versuchen.',
  },
  flow_unavailable: {
    en: 'The governed write flow is not ready in this runtime.',
    de: 'Der Freigabe-Ablauf für Schreiben ist in dieser Laufzeit nicht bereit.',
  },
  catalog_only: {
    en: 'This operation is listed for discovery but is not executable through the current tool surface.',
    de: 'Diese Operation ist im Verzeichnis auffindbar, aber über die aktuelle Werkzeugoberfläche nicht ausführbar.',
  },
} satisfies Record<string, DirectoryText>

export function operationHandle(identity: string): string {
  return `operation:${createHash('sha256').update(identity).digest('hex')}`
}

export function projectExecuteOnlyOperation(tool: CanonicalAgentToolRegistryEntry, available: boolean) {
  if (tool.metadata.dispatch !== 'execute_only') return {}
  return {
    effect: 'write_internal' as const,
    reversible: tool.metadata.reversible === true,
    confirmation: String(tool.metadata.confirmation),
    dispatch: 'execute_only',
    invocation: available ? { tool: 'execute', operation: tool.name,
      load: { tool_names: [tool.name], include_schemas: true } } : null,
    ...(!available ? { input_schema: tool.inputSchema } : {}),
  }
}

export function buildCapabilityCatalog(input: {
  registry: readonly CanonicalAgentToolRegistryEntry[]
  snapshot: ToolBrokerCapabilitySnapshot | null
  authority: readonly ConnectionAuthority[] | null
  availableTools: readonly string[]
  loadedTools: readonly string[]
  writeFlowReady: boolean | null
}): CapabilityCatalogEntry[] {
  const available = new Set(input.availableTools)
  const loaded = new Set(input.loadedTools)
  // An unavailable question tool stays out of discovery for this surface.
  const registry = input.registry.filter(tool => tool.name !== 'user_info_send' || available.has(tool.name))
  const entries: CapabilityCatalogEntry[] = registry.map(tool => {
    const display = tool.directory ?? TOOL_DIRECTORY_TEXTS[tool.name]
    const executeOnly = projectExecuteOnlyOperation(tool, available.has(tool.name))
    return {
      handle: operationHandle(`tool:${tool.name}`), source_id: `tool:${tool.name}`, kind: 'tool',
      display, description: tool.description, effect: tool.metadata.side_effects ? 'write_internal' : 'read',
      ...(tool.metadata.reversible === true ? { reversible: true } : {}),
      state: available.has(tool.name) ? loaded.has(tool.name) ? 'callable' : 'loadable' : 'blocked',
      reason: available.has(tool.name) ? null : executeOnly.dispatch === 'execute_only' ? ROUTINE_OWNER_CHAT_REQUIRED : {
        en: 'This tool is not offered on the current authorized run surface.',
        de: 'Dieses Werkzeug wird auf der aktuell berechtigten Laufoberfläche nicht angeboten.',
      },
      connection_state: null, read_enabled: null, write_enabled: null, write_flow_ready: null,
      invocation: available.has(tool.name) ? { tool: tool.name, load: { tool_names: [tool.name], include_schemas: true } } : null,
      ...executeOnly,
      search_text: [...directoryTextLines(display, 'en'), ...directoryTextLines(display, 'de'), tool.description, tool.name.replaceAll('_', ' ')].join(' '),
    }
  })
  for (const domain of WORKSPACE_READ_DOMAINS) {
    const key = catalogDomainKey(domain)
    const display = DOMAIN_DIRECTORY_TEXTS[key]
    entries.push({
      handle: operationHandle(`domain:${key}`), source_id: `domain:${key}`, kind: 'domain',
      display, description: display.en, effect: 'read',
      state: available.has('workspace_read') ? 'callable' : 'blocked',
      reason: available.has('workspace_read') ? null : entries.find(e => e.source_id === 'tool:workspace_read')?.reason ?? null,
      connection_state: null, read_enabled: null, write_enabled: null, write_flow_ready: null,
      invocation: available.has('workspace_read') ? { tool: 'workspace_read', domain } : null,
      search_text: [display.en, display.de, domain.replaceAll('_', ' ')].join(' '),
    })
  }
  // Internal cards remain reachable through their carrier operation, without duplicate entries.
  for (const value of Object.values(input.snapshot ?? {})) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const card = value as Record<string, unknown>
    if (typeof card.purpose !== 'string') continue
    const carrier = entries.find(entry => entry.source_id === `tool:${card.tool ?? 'connected_system_read'}`)
    if (carrier) carrier.search_text += ` ${card.purpose} ${typeof card.when_to_use === 'string' ? card.when_to_use : ''}`
  }
  const authorities = new Map(input.authority?.map(a => [a.id, a]) ?? [])
  const addConnectionOperation = (identity: string, connection: { id: string; display_name: string },
    resource: { id: string; display_name: string }, description: string, effect: CatalogEffect,
    semantic?: ToolBrokerCapabilitySnapshot['capabilities'][number], operation?: string) => {
    const authority = authorities.get(connection.id)
    const write = effect !== 'read'
    const reason = !authority ? CATALOG_MESSAGES.authority_unknown
      : write && !authority.writes_enabled ? CATALOG_MESSAGES.writing_disabled
      : !write && !authority.reads_enabled ? CATALOG_MESSAGES.reading_disabled
      : authority.status !== 'connected' ? CATALOG_MESSAGES.disconnected
      : authority.auth_state !== 'verified' ? CATALOG_MESSAGES.authentication
      : write && input.writeFlowReady !== true ? CATALOG_MESSAGES.flow_unavailable
      : semantic && (!semantic.available || !available.has(write ? 'connected_change_propose' : 'connected_system_read')) ? {
        en: semantic.unavailable_reason ?? 'The semantic operation is not admitted on this run surface.',
        de: 'Die Operation ist auf der aktuellen Laufoberfläche nicht freigegeben.',
      } : null
    const callable = !reason && Boolean(semantic)
    const carrier = write ? 'connected_change_propose' : 'connected_system_read'
    const display = { en: `${connection.display_name} / ${resource.display_name}: ${description}`,
      de: `${connection.display_name} / ${resource.display_name}: ${description}` }
    entries.push({
      handle: operationHandle(identity), source_id: identity, kind: 'connection_operation', display,
      description, effect, state: reason ? 'blocked' : callable ? loaded.has(carrier) ? 'callable' : 'loadable' : 'catalog_only',
      reason: reason ?? (callable ? null : CATALOG_MESSAGES.catalog_only),
      connection_state: authority ? authority.status === 'connected' ? 'connected' : 'disconnected' : null,
      read_enabled: authority?.reads_enabled ?? null, write_enabled: authority?.writes_enabled ?? null,
      write_flow_ready: input.writeFlowReady,
      connection_id: connection.id, resource_id: resource.id,
      resource_display: resource.display_name, connection_display: connection.display_name,
      invocation: callable && semantic ? write ? { tool: carrier,
        load: { tool_names: [carrier], include_schemas: true },
        delivery: 'Prepare a proposal only; execution still requires the existing human approval flow.',
        connection: { connection_id: connection.id }, resource: { resource_name: resource.display_name },
      } : { tool: carrier, capability_id: semantic.card.id, capability_version: semantic.card.version,
        connection_id: connection.id, operation, modes: semantic.card.modes } : null,
      search_text: [display.en, semantic?.card.purpose, semantic?.card.when_to_use].filter(Boolean).join(' '),
    })
  }
  for (const connection of input.snapshot?.connector_catalog ?? []) for (const resource of connection.resources) {
    for (const operation of resource.operations) {
      const identity = `catalog:${connection.id}:${resource.id}:${operation.method}:${operation.path}`
      addConnectionOperation(identity, connection, resource,
        operation.summary || `${operation.method} ${resource.display_name}`,
        ['GET', 'HEAD', 'OPTIONS'].includes(operation.method.toUpperCase()) ? 'read' : 'write_external')
    }
  }
  // The graph uses one semantic node per capability and operation, even if multiple resources link it.
  const semanticSources = new Set<string>()
  for (const capability of input.snapshot?.capabilities ?? []) {
    if (!capability.resource) continue
    for (const operation of capability.supported_operations ?? capability.card.operations) {
      const identity = `semantic:${capability.card.id}:${operation}`
      if (semanticSources.has(identity)) continue
      semanticSources.add(identity)
      addConnectionOperation(identity, capability.connection, capability.resource, `${operation}: ${capability.card.purpose}`,
        capability.card.risk === 'governed_write' ? 'write_external' : 'read', capability, operation)
    }
  }
  if (new Set(entries.map(e => e.handle)).size !== entries.length) throw new Error('CAPABILITY_CATALOG_DUPLICATE_HANDLE')
  return entries.sort((a, b) => a.handle.localeCompare(b.handle))
}
