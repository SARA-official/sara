import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { env } from '../config/env'
import { TenantAccessCache, type TenantAccessCacheStats } from './TenantAccessCache'
import { memoizeTurnTenantReadDecision } from '../config/tenant-decision-scope'
import { recordStepTenantReadDecision } from '../ai-employees/canonical/runtime/stepTimings'
import { actingGuest, getDatabaseTenantAccessFacts } from './DatabaseTenantContext'

export type TenantRole = 'admin' | 'user' | 'viewer' | 'platform_admin'

export interface TenantMembership {
  tenant_id: string
  tenant_name: string | null
  role: TenantRole
}

/** What the sign-in check must know about an account that acts for somebody else. */
export interface GuestFacts {
  accessId: string
  accountId: string
  mainUserId: string
  mainUserEmail: string
  agentId: string | null
  name: string
  active: boolean
  sees: 'main_user' | 'shared'
  /** Sessions that signed in before are over. */
  sessionsValidFrom: Date
}

export interface TenantContext {
  tenantId?: string
  tenantRole?: TenantRole
  isPlatformAdmin: boolean
  memberships: TenantMembership[]
  guest?: GuestFacts
}

/**
 * The two database-backed facts that decide a caller's tenant access.
 *
 * These are what gets cached. Everything derived from them — which tenant is
 * selected, whether the platform-admin branch applies, whether a requested tenant
 * is refused — is recomputed on every request from the values below.
 */
export interface TenantAccessFacts {
  isPlatformAdmin: boolean
  memberships: TenantMembership[]
  /** Read together with the memberships: an account is a guest or it is not, no extra question. */
  guest?: GuestFacts
}

/** Query surface needed by tenant access reads; a transaction is valid here too. */
export type TenantAccessDatabase = Pick<Kysely<any>, 'selectFrom'>

export class TenantAccessError extends Error {
  constructor(
    message: string,
    public statusCode: number = 403
  ) {
    super(message)
    this.name = 'TenantAccessError'
  }
}

function isMissingTableError(error: unknown): boolean {
  const code = (error as any)?.code
  const message = String((error as any)?.message || '')
  return code === '42P01' || message.includes('does not exist')
}

function normalizeRole(value: unknown): TenantRole {
  return value === 'admin' || value === 'viewer' || value === 'platform_admin' ? value : 'user'
}

/** Access facts as a guest has them for the data of the main user. */
export function withoutAdministration(facts: TenantAccessFacts): TenantAccessFacts {
  return {
    ...facts,
    isPlatformAdmin: false,
    memberships: facts.memberships.map((membership) => ({ ...membership, role: membership.role === 'viewer' ? 'viewer' : 'user' })),
  }
}

/** After the cache, which holds the user's own facts: his guest works with his data, not with his rights. */
const factsFor = (userId: string, facts: TenantAccessFacts) => actingGuest(userId) ? withoutAdministration(facts) : facts

export class TenantAccessService {
  private readonly db: TenantAccessDatabase
  private readonly accessCache: TenantAccessCache<TenantAccessFacts>

  constructor(options?: {
    cacheTtlMs?: number
    cacheMaxEntries?: number
    db?: TenantAccessDatabase
  }) {
    this.db = options?.db ?? (getDatabase() as any)
    this.accessCache = new TenantAccessCache<TenantAccessFacts>({
      ttlMs: options?.cacheTtlMs ?? env.TENANT_ACCESS_CACHE_TTL_MS,
      maxEntries: options?.cacheMaxEntries ?? env.TENANT_ACCESS_CACHE_MAX_ENTRIES,
    })
  }

  async isPlatformAdmin(userId: string): Promise<boolean> {
    try {
      const row = await this.db
        .selectFrom('platform_admins')
        .select('user_id')
        .where('user_id', '=', userId)
        .executeTakeFirst()

      return Boolean(row)
    } catch (error) {
      if (isMissingTableError(error)) {
        return false
      }
      throw error
    }
  }

