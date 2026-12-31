import type { ToolBrokerWarning } from './types'

/** Drops only the undeclared context echo, before validation; it never selects read authority. */
export function normalizeToolBrokerReadArguments<T>(payload: T): {
  payload: T
  warnings: ToolBrokerWarning[]
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
    !Object.prototype.hasOwnProperty.call(payload, 'capture_snapshot_ref')) {
    return { payload, warnings: [] }
  }
  const normalized = { ...payload } as T & { capture_snapshot_ref?: unknown }
  delete normalized.capture_snapshot_ref
  return {
    payload: normalized,
    warnings: [{
      code: 'UNDECLARED_CONTEXT_FIELD_DROPPED',
      field: 'capture_snapshot_ref',
      message: 'UNDECLARED_CONTEXT_FIELD_DROPPED',
    }],
  }
}
