import type { Kysely } from 'kysely'
import { loadRuntimeConfigurationRevision } from '../../ai-runtime/RuntimeConfigurationRevision'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { defaultToolBrokerCapabilityAdapters } from '../adapters/MocoInvoiceAdapter'
import {
  TOOL_BROKER_CAPABILITY_GRAPH_BUILDER_VERSION,
  TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION,
  hashCapabilityGraphValue,
} from './CapabilityGraphContracts'

export async function loadCapabilityGraphCacheRevision(
  db: Kysely<any>, tenantId: string
): Promise<string> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId && actor.tenantId !== tenantId) throw new Error('POLICY_TENANT_MISMATCH')
  const revision = await loadRuntimeConfigurationRevision(db, tenantId, 'capability_graph')
  return hashCapabilityGraphValue({
    revision,
    actor: { tenantId, userId: actor?.userId ?? null, tenantRole: actor?.tenantRole ?? null,
      isPlatformAdmin: Boolean(actor?.isPlatformAdmin) },
    graphBuilder: TOOL_BROKER_CAPABILITY_GRAPH_BUILDER_VERSION,
    manifestBuilder: TOOL_BROKER_MODEL_MANIFEST_BUILDER_VERSION,
    adapters: defaultToolBrokerCapabilityAdapters().map(adapter => ({
      id: adapter.adapter_id, version: adapter.adapter_version,
      manifest: adapter.adapter_manifest.manifest_hash,
    })),
  })
}