  async listMemberships(userId: string): Promise<TenantMembership[]> {
    return (await this.readMemberships(userId)).memberships
  }

  private async readMemberships(userId: string): Promise<Pick<TenantAccessFacts, 'memberships' | 'guest'>> {
    try {
      const rows = await this.db
        .selectFrom('user_roles as ur')
        .leftJoin('tenant as t', 't.id', 'ur.tenant_id')
        .leftJoin('guest_access as g', 'g.account_user_id', 'ur.user_id')
        .leftJoin('user_profiles as main', 'main.user_id', 'g.main_user_id')
        .select(['ur.tenant_id as tenant_id', 'ur.role as role', 't.name as tenant_name',
          'g.id as guest_id', 'g.main_user_id', 'main.email as main_user_email', 'g.agent_id', 'g.name as guest_name',
          'g.active', 'g.sees', 'g.sessions_valid_from'])
        .where('ur.user_id', '=', userId)
        .orderBy('t.created_at', 'asc')
        .execute()

      if (rows.length > 0) {
        const [first] = rows as any[]
        return {
          memberships: rows.map((row: any) => ({
            tenant_id: row.tenant_id,
            tenant_name: row.tenant_name ?? null,
            role: normalizeRole(row.role),
          })),
          ...(first.guest_id ? { guest: {
            accessId: first.guest_id, accountId: userId, mainUserId: first.main_user_id, mainUserEmail: first.main_user_email ?? '',
            agentId: first.agent_id, name: first.guest_name, active: first.active, sees: first.sees, sessionsValidFrom: first.sessions_valid_from,
          } } : {}),
        }
      }
    } catch (error) {
      if (!isMissingTableError(error)) {
        throw error
      }
    }

    const profileRows = await this.db
      .selectFrom('user_profiles as up')
      .leftJoin('tenant as t', 't.id', 'up.tenant_id')
      .select(['up.tenant_id as tenant_id', 'up.role as role', 't.name as tenant_name'])
      .where('up.user_id', '=', userId)
      .where('up.tenant_id', 'is not', null)
      .execute()

    return { memberships: profileRows.map((row: any) => ({
      tenant_id: row.tenant_id,
      tenant_name: row.tenant_name ?? null,
      role: normalizeRole(row.role),
    })) }
  }

  async getTenantById(tenantId: string): Promise<any | null> {
    const row = await this.db
      .selectFrom('tenant')
      .selectAll()
      .where('id', '=', tenantId)
      .executeTakeFirst()

    return row ?? null
  }

  /** Read both access facts from the database. One round trip each, run in parallel. */
  private async loadAccessFacts(userId: string): Promise<TenantAccessFacts> {
    const [isPlatformAdmin, access] = await Promise.all([
      this.isPlatformAdmin(userId),
      this.readMemberships(userId),
    ])

    return { isPlatformAdmin, ...access }
  }

  /**
   * Access facts for `userId`, served from the short-lived cache when fresh.
   *
   * The cache key is the user id alone, so an entry belongs to exactly one
   * subject and can never be addressed by another.
   */
  private async getAccessFacts(userId: string): Promise<TenantAccessFacts> {
    return this.accessCache.resolve(userId, () => this.loadAccessFacts(userId))
  }

  /**
   * Drop the cached access facts for a user so the next request re-reads them.
   *
   * Call this from any path that changes a membership, a role or platform-admin
   * status, so the change takes effect immediately rather than after the TTL.
   */
  invalidateUserAccess(userId: string): void {
    this.accessCache.invalidateUser(userId)
  }

  /** Drop every cached entry. */
  invalidateAllAccess(): void {
    this.accessCache.invalidateAll()
  }

  accessCacheStats(): TenantAccessCacheStats {
    return this.accessCache.stats()
  }

