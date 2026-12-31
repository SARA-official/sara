// Bind a new thread or turn, or compare its durable identity. Read authenticated rows in the calling transaction.
// Dispatch checks live in delivery.ts. Never infer ownership from a title, host or queue payload.
import { z } from 'zod'
import type { ChatThreadTable, ChatTurnTable } from '../../../config/database'
import {
  type ChatAuthority, type ChatDeployment, ChatOwnershipError, currentDeployment, generation, track,
} from './deployment'

// The role and title of a message do not establish ownership. These projections come from
// locked DB rows, never from a client or queue. Use canonical PostgreSQL UUID text.
export const id = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
const threadOwner = z.strictObject({ tenantId: id, threadId: id, track, generation })
const turnOwner = threadOwner.extend({ turnId: id, userMessageId: id })
export type ChatThreadOwner = Readonly<z.infer<typeof threadOwner>>
export type ChatTurnOwner = Readonly<z.infer<typeof turnOwner>>
type Thread = Pick<ChatThreadTable, 'id' | 'tenant_id' | 'visibility' | 'owner_user_id' |
  'category' | 'external_key' | 'is_archived'>
type Turn = Pick<ChatTurnTable, 'tenant_id' | 'thread_id' | 'id' | 'user_message_id' | 'requested_by_user_id'>

export interface ChatThreadScope {
  readonly authority: ChatAuthority
  /** Tenant from independently authenticated or tenant-scoped execution context. */
  readonly tenantId: string
  readonly thread: Thread
}

function checkThread(scope: ChatThreadScope, active: ChatDeployment, value: ChatThreadOwner): ChatThreadOwner {
  const parsed = threadOwner.safeParse(value)
  const { thread } = scope
  if (!parsed.success || parsed.data.tenantId !== scope.tenantId ||
      thread.tenant_id !== scope.tenantId || parsed.data.threadId !== thread.id) {
    throw new ChatOwnershipError('INVALID_BINDING')
  }
  if (parsed.data.track !== active.track) throw new ChatOwnershipError('WRONG_TRACK')
  if (parsed.data.generation !== active.generation) throw new ChatOwnershipError('STALE_GENERATION')
  return Object.freeze(parsed.data)
}

/** Resolve an existing thread before notices, message writes, branching or cancellation. */
export function assertChatThreadOwner(scope: ChatThreadScope, saved: ChatThreadOwner): ChatThreadOwner {
  return checkThread(scope, currentDeployment(scope.authority), saved)
}

export interface ChatTurnScope extends ChatThreadScope {
  readonly threadOwner: ChatThreadOwner
  readonly turn: Turn
}

function expectedTurn(scope: ChatTurnScope, admitting: boolean): ChatTurnOwner {
  const active = currentDeployment(scope.authority, admitting)
  const owner = checkThread(scope, active, scope.threadOwner)
  const { turn } = scope
  if (!id.safeParse(turn.requested_by_user_id).success || turn.tenant_id !== owner.tenantId || turn.thread_id !== owner.threadId ||
      !id.safeParse(turn.id).success || !id.safeParse(turn.user_message_id).success) {
    throw new ChatOwnershipError('INVALID_BINDING')
  }
  return Object.freeze({ ...owner, turnId: turn.id, userMessageId: turn.user_message_id })
}

/** Only for a newly inserted turn. A duplicate request must read its existing binding. */
export function bindChatTurn(scope: ChatTurnScope): ChatTurnOwner {
  return expectedTurn(scope, true)
}

export interface ChatExecutionScope extends ChatTurnScope {
  readonly turnOwner: ChatTurnOwner
}

/** Apply again on recovery and in each fenced write. This checks ownership only, never a lease. */
export function assertChatExecutionOwner(scope: ChatExecutionScope): ChatTurnOwner {
  const expected = expectedTurn(scope, false)
  const saved = turnOwner.safeParse(scope.turnOwner)
  if (!saved.success || saved.data.tenantId !== expected.tenantId || saved.data.threadId !== expected.threadId ||
      saved.data.turnId !== expected.turnId || saved.data.userMessageId !== expected.userMessageId) {
    throw new ChatOwnershipError('INVALID_BINDING')
  }
  if (saved.data.track !== expected.track) throw new ChatOwnershipError('WRONG_TRACK')
  if (saved.data.generation !== expected.generation) throw new ChatOwnershipError('STALE_GENERATION')
  return expected
}
