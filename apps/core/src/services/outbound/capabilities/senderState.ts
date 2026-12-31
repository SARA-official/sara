import type { OutboundCapabilitiesRead } from '@sara/contracts'

// This is the authenticated user action that authorizes a delivery. Composition has no send action.
export const OUTBOUND_SEND_PERMISSION = { mode: 'manual_approval', method: 'POST', path: '/api/outbound/send' } as const

export type OutboundSenderState = OutboundCapabilitiesRead['senders'][number]['state']

/** The `integration_account` columns the send check reads. */
export interface OutboundSenderRow {
  provider: string
  account_email: string | null
  status: string
  enabled_products: Record<string, unknown> | null
  capabilities: Record<string, any> | null
}

/** Providers SARA can send through (`OutboundDraftService.sender()`). */
export const OUTBOUND_SENDER_PROVIDERS: readonly string[] = ['google', 'microsoft']

/**
 * Mirrors `OutboundDraftService.sender()`, which stays the authority at save and send time: a
 * sender is `ready` only if that check would accept it. Kept free of database imports so readers
 * outside the outbound domain (the contact's Communication tab) can apply the same rule.
 */
export function senderState(row: OutboundSenderRow): OutboundSenderState {
  if (row.status === 'revoked' || row.status === 'error') return 'reauth_required'
  if (row.status !== 'active') return 'paused'
  if (!OUTBOUND_SENDER_PROVIDERS.includes(row.provider)) return 'send_not_permitted'
  if (!row.account_email) return 'no_address'
  if (row.enabled_products?.mail !== true) return 'mail_disabled'
  if (row.capabilities?.mail?.send === false) return 'send_not_permitted'
  return 'ready'
}
