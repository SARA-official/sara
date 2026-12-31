/**
 * Calendar Sharing Service
 *
 * Handles calendar sharing functionality:
 * - Share calendars with other users
 * - Manage permissions (view, edit, admin)
 * - List shared calendars
 *
 * Created: 2026-02-11
 */

import { randomBytes, randomUUID } from 'node:crypto'

import type { Generated, Kysely } from 'kysely'

import { getDatabase } from '../config/database'

interface CalendarSharingDatabase {
  calendar_settings: {
    tenant_id: string
    user_id: string
  }
  calendar_shares: {
    id: Generated<string>
    calendar_id: string
    tenant_id: string
    owner_id: string
    shared_with_user_id: string
    permission: Generated<SharePermission>
    expires_at: Date | null
    created_at: Generated<Date>
  }
  calendar_public_shares: {
    id: Generated<string>
    calendar_id: string
    tenant_id: string
    owner_id: string
    share_token: string
    expires_at: Date | null
    access_count: Generated<number>
    last_accessed_at: Date | null
    created_at: Generated<Date>
  }
  user: {
    id: string
    name: string
    email: string
  }
}

export type SharePermission = 'view' | 'edit' | 'admin'

export interface CalendarShare {
  id: string
  calendar_id: string
  tenant_id: string
  owner_id: string
  shared_with_user_id: string
  permission: SharePermission
  created_at: Date
  expires_at: Date | null
  owner?: {
    id: string
    name: string
    email: string
  }
  shared_with?: {
    id: string
    name: string
    email: string
  }
}

export interface SharedCalendar {
  id: string
  calendar_id: string
  name: string
  owner: {
    id: string
    name: string
    email: string
  }
  permission: SharePermission
  expires_at: Date | null
}

export class CalendarSharingService {
  // Keep this dormant legacy feature off the monolithic Kysely schema. Its
  // migration is not part of the live migration ledger, so callers must still
  // fail closed at the route/capability layer until that schema is adopted.
  private readonly db = getDatabase() as unknown as Kysely<CalendarSharingDatabase>

