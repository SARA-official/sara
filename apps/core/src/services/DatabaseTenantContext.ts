import { AsyncLocalStorage } from 'node:async_hooks'

import type { TenantAccessFacts } from './TenantAccessService'

/** In-process canonical dispatch identity; never populated from HTTP or model payloads. */
export interface CanonicalAgentOperationIdentity {
  tenantId: string
  userId: string | null
  agentId: string
  sessionId: string
  runId: string
  threadId: string | null
  turnId: string | null
  leaseOwner: string | null
  leaseGeneration: number | null
}

/** Somebody who acts for the user with an account of his own; see GuestAccessService. */
export interface ActingGuest {
  accessId: string
  accountId: string
  /** The AI employee behind the account; null for a person. */
  agentId: string | null
  name: string
}

/** The sign-in behind this request, as proven by the verified access token. */
export interface RequestLogin {
  /** Whose data the request works with. */
  userId: string
  /** Who acts, when it is not the user himself. */
  guest: ActingGuest | null
  /** The request was answered. What still runs then is no longer somebody deciding, but keeps its author. */
  ended?: boolean
}

export interface DatabaseTenantContext {
  tenantId?: string | null
  userId?: string | null
  tenantRole?: string | null
  isPlatformAdmin?: boolean | null
  canonicalAgentOperation?: CanonicalAgentOperationIdentity | null
  /**
   * The two database facts behind this request's access decision, resolved once
   * at the entrance. Only code that has just read them from the database may set
   * them; an HTTP field or a job payload is never authority for this field.
   */
  accessFacts?: TenantAccessFacts | null
  /**
   * Set only by the auth entrance. Work started inside the request keeps it, also when it lays a
   * context of its own; `null` drops it. Background work has none.
   */
  login?: RequestLogin | null
  /** An employee from outside reads and writes here, without a login of its own: the order door. */
  aiReader?: boolean
  /** A shared workflow must not delegate personal reads through another workflow. */
  sharedWorkflow?: boolean
}

const tenantContextStorage = new AsyncLocalStorage<DatabaseTenantContext>()

function normalizeTenantContext(context: DatabaseTenantContext): DatabaseTenantContext {
  const login = context.login === undefined ? tenantContextStorage.getStore()?.login : context.login
  return {
    tenantId: context.tenantId?.trim() || null,
    userId: context.userId?.trim() || null,
    tenantRole: context.tenantRole?.trim() || null,
    isPlatformAdmin: Boolean(context.isPlatformAdmin),
    ...(context.canonicalAgentOperation
      ? { canonicalAgentOperation: context.canonicalAgentOperation }
      : {}),
    ...(context.accessFacts ? { accessFacts: context.accessFacts } : {}),
    ...(login ? { login } : {}),
    ...(context.sharedWorkflow ? { sharedWorkflow: true } : {}),
    ...(context.aiReader ? { aiReader: true } : {}),
  }
}

export function getDatabaseTenantContext(): DatabaseTenantContext | null {
  return tenantContextStorage.getStore() ?? null
}

/**
 * The access facts this request already resolved for `userId`, if any.
 *
 * Facts belong to one subject; a store whose `userId` is someone else answers
 * `null` rather than handing over another actor's memberships.
 */
export function getDatabaseTenantAccessFacts(userId: string): TenantAccessFacts | null {
  const context = tenantContextStorage.getStore()
  if (!context?.accessFacts) return null
  return context.userId === userId.trim() ? context.accessFacts : null
}

/** The guest who acts for `userId` in this context, also in work that goes on after his request. */
export function actingGuest(userId: string | null | undefined): ActingGuest | null {
  const login = tenantContextStorage.getStore()?.login
  return login && login.userId === userId ? login.guest : null
}

/**
 * Who is written down as author. The user's own id stays the authority of every check; only the
 * name under a comment, a task or an entry of the history is the guest's.
 */
export function recordedAuthor<T extends string>(actorType: T, actorId: string): { actorType: T | 'ai_employee'; actorId: string } {
  const guest = actorType === 'user' ? actingGuest(actorId) : null
  if (!guest) return { actorType, actorId }
  return guest.agentId ? { actorType: 'ai_employee', actorId: guest.agentId } : { actorType, actorId: guest.accountId }
}

export function enterDatabaseTenantContext(context: DatabaseTenantContext): void {
  tenantContextStorage.enterWith(normalizeTenantContext(context))
}

export function runWithDatabaseTenantContext<T>(context: DatabaseTenantContext, fn: () => T): T {
  return tenantContextStorage.run(normalizeTenantContext(context), fn)
}

export function clearDatabaseTenantContext(): void {
  tenantContextStorage.enterWith({
    tenantId: null,
    userId: null,
    tenantRole: null,
    isPlatformAdmin: false,
    login: null,
  })
}
