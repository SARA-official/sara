import type { UconnectorActivationBundle } from '../../services/uconnector/types'
import { getValueAtPath } from '../../services/uconnector/recordUtils'
import type {
  ControlledWriteCanaryRecord,
  ControlledWriteCanaryPort,
} from './ControlledWriteCanaryContracts'

export interface ControlledWriteCanaryReadConnector {
  getResourceActivation(
    tenantId: string,
    connectionId: string,
    resourceKey: string
  ): Promise<UconnectorActivationBundle | null>
  executeReadOperation(
    tenantId: string,
    connectionId: string,
    resourceKey: string,
    input: {
      operation: { method: string; path: string }
      path_params?: Record<string, string>
      response_root_path?: string | null
      limit?: number
    }
  ): Promise<{ records: unknown[] }>
}

function stringValue(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const normalized = String(value).trim()
  return normalized || null
}

function recordFromProvider(
  value: unknown,
  activation: UconnectorActivationBundle,
  runId: string
): ControlledWriteCanaryRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const externalRef = stringValue(getValueAtPath(value, activation.activation.external_id_path))
  const title =
    stringValue(getValueAtPath(value, activation.activation.display_path)) ??
    stringValue(getValueAtPath(value, 'title')) ??
    stringValue(getValueAtPath(value, 'label')) ??
    stringValue(getValueAtPath(value, 'subject'))
  return externalRef && title === runId ? { external_ref: externalRef, title } : null
}

function isProviderNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { status?: unknown }
  return candidate.status === 404
}

export async function readControlledWriteCanaryRecords(
  connector: ControlledWriteCanaryReadConnector,
  input: Parameters<ControlledWriteCanaryPort['readByRunId']>[0]
): Promise<ControlledWriteCanaryRecord[]> {
  const activation = await connector.getResourceActivation(
    input.tenantId,
    input.connectionId,
    input.resourceKey
  )
  if (!activation || activation.activation.status !== 'active') {
    throw new Error('CANARY_READ_BINDING_MISSING: Agenda event activation is not active.')
  }
  const role = input.targetExternalRef ? 'get' : 'list'
  const binding = activation.operation_bindings.find(
    (candidate) =>
      candidate.enabled && candidate.operation_role === role && candidate.method === 'GET'
  )
  if (!binding) throw new Error(`CANARY_READ_BINDING_MISSING: No enabled ${role} binding exists.`)
  try {
    const response = await connector.executeReadOperation(
      input.tenantId,
      input.connectionId,
      input.resourceKey,
      {
        operation: { method: 'GET', path: binding.path_template },
        path_params: input.targetExternalRef
          ? { id: input.targetExternalRef, external_id: input.targetExternalRef }
          : {},
        response_root_path: binding.response_root_path,
        limit: 50,
      }
    )
    return response.records
      .map((record) => recordFromProvider(record, activation, input.runId))
      .filter((record): record is ControlledWriteCanaryRecord => record !== null)
  } catch (error) {
    if (input.targetExternalRef && isProviderNotFound(error)) return []
    throw error
  }
}