  /**
   * Share calendar with another user
   */
  async shareCalendar(
    calendarId: string,
    tenantId: string,
    ownerId: string,
    sharedWithUserId: string,
    permission: SharePermission = 'view',
    expiresAt: Date | null = null
  ): Promise<CalendarShare> {
    if (calendarId !== 'default') {
      throw new Error('Calendar not found or access denied')
    }

    // calendar_settings is tenant/user scoped and currently represents only
    // the default calendar; it has no calendar_id column.
    const calendar = await this.db
      .selectFrom('calendar_settings')
      .select(['user_id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', ownerId)
      .executeTakeFirst()

    if (!calendar) {
      throw new Error('Calendar not found or access denied')
    }

    // Check if share already exists
    const existing = await this.db
      .selectFrom('calendar_shares')
      .selectAll()
      .where('calendar_id', '=', calendarId)
      .where('tenant_id', '=', tenantId)
      .where('shared_with_user_id', '=', sharedWithUserId)
      .executeTakeFirst()

    if (existing) {
      // Update permission
      await this.db
        .updateTable('calendar_shares')
        .set({ permission, expires_at: expiresAt })
        .where('id', '=', existing.id)
        .where('tenant_id', '=', tenantId)
        .execute()

      return { ...existing, permission, expires_at: expiresAt }
    }

    // Create new share
    const share = await this.db
      .insertInto('calendar_shares')
      .values({
        id: randomUUID(),
        calendar_id: calendarId,
        tenant_id: tenantId,
        owner_id: ownerId,
        shared_with_user_id: sharedWithUserId,
        permission,
        expires_at: expiresAt,
        created_at: new Date(),
      })
      .returning([
        'id',
        'calendar_id',
        'tenant_id',
        'owner_id',
        'shared_with_user_id',
        'permission',
        'created_at',
        'expires_at',
      ])
      .executeTakeFirst()

    return share!
  }

  /**
   * Get all shares for a calendar
   */
  async getCalendarShares(calendarId: string, tenantId: string): Promise<CalendarShare[]> {
    const shares = await this.db
      .selectFrom('calendar_shares')
      .selectAll()
      .where('calendar_id', '=', calendarId)
      .where('tenant_id', '=', tenantId)
      .execute()

    return shares
  }

  /**
   * Get calendars shared with a user
   */
  async getSharedCalendars(userId: string, tenantId: string): Promise<SharedCalendar[]> {
    const shares = await this.db
      .selectFrom('calendar_shares')
      .innerJoin('user as owner', 'calendar_shares.owner_id', 'owner.id')
      .select([
        'calendar_shares.id',
        'calendar_shares.calendar_id',
        'calendar_shares.permission',
        'calendar_shares.expires_at',
        'owner.name as owner_name',
        'owner.email as owner_email',
        'owner.id as owner_id',
      ])
      .where('calendar_shares.shared_with_user_id', '=', userId)
      .where('calendar_shares.tenant_id', '=', tenantId)
      .where((expression) =>
        expression.or([
          expression('calendar_shares.expires_at', 'is', null),
          expression('calendar_shares.expires_at', '>', new Date()),
        ])
      )
      .execute()

    return shares.map((s: any) => ({
      id: s.id,
      calendar_id: s.calendar_id,
      name: s.calendar_id === 'default' ? 'Default Calendar' : s.calendar_id,
      owner: {
        id: s.owner_id,
        name: s.owner_name,
        email: s.owner_email,
      },
      permission: s.permission,
      expires_at: s.expires_at,
    }))
  }

  /**
   * Update share permission
   */
  async updateSharePermission(
    shareId: string,
    tenantId: string,
    permission: SharePermission
  ): Promise<void> {
    await this.db
      .updateTable('calendar_shares')
      .set({ permission })
      .where('id', '=', shareId)
      .where('tenant_id', '=', tenantId)
      .execute()
  }

  /**
   * Remove calendar share
   */
  async removeShare(shareId: string, tenantId: string): Promise<void> {
    await this.db
      .deleteFrom('calendar_shares')
      .where('id', '=', shareId)
      .where('tenant_id', '=', tenantId)
      .execute()
  }

  /**
   * Check if user has access to calendar
   */
  async hasAccess(
    calendarId: string,
    tenantId: string,
    userId: string,
    requiredPermission: SharePermission = 'view'
  ): Promise<boolean> {
    const owned =
      calendarId === 'default'
        ? await this.db
            .selectFrom('calendar_settings')
            .select(['user_id'])
            .where('tenant_id', '=', tenantId)
            .where('user_id', '=', userId)
            .executeTakeFirst()
        : undefined

    if (owned) {
      return true
    }

    // Check if calendar is shared with user
    const share = await this.db
      .selectFrom('calendar_shares')
      .select(['permission'])
      .where('calendar_id', '=', calendarId)
      .where('tenant_id', '=', tenantId)
      .where('shared_with_user_id', '=', userId)
      .where((expression) =>
        expression.or([
          expression('expires_at', 'is', null),
          expression('expires_at', '>', new Date()),
        ])
      )
      .executeTakeFirst()

    if (!share) {
      return false
    }

    // Check permission hierarchy
    const permissionLevels = { view: 1, edit: 2, admin: 3 }
    const requiredLevel = permissionLevels[requiredPermission]
    const hasLevel = permissionLevels[share.permission]

    return hasLevel >= requiredLevel
  }

  /**
   * Get accessible calendars for user (owned + shared)
   */
  async getAccessibleCalendars(
    userId: string,
    tenantId: string
  ): Promise<Array<{ calendar_id: string; permission: SharePermission }>> {
    // Get owned calendars
    const ownsDefault = await this.db
      .selectFrom('calendar_settings')
      .select(['user_id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .executeTakeFirst()

    // Get shared calendars
    const shared = await this.db
      .selectFrom('calendar_shares')
      .select(['calendar_id', 'permission'])
      .where('shared_with_user_id', '=', userId)
      .where('tenant_id', '=', tenantId)
      .where((expression) =>
        expression.or([
          expression('expires_at', 'is', null),
          expression('expires_at', '>', new Date()),
        ])
      )
      .execute()

    const calendars: Array<{ calendar_id: string; permission: SharePermission }> = [
      ...(ownsDefault ? [{ calendar_id: 'default', permission: 'admin' as SharePermission }] : []),
      ...shared.map((share) => ({
        calendar_id: share.calendar_id,
        permission: share.permission,
      })),
    ]

    // Remove duplicates (owned takes precedence)
    const uniqueCalendars = new Map<string, { calendar_id: string; permission: SharePermission }>()
    for (const cal of calendars) {
      if (!uniqueCalendars.has(cal.calendar_id)) {
        uniqueCalendars.set(cal.calendar_id, cal)
      }
    }

    return Array.from(uniqueCalendars.values())
  }

  /**
   * Create public share link
   */
  async createPublicShare(
    calendarId: string,
    tenantId: string,
    ownerId: string,
    expiresAt: Date | null = null
  ): Promise<string> {
    // Generate unique share token
    const token = randomBytes(32).toString('hex')

    await this.db
      .insertInto('calendar_public_shares')
      .values({
        id: randomUUID(),
        calendar_id: calendarId,
        tenant_id: tenantId,
        owner_id: ownerId,
        share_token: token,
        expires_at: expiresAt,
        created_at: new Date(),
      })
      .execute()

    return token
  }

  /**
   * Get calendar by public share token
   */
  async getByPublicToken(token: string): Promise<{ calendar_id: string; owner_id: string } | null> {
    const share = await this.db
      .selectFrom('calendar_public_shares')
      .select(['calendar_id', 'owner_id', 'expires_at'])
      .where('share_token', '=', token)
      .where((expression) =>
        expression.or([
          expression('expires_at', 'is', null),
          expression('expires_at', '>', new Date()),
        ])
      )
      .executeTakeFirst()

    if (!share) {
      return null
    }

    return {
      calendar_id: share.calendar_id,
      owner_id: share.owner_id,
    }
  }

  /**
   * Revoke public share
   */
  async revokePublicShare(token: string, tenantId: string): Promise<void> {
    await this.db
      .deleteFrom('calendar_public_shares')
      .where('share_token', '=', token)
      .where('tenant_id', '=', tenantId)
      .execute()
  }
}

export const calendarSharingService = new CalendarSharingService()
