import { sql, type Kysely } from 'kysely'
import { CapabilityGraphSnapshotService } from '../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { isToolBrokerControlledWriteEnabled } from '../../../toolbroker/writes/ToolBrokerControlledWriteRuntimePolicy'
import { buildCapabilityCatalog, type ConnectionAuthority } from './capabilityCatalog'
import { listCanonicalAgentToolRegistryEntries } from '../tools/registry'

/** Tenant is supplied only by the verified executor context. Reads only capability metadata. */
export async function loadCapabilityCatalog(input: {
  db: Kysely<any>
  tenantId: string
  availableTools: readonly string[]
  loadedTools: readonly string[]
}) {
  const [graph, authority, flow] = await Promise.all([
    new CapabilityGraphSnapshotService(input.db).getCurrentSnapshot(input.tenantId)
      .then(value => ({ value, error: null as string | null }))
      .catch(() => ({ value: null, error: 'The connector capability snapshot could not be read.' })),
    input.db.selectFrom('uconnector_connection')
      .select(['id', 'status', 'auth_state', 'reads_enabled', 'writes_enabled'])
      .where('tenant_id', '=', input.tenantId).execute()
      .then(value => ({ value: value as ConnectionAuthority[], error: null as string | null }))
      .catch(() => ({ value: null, error: 'Current connection permissions could not be read.' })),
    sql<{ ready: boolean }>`SELECT to_regclass('public.tool_broker_write_proposal') IS NOT NULL
      AND to_regclass('public.tool_broker_write_command') IS NOT NULL
      AND to_regclass('public.tool_broker_write_audit') IS NOT NULL AS ready`.execute(input.db)
      .then(value => ({ value: isToolBrokerControlledWriteEnabled() && value.rows[0]?.ready === true,
        error: null as string | null }))
      .catch(() => ({ value: null, error: 'The governed write flow could not be inspected.' })),
  ])
  const snapshot = graph.value?.snapshot ?? null
  if (snapshot && snapshot.tenant_id !== input.tenantId) throw new Error('CAPABILITY_CATALOG_TENANT_MISMATCH')
  return {
    entries: buildCapabilityCatalog({ registry: listCanonicalAgentToolRegistryEntries(), snapshot,
      authority: authority.value, availableTools: input.availableTools, loadedTools: input.loadedTools,
      writeFlowReady: flow.value }),
    snapshot: graph.value?.reference ?? null,
    errors: [graph.error, authority.error, flow.error,
      ...(snapshot?.graph_errors ?? []).map(error => error.message)].filter((error): error is string => Boolean(error)),
    complete: graph.value !== null && (snapshot?.graph_errors.length ?? 0) === 0,
  }
}