  async resolveTenantContext(input: {
    userId: string
    requestedTenantId?: string | null
    fallbackTenantId?: string | null
  }): Promise<TenantContext> {
    // One authority per request: facts laid at the entrance answer every later
    // question of this request instead of a fresh cache or database read.
    const requestFacts = getDatabaseTenantAccessFacts(input.userId)
    const facts = requestFacts ?? (await this.getAccessFacts(input.userId))
    return this.resolveTenantContextFromFacts(input, factsFor(input.userId, facts))
  }

  /**
   * Resolve tenant access from the current database state without consulting or
   * populating the service cache. Construct this service with the caller's
   * transaction to keep the membership reads in that transaction's snapshot.
   */
  async resolveTenantContextFresh(input: {
    userId: string
    requestedTenantId?: string | null
    fallbackTenantId?: string | null
  }): Promise<TenantContext> {
    recordStepTenantReadDecision('fresh_calls')
    const facts = await this.loadAccessFacts(input.userId)
    return this.resolveTenantContextFromFacts(input, factsFor(input.userId, facts))
  }

  /** Read decisions may be shared within one turn. All write checks stay on Fresh. */
  async resolveTenantContextForRead(input: {
    userId: string
    requestedTenantId?: string | null
    fallbackTenantId?: string | null
  }): Promise<TenantContext> {
    // A request that already resolved its access answers reads from the same facts.
    const requestFacts = getDatabaseTenantAccessFacts(input.userId)
    const context = requestFacts
      ? await this.resolveTenantContextFromFacts(input, requestFacts)
      : await memoizeTurnTenantReadDecision(this.db, input.requestedTenantId, input.userId, () =>
          this.resolveTenantContextFresh(input)
        )
    // The decision stays private to the scope, even if a consumer changes its result.
    return { ...context, memberships: context.memberships.map((membership) => ({ ...membership })) }
  }

  private async resolveTenantContextFromFacts(
    input: {
      userId: string
      requestedTenantId?: string | null
      fallbackTenantId?: string | null
    },
    facts: TenantAccessFacts
  ): Promise<TenantContext> {
    const isPlatformAdmin = facts.isPlatformAdmin
    // Hand every caller its own array of its own objects. The cached value is
    // shared across requests, and request handlers put `memberships` on the
    // request object, so aliasing it would let one request mutate what a later
    // request is told about its own access.
    const memberships = facts.memberships.map((membership) => ({ ...membership }))

    const requestedTenantId = input.requestedTenantId?.trim() || null
    const fallbackTenantId = input.fallbackTenantId?.trim() || null
    const guest = facts.guest ? { guest: facts.guest } : {}

    if (requestedTenantId) {
      const membership = memberships.find((item) => item.tenant_id === requestedTenantId)
      if (membership) {
        return {
          tenantId: membership.tenant_id,
          tenantRole: membership.role,
          isPlatformAdmin,
          memberships,
          ...guest,
        }
      }

      if (isPlatformAdmin && (await this.getTenantById(requestedTenantId))) {
        return {
          tenantId: requestedTenantId,
          tenantRole: 'platform_admin',
          isPlatformAdmin,
          memberships,
        }
      }

      throw new TenantAccessError('Requested tenant is not available to this user', 403)
    }

    if (fallbackTenantId) {
      const membership = memberships.find((item) => item.tenant_id === fallbackTenantId)
      if (membership) {
        return {
          tenantId: membership.tenant_id,
          tenantRole: membership.role,
          isPlatformAdmin,
          memberships,
          ...guest,
        }
      }
    }

    if (memberships.length === 1) {
      const [membership] = memberships
      return {
        tenantId: membership.tenant_id,
        tenantRole: membership.role,
        isPlatformAdmin,
        memberships,
        ...guest,
      }
    }

    if (memberships.length > 1) {
      throw new TenantAccessError('Multiple tenant memberships require X-SARA-Tenant-ID', 400)
    }

    if (isPlatformAdmin) {
      return {
        isPlatformAdmin,
        memberships,
      }
    }

    throw new TenantAccessError('User tenant not found. Please contact support.', 403)
  }
}

export const tenantAccessService = new TenantAccessService()
