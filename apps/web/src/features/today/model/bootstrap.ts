import type { TodayResponse } from '@sara/contracts'

/** Per-response bootstrap: transport data only, never a token/session or ambient tenant grant. */
export type TodayBootstrap = {
  id: string
  scope: { userId: string; tenantId: string | null }
  fetchedAt: number
} & ({ kind: 'ready'; data: TodayResponse } | { kind: 'forbidden' } | { kind: 'client' })
