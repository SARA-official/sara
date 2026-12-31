import { sql, type Kysely } from 'kysely'
import { TODAY_PREPARATION_KEY, TodayPreparationValueSchema, type TodayPreparation, type TodayPreparationUpdate, type TodayPreparationValue } from '@sara/contracts'

import { getDatabase, type Database } from '../../config/database'
import { resolvePlatformConnection } from '../../db/connection'
import { OperationError } from '../../utils/errors'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import type { RequestActorContext } from '../logging/types'
import { TenantSettingsService } from '../TenantSettingsService'
import type { LagebildScope } from './types'

/**
 * For whom is "Heute" prepared in the background?
 *
 * One rule for every path: planning, change events, retries, hints, meeting preparation and the
 * editorial. Never for a guest or an AI employee. For a member the workspace's own list decides,
 * then a test account is off, then the default for members without an entry applies. A workspace
 * that never set anything prepares it for every real member.
 *
 * Whoever is off can still open the page. That builds it once, see `LagebildDemandRefresh`.
 */
const NO_SETTING: TodayPreparationValue = { new_members: true, members: {} }

function decide(value: TodayPreparationValue, tests: ReadonlySet<string>, userId: string): boolean {
  return value.members[userId] ?? (!tests.has(userId) && value.new_members)
}

/** One reading of the setting. A round and its jobs share it, so a change counts from the next round on. */
export class TodayPreparationRound {
  private readonly strangers = new Map<string, Promise<ReadonlySet<string>>>()

  private constructor(
    private readonly db: Kysely<Database>,
    private readonly openedAt: number,
    private readonly tenants: ReadonlySet<string> | null,
    private readonly values: ReadonlyMap<string, TodayPreparationValue>,
    private readonly tests: ReadonlySet<string>,
  ) {}

  /** One question for all its workspaces; `tenants` null means every workspace. */
  static async open(db: Kysely<Database>, tenants: ReadonlySet<string> | null): Promise<TodayPreparationRound> {
    const { rows: [row] } = await sql<{ settings: Record<string, unknown> | null; tests: string[] }>`
      SELECT (SELECT jsonb_object_agg(setting.tenant_id::text, setting.value) FROM public.tenant_settings AS setting
          WHERE setting.key = ${TODAY_PREPARATION_KEY}
            AND ${tenants ? sql`setting.tenant_id = ANY(${[...tenants]}::uuid[])` : sql`TRUE`}) AS settings,
        ARRAY(SELECT profile.user_id::text FROM public.user_profiles AS profile
          WHERE profile.preferences->'is_test' = 'true'::jsonb) AS tests`.execute(resolvePlatformConnection())
    return new TodayPreparationRound(db, Date.now(), tenants,
      new Map(Object.entries(row?.settings ?? {}).map(([tenantId, value]) => [tenantId, parseValue(value)])),
      new Set(row?.tests ?? []))
  }

  isCurrentFor(tenantId: string): boolean {
    return Date.now() - this.openedAt < ROUND_MS && (!this.tenants || this.tenants.has(tenantId))
  }

  /** Only those "Heute" is prepared for. Guests are looked up once per workspace that has somebody left. */
  async keep<T extends LagebildScope>(scopes: readonly T[]): Promise<T[]> {
    const wanted = scopes.filter(scope => (!this.tenants || this.tenants.has(scope.tenantId)) &&
      decide(this.values.get(scope.tenantId) ?? NO_SETTING, this.tests, scope.userId))
    const kept: T[] = []
    for (const scope of wanted) if (!(await this.strangersOf(scope.tenantId)).has(scope.userId)) kept.push(scope)
    return kept
  }

  /** Guests and AI employees. Who is a guest may be read only inside his own workspace. */
  private strangersOf(tenantId: string): Promise<ReadonlySet<string>> {
    let found = this.strangers.get(tenantId)
    if (!found) {
      found = runWithDatabaseTenantContext({ tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false }, async () =>
        new Set((await sql<{ id: string }>`
          SELECT account_user_id::text AS id FROM public.guest_access WHERE tenant_id = ${tenantId}::uuid
          UNION SELECT id::text FROM public.agent WHERE tenant_id = ${tenantId}::uuid`.execute(this.db)).rows.map(row => row.id)))
      this.strangers.set(tenantId, found)
    }
    return found
  }
}

const ROUND_MS = 60_000
const lastRound = new WeakMap<Kysely<Database>, TodayPreparationRound>()

