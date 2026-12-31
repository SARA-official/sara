import * as crypto from 'node:crypto'

export const knowledgeDeliveryHeaders = {
  readId: 'x-sara-read-id',
  attempt: 'x-sara-attempt',
  page: 'x-sara-page',
  recipientId: 'x-sara-recipient-id',
} as const

export type KnowledgeDeliveryState =
  | 'pending' | 'ready' | 'sent' | 'visible' | 'acted'
  | 'superseded' | 'revoked' | 'expired' | 'failed'

export type KnowledgeDeliveryEvent = {
  readId: string | null
  attempt: number | null
  page: number | null
  recipientId: string | null
  state: KnowledgeDeliveryState
  reason: string
  atMs: number
}

export function newReadId(): string {
  return crypto.randomUUID()
}
