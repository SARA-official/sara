// The WeakMap is owned by the authenticated host. Guest return values, including
// JSON copies, can describe presentation but cannot confirm a read or mint a source.
import { isWithheldPage } from '../runtime/failureText'
import { object } from './returnedPages'

type Read = {
  call: number
  operation: string
  rows: number | null
  complete: boolean
  nextCursor: unknown
  resumeCursor: unknown
  reason?: string
  workspaceScope?: { entity: string; selectors?: unknown }
}
export type HostStatus = 'served' | 'empty' | 'denied' | 'failed' | 'invalid_result_shape'
export interface HostRead {
  status: HostStatus
  shape: 'original' | 'projected' | 'invalid_result_shape'
  page?: Record<string, unknown>
  code?: string
}

function serialized(value: unknown): boolean {
  if (typeof value === 'string') return /^\s*[[{]/.test(value)
  if (Array.isArray(value)) return value.some(serialized)
  return object(value) && Object.values(value).some(serialized)
}

function verified(read: Read, page: unknown, shape: HostRead['shape']): HostRead {
  if (read.reason === 'source_not_authorized') return { status: 'denied', shape }
  if (isWithheldPage(read.reason)) return { status: 'failed', shape, code: read.reason }
  if (!object(page)) return { status: page === undefined ? 'failed' : 'invalid_result_shape', shape }
  if (typeof page.error_code === 'string') {
    const denied = /^(?:DENIED|FORBIDDEN|PERMISSION_DENIED|SOURCE_NOT_AUTHORIZED|SDK_SOURCE_NOT_AUTHORIZED)$/.test(page.error_code)
    return { status: denied ? 'denied' : 'failed', shape, code: page.error_code }
  }
  if (!Array.isArray(page.items) || read.rows !== page.items.length ||
      read.complete !== page.complete || read.nextCursor !== page.nextCursor)
    return { status: 'invalid_result_shape', shape }
  if (read.reason === 'time_limit') return { status: 'failed', shape, code: 'time_limit' }
  if (read.rows === 0 && (!read.complete || read.nextCursor)) return { status: 'failed', shape, code: 'incomplete_read' }
  return { status: read.rows ? 'served' : 'empty', shape, page }
}

export function hostReadEvidence<T extends Read>(reads: readonly T[], issued: WeakMap<T, unknown>,
  guest: unknown, original: boolean) {
  const shape = original ? 'original' : serialized(guest) ? 'invalid_result_shape' : 'projected'
  return reads.map(read => ({ ...read, host: verified(read, issued.get(read), shape) }))
}
export type BoundHostRead = Read & { host: HostRead }