/** The planner opens the round; its jobs ask the same one. */
export async function openTodayPreparationRound(db: Kysely<Database>, tenants: ReadonlySet<string> | null): Promise<TodayPreparationRound> {
  const round = await TodayPreparationRound.open(db, tenants)
  lastRound.set(db, round)
  return round
}

/** For one user: the current round if there is one, otherwise a fresh reading for his workspace. */
export async function isTodayPrepared(db: Kysely<Database>, scope: LagebildScope): Promise<boolean> {
  const round = lastRound.get(db)
  const current = round?.isCurrentFor(scope.tenantId) ? round : await TodayPreparationRound.open(db, new Set([scope.tenantId]))
  return (await current.keep([scope])).length === 1
}

/** An unreadable value must not switch anybody on; it was never written by this service. */
function parseValue(value: unknown): TodayPreparationValue {
  if (value === null || value === undefined) return NO_SETTING
  const parsed = TodayPreparationValueSchema.safeParse(value)
  return parsed.success ? parsed.data : { new_members: false, members: {} }
}

export class TodayPreparationSettingsService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}
  private get db(): Kysely<Database> { return this.injectedDb ?? getDatabase() }

  /** Every real member of the workspace with his present state, in the tenant's own context. */
  async read(tenantId: string, db: Kysely<Database> = this.db): Promise<TodayPreparation> {
    const stored = await db.selectFrom('tenant_settings').select(['value', 'revision'])
      .where('tenant_id', '=', tenantId).where('key', '=', TODAY_PREPARATION_KEY).executeTakeFirst()
    const value = parseValue(stored?.value)
    const { rows } = await sql<{ user_id: string; name: string | null; email: string | null; is_test: boolean }>`
      SELECT member.user_id::text, coalesce(nullif(btrim(profile.display_name), ''), nullif(btrim(profile.full_name), '')) AS name,
        profile.email, coalesce(profile.preferences->'is_test' = 'true'::jsonb, false) AS is_test
      FROM (SELECT user_id FROM public.user_roles WHERE tenant_id = ${tenantId}::uuid
        UNION SELECT user_id FROM public.user_profiles WHERE tenant_id = ${tenantId}::uuid) AS member
      LEFT JOIN public.user_profiles AS profile ON profile.user_id = member.user_id
      WHERE profile.is_active IS NOT FALSE
        AND NOT EXISTS (SELECT 1 FROM public.guest_access AS guest
          WHERE guest.tenant_id = ${tenantId}::uuid AND guest.account_user_id = member.user_id)
        AND NOT EXISTS (SELECT 1 FROM public.agent AS employee
          WHERE employee.tenant_id = ${tenantId}::uuid AND employee.id = member.user_id)
      ORDER BY 2 NULLS LAST, 3, 1`.execute(db)
    const tests = new Set(rows.filter(row => row.is_test).map(row => row.user_id))
    return {
      new_members: value.new_members, revision: Number(stored?.revision ?? 0),
      members: rows.map(row => ({ user_id: row.user_id, name: row.name || row.email || row.user_id, email: row.email,
        test_account: row.is_test, prepared: decide(value, tests, row.user_id) })),
    }
  }

  async update(tenantId: string, actorId: string, change: TodayPreparationUpdate, actor: RequestActorContext): Promise<TodayPreparation> {
    return this.db.transaction().execute(async trx => {
      const current = await this.read(tenantId, trx)
      const known = new Set(current.members.map(member => member.user_id))
      if (Object.keys(change.members ?? {}).some(id => !known.has(id)))
        throw new OperationError('Only a member of this workspace can be switched.', 'TODAY_PREPARATION_MEMBER_UNKNOWN', 404)
      const stored = await trx.selectFrom('tenant_settings').select('value')
        .where('tenant_id', '=', tenantId).where('key', '=', TODAY_PREPARATION_KEY).executeTakeFirst()
      const before = parseValue(stored?.value)
      // The default is for members who come later: whoever is here keeps the state he has.
      const members = Object.fromEntries(change.new_members === undefined || change.new_members === before.new_members
        ? Object.entries(before.members) : current.members.map(member => [member.user_id, member.prepared]))
      await new TenantSettingsService(trx).upsertSetting({
        tenantId, key: TODAY_PREPARATION_KEY, actorId, actorKind: 'user',
        value: { new_members: change.new_members ?? before.new_members, members: { ...members, ...change.members } },
        expectedRevision: change.expected_revision, reason: 'today_preparation_change',
        requestId: actor.traceId,
      })
      return this.read(tenantId, trx)
    })
  }
}
export const todayPreparationSettingsService = new TodayPreparationSettingsService()
