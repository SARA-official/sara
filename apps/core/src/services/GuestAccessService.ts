import { sql, type Kysely } from 'kysely'
import {
  OWN_STEP_REFUSED, type Guest, type GuestContent, type GuestKey, type GuestList, type GuestMail, type GuestUpdateInput,
} from '@sara/contracts'

import { getDatabase, type Database } from '../config/database'
import { OperationError } from '../utils/errors'
import {
  getDatabaseTenantContext, runWithDatabaseTenantContext, type ActingGuest, type RequestLogin,
} from './DatabaseTenantContext'
import { newGuestKey, type GuestKeyHolder, type RequestOrigin } from './guestAccess/guestKey'
import { GuestKeyFolder, guestFileOf } from './guestAccess/guestKeyFile'
import { resolveMutationContext, type RequestActorContext } from './logging/types'
import type { GuestFacts } from './TenantAccessService'

/**
 * Guests: an account of its own for an AI employee with an external program, later also for a
 * person. The sign-in check (`middleware/auth.ts`) parts who acts from whose data; here is what a
 * guest may do for the main user, and how he gets a session.
 */

/** A session of a guest is over after this time, however often it was renewed at the auth server. */
export const GUEST_SESSION_MS = 12 * 60 * 60 * 1000

/**
 * Why this session of a guest does not count, or null. Asks nobody: the facts come with the
 * memberships, how and when he signed in stands in the signed token.
 */
export function guestSessionRefusal(
  guest: Pick<GuestFacts, 'active' | 'sessionsValidFrom'>, signedIn: { method: string; at: number } | undefined, now: number
): string | null {
  if (!guest.active) return 'Dieser Gastzugang ist ausgeschaltet.'
  // The exchange of a key is a one-time token of the auth server. Employees have no other way in.
  if (signedIn?.method !== 'otp') return 'Gäste melden sich mit ihrem Schlüssel an.'
  // The token says the second, so a session from the very second of the change counts as older;
  // `issueSession` does not open a new one in that second.
  const at = signedIn.at * 1000
  if (at <= new Date(guest.sessionsValidFrom).getTime() || at + GUEST_SESSION_MS <= now) {
    return 'Die Sitzung dieses Gastes ist abgelaufen. Mit dem Schlüssel gibt es eine neue.'
  }
  return null
}

export type OwnStep = 'decide' | 'mail' | 'setting'

/** The step belongs to the user himself, and this is a guest without the right, or nobody at all. */
export class OwnStepRefusedError extends OperationError {
  constructor(step: OwnStep, guest: ActingGuest | null) {
    super(!guest ? 'Dieser Schritt gehört dem Nutzer allein.'
      : step === 'mail' ? `${guest.name} ist Gast und darf diese Mail nicht senden.`
        : step === 'decide' ? `${guest.name} ist Gast und darf nicht für dich entscheiden.`
          : 'Einstellungen, Verbindungen und Zugänge ändert nur der Nutzer selbst, kein Gast.',
    OWN_STEP_REFUSED, 403, { step })
    this.name = 'OwnStepRefusedError'
  }
}

/** The sign-in of `userId` that is waiting for this answer; not an employee, not background work. */
export function presentLogin(userId: string): RequestLogin | null {
  const context = getDatabaseTenantContext()
  const login = context?.login
  return login && !login.ended && !context.canonicalAgentOperation && login.userId === userId ? login : null
}

/** Somebody signed in acts in this very request and may send mail to anybody. */
export async function presentPersonMaySendMail(): Promise<boolean> {
  const userId = getDatabaseTenantContext()?.login?.userId
  return userId !== undefined && presentLogin(userId) !== null && await guestAccessService.mailLimit(userId) === 'all'
}

const guestColumns = ['id', 'active', 'sees', 'send_mail', 'decide', 'external_login', 'key_created_at', 'updated_at'] as const

export class GuestAccessService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private get db(): Kysely<Database> {
    return this.injectedDb ?? getDatabase()
  }

  /**
   * What the present guest may do, read fresh; `null`: it is the user himself, and nothing is
   * asked. Nobody present is refused: what is unknown does not decide.
   */
  private async guestRights(userId: string, step: OwnStep, db: Kysely<Database>): Promise<{ send_mail: GuestMail; decide: boolean; guest: ActingGuest } | null> {
    const login = presentLogin(userId)
    if (!login) throw new OwnStepRefusedError(step, null)
    if (!login.guest) return null
    const rights = await db.selectFrom('guest_access').select(['send_mail', 'decide', 'active'])
      .where('id', '=', login.guest.accessId).executeTakeFirst()
    if (!rights?.active) throw new OwnStepRefusedError(step, login.guest)
    return { ...rights, guest: login.guest }
  }

  /** Does the session of this guest still count, read fresh: not switched off, no new key, not over. */
  async sessionStillCounts(accessId: string, signedIn: { method: string; at: number } | undefined, db: Kysely<Database> = this.db): Promise<boolean> {
    const row = await db.selectFrom('guest_access').select(['active', 'sessions_valid_from'])
      .where('id', '=', accessId).executeTakeFirst()
    return !!row && guestSessionRefusal({ active: row.active, sessionsValidFrom: row.sessions_valid_from }, signedIn, Date.now()) === null
  }

  /** Refuses unless the user himself decides, or lets this guest decide for him. */
  async assertOwnDecision(userId: string, step: 'decide' | 'setting', db: Kysely<Database> = this.db): Promise<void> {
    const rights = await this.guestRights(userId, step, db)
    if (!rights || (step === 'decide' && rights.decide)) return
    throw new OwnStepRefusedError(step, rights.guest)
  }

  /** How far this session may send. `own_addresses` is checked against the recipients by the mail gate. */
  async mailLimit(userId: string, db: Kysely<Database> = this.db): Promise<'all' | 'own_addresses'> {
    const rights = await this.guestRights(userId, 'mail', db)
    if (!rights) return 'all'
    if (rights.send_mail === 'never') throw new OwnStepRefusedError('mail', rights.guest)
    return rights.send_mail
  }

  /** Every employee with an external program, and his access if he has one. */
  async list(tenantId: string, userId: string): Promise<GuestList> {
    const agents = await this.db.selectFrom('agent').select(['id', 'name', 'display_name', 'agent_key'])
      .where('tenant_id', '=', tenantId).where('harness', '<>', 'sara').where('status', '=', 'active').orderBy('name').execute()
    const guests = await this.db.selectFrom('guest_access').select([...guestColumns, 'agent_id', 'main_user_id', 'key_sha256'])
      .where('tenant_id', '=', tenantId).execute()
    const signIns = guests.length ? (await sql<{ guest_access_id: string; at: Date; origin: 'server' | 'outside'; address: string | null }>`
      SELECT g.id AS guest_access_id, s.at, s.origin, s.address FROM guest_access g
      CROSS JOIN LATERAL (SELECT at, origin, address FROM guest_sign_in WHERE guest_access_id = g.id ORDER BY at DESC LIMIT 1) s
      WHERE g.tenant_id = ${tenantId}::uuid`.execute(this.db)).rows : []
    const folder = guests.length ? await GuestKeyFolder.of(tenantId) : null
    return {
      items: await Promise.all(agents.map(async (agent) => {
        const row = guests.find((guest) => guest.agent_id === agent.id)
        const last = signIns.find((signIn) => signIn.guest_access_id === row?.id)
        return {
          agent_id: agent.id, name: agent.display_name || agent.name, file: guestFileOf(agent), mine: !row || row.main_user_id === userId,
          guest: row ? this.toGuest(row, last ? { at: last.at.toISOString(), origin: last.origin, address: last.address } : null,
            await folder?.holds(agent, row.key_sha256) ?? false) : null,
        }
      })),
    }
  }

  private toGuest(
    row: Pick<{ [K in (typeof guestColumns)[number]]: unknown }, (typeof guestColumns)[number]>, last: Guest['last_sign_in'], onServer: boolean
  ): Guest {
    return {
      id: row.id as string, active: row.active as boolean, sees: row.sees as Guest['sees'], send_mail: row.send_mail as GuestMail,
      decide: row.decide as boolean, external_login: row.external_login as boolean,
      key_created_at: (row.key_created_at as Date | null)?.toISOString() ?? null, key_on_server: onServer, last_sign_in: last,
      updated_at: (row.updated_at as Date).toISOString(),
    }
  }

  private async one(tenantId: string, userId: string, id: string): Promise<Guest> {
    const { items } = await this.list(tenantId, userId)
    const guest = items.find((item) => item.guest?.id === id)?.guest
    if (!guest) throw new OperationError('Guest not found', 'GUEST_NOT_FOUND', 404)
    return guest
  }

  /**
   * What the user gets after a new key: nothing to copy where SARA could put it on its own server,
   * else the key itself, this once. Whose program runs on another machine gets it shown in any case.
   */
  private async handOut(tenantId: string, userId: string, id: string, key: string): Promise<GuestKey> {
    const folder = await GuestKeyFolder.forOwner(tenantId, userId)
    const agent = folder && await this.agentOf(tenantId, id)
    if (folder && agent) await folder.place(agent, key)
    const guest = await this.one(tenantId, userId, id)
    return { guest, key: guest.key_on_server && !guest.external_login ? null : key }
  }

  private agentOf(tenantId: string, id: string) {
    return this.db.selectFrom('guest_access as guest')
      .innerJoin('agent', (join) => join.onRef('agent.id', '=', 'guest.agent_id').onRef('agent.tenant_id', '=', 'guest.tenant_id'))
      .select(['agent.agent_key', 'agent.name']).where('guest.tenant_id', '=', tenantId).where('guest.id', '=', id).executeTakeFirst()
  }

  /** One click: the employee gets an account of his own, sees the data of the user who clicks, and a key. */
  async create(tenantId: string, userId: string, agentId: string, actor: RequestActorContext): Promise<GuestKey> {
    const agent = await this.db.selectFrom('agent').select(['id', 'name', 'display_name', 'harness'])
      .where('tenant_id', '=', tenantId).where('id', '=', agentId).where('status', '=', 'active').executeTakeFirst()
    if (!agent) throw new OperationError('Employee not found', 'GUEST_EMPLOYEE_NOT_FOUND', 404)
    if (agent.harness === 'sara') {
      throw new OperationError('Only employees with an external program can be guests.', 'GUEST_NOT_EXTERNAL', 409)
    }
    const existing = await this.db.selectFrom('guest_access').select('id')
      .where('tenant_id', '=', tenantId).where('agent_id', '=', agentId).executeTakeFirst()
    if (existing) throw new OperationError('This employee has an access already.', 'GUEST_EXISTS', 409)
    const name = agent.display_name || agent.name
    const { getSupabaseServiceClient } = await import('../lib/auth')
    const { admin } = getSupabaseServiceClient().auth
    // No password, and an address nobody receives mail at: the key is the only way in.
    const { data, error } = await admin.createUser({
      email: `gast-${crypto.randomUUID()}@gast.invalid`, email_confirm: true,
      app_metadata: { tenant_id: tenantId, guest: true, acts_for: userId }, user_metadata: { tenant_id: tenantId, full_name: name },
    })
    if (error || !data.user) throw new OperationError('The account could not be created.', 'GUEST_ACCOUNT_FAILED', 502)
    const accountId = data.user.id
    const { key, sha256 } = newGuestKey()
    let id: string
    try {
      id = await this.db.transaction().execute(async (trx) => {
        // Not active: the account is no colleague to assign work to; the employee already is.
        await trx.insertInto('user_profiles').values({
          id: accountId, user_id: accountId, email: data.user.email!, full_name: name, tenant_id: tenantId, role: 'user', is_active: false,
          // Keeps the periodic work for people (Lagebild, briefings) away from the account; it changes no right.
          preferences: { is_test: true },
        } as never).onConflict((conflict) => conflict.column('user_id').doUpdateSet({ full_name: name, role: 'user', is_active: false } as never)).execute()
        await trx.insertInto('user_roles').values({ user_id: accountId, tenant_id: tenantId, role: 'user' } as never)
          .onConflict((conflict) => conflict.columns(['user_id', 'tenant_id']).doUpdateSet({ role: 'user' } as never)).execute()
        const guest = await trx.insertInto('guest_access').values({
          tenant_id: tenantId, account_user_id: accountId, main_user_id: userId, agent_id: agentId, name, sees: 'main_user',
          key_sha256: sha256, key_created_at: new Date(),
        }).returningAll().executeTakeFirstOrThrow()
        await this.audit(trx, tenantId, actor, null, guest)
        return guest.id
      })
    } catch (caught) {
      await admin.deleteUser(accountId).catch(() => undefined)
      throw caught
    }
    return this.handOut(tenantId, userId, id, key)
  }

  /** Only the user who gave the access changes it. What takes something away ends running sessions. */
  async update(tenantId: string, userId: string, id: string, input: GuestUpdateInput, actor: RequestActorContext): Promise<Guest> {
    const folder = input.active === undefined ? null
      : input.active ? await GuestKeyFolder.forOwner(tenantId, userId) : await GuestKeyFolder.of(tenantId)
    let fresh: ReturnType<typeof newGuestKey> | null = null
    await this.write(tenantId, userId, id, actor, (before) => ({
      ...input,
      // His file went when the access was switched off, so on this server switching on brings a new key.
      ...(folder && input.active && !before.active && !before.external_login && (fresh = newGuestKey())
        ? { key_sha256: fresh.sha256, key_created_at: new Date() } : {}),
      ...((input.active === false && before.active) || (input.external_login === false && before.external_login) || (input.sees && input.sees !== before.sees)
        ? { sessions_valid_from: new Date() } : {}),
    }))
    const agent = folder && await this.agentOf(tenantId, id)
    if (folder && agent && input.active === false) await folder.remove(agent)
    const renewed = fresh as ReturnType<typeof newGuestKey> | null
    // Nobody would ever see a key that could not be stored: then he has none, and the page says so.
    if (renewed && !(folder && agent && await folder.place(agent, renewed.key))) return this.revokeKey(tenantId, userId, id, actor)
    if (input.sees) {
      // Only the screens read this from the token ("is this mine?"); Core asks its own table.
      const { account_user_id: accountId } = await this.db.selectFrom('guest_access').select('account_user_id').where('id', '=', id).executeTakeFirstOrThrow()
      const { getSupabaseServiceClient } = await import('../lib/auth')
      const { error } = await getSupabaseServiceClient().auth.admin.updateUserById(accountId, {
        app_metadata: { acts_for: input.sees === 'main_user' ? userId : null },
      })
      if (error) console.warn('[GuestAccessService]', { event: 'guest_token_metadata_not_updated', guest_access_id: id })
    }
    return this.one(tenantId, userId, id)
  }

  /** A new key ends the old one and every session it opened. */
  async renewKey(tenantId: string, userId: string, id: string, actor: RequestActorContext): Promise<GuestKey> {
    const { key, sha256 } = newGuestKey()
    await this.write(tenantId, userId, id, actor, () => ({ key_sha256: sha256, key_created_at: new Date(), sessions_valid_from: new Date() }))
    return this.handOut(tenantId, userId, id, key)
  }

  async revokeKey(tenantId: string, userId: string, id: string, actor: RequestActorContext): Promise<Guest> {
    await this.write(tenantId, userId, id, actor, () => ({ key_sha256: null, key_created_at: null, sessions_valid_from: new Date() }))
    const agent = await this.agentOf(tenantId, id)
    if (agent) await (await GuestKeyFolder.of(tenantId))?.remove(agent)
    return this.one(tenantId, userId, id)
  }

  private async write(
    tenantId: string, userId: string, id: string, actor: RequestActorContext,
    change: (before: { active: boolean; external_login: boolean; sees: string }) => Record<string, unknown>
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const before = await trx.selectFrom('guest_access').selectAll()
        .where('tenant_id', '=', tenantId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!before) throw new OperationError('Guest not found', 'GUEST_NOT_FOUND', 404)
      if (before.main_user_id !== userId) throw new OperationError('Only the user who gave this access changes it.', 'GUEST_NOT_YOURS', 403)
      const after = await trx.updateTable('guest_access').set({ ...change(before), updated_at: new Date() } as never)
        .where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      await this.audit(trx, tenantId, actor, before, after)
    })
  }

  private async audit(
    trx: Kysely<Database>, tenantId: string, actor: RequestActorContext, before: Record<string, unknown> | null, after: Record<string, unknown>
  ): Promise<void> {
    const { auditLogService } = await import('./logging/AuditLogService')
    // That there is a new key is history; its hash is not.
    const shown = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([field]) => field !== 'key_sha256'))
    await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
      action: before ? 'update' : 'create', entityType: 'guest_access', entityId: after.id as string,
      revisions: [{ tableName: 'guest_access', recordPk: after.id as string, op: before ? 'U' : 'I', before: before && shown(before), after: shown(after) }],
    })
  }

  /**
   * A session of the auth server for the guest behind a key, as after a normal sign-in: access and
   * refresh token, so a browser renews it itself until GUEST_SESSION_MS are over.
   */
  async issueSession(holder: GuestKeyHolder, origin: RequestOrigin, userAgent: string | null): Promise<unknown> {
    // One after the other per guest: the auth server knows only one open one-time token per account,
    // so two programs that ask at once would spoil each other's. Here in memory, so that waiting
    // holds no connection; between processes with a lock.
    const next = (this.issuing.get(holder.guestAccessId) ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.issueNext(holder, origin, userAgent))
    this.issuing.set(holder.guestAccessId, next)
    return next
  }

  private readonly issuing = new Map<string, Promise<unknown>>()

  private async issueNext(holder: GuestKeyHolder, origin: RequestOrigin, userAgent: string | null): Promise<unknown> {
    const { getSupabaseClient, getSupabaseServiceClient } = await import('../lib/auth')
    const failed = () => new OperationError('The auth server gave no session. Please try again.', 'GUEST_SESSION_FAILED', 502)
    return runWithDatabaseTenantContext({ tenantId: holder.tenantId, userId: holder.accountUserId, tenantRole: 'user', login: null }, () => this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`guest-session:${holder.guestAccessId}`}, 0))`.execute(trx)
      const account = await trx.selectFrom('guest_access as g').innerJoin('user_profiles as p', 'p.user_id', 'g.account_user_id')
        .select(['p.email', 'g.sessions_valid_from']).where('g.id', '=', holder.guestAccessId).executeTakeFirst()
      if (!account) throw failed()
      const nextSecond = (Math.floor(new Date(account.sessions_valid_from).getTime() / 1000) + 1) * 1000 - Date.now()
      if (nextSecond > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(nextSecond, 1000)))
      const link = await getSupabaseServiceClient().auth.admin.generateLink({ type: 'magiclink', email: account.email })
      if (link.error) throw failed()
      const session = await getSupabaseClient().auth.verifyOtp({ type: 'magiclink', token_hash: link.data.properties.hashed_token })
      if (session.error || !session.data.session) throw failed()
      await trx.insertInto('guest_sign_in').values({
        tenant_id: holder.tenantId, guest_access_id: holder.guestAccessId, origin: origin.kind, address: origin.address,
        user_agent: userAgent?.slice(0, 200) ?? null,
      }).execute()
      return session.data.session
    }))
  }

  /**
   * What a guest has written, newest first, for the user who gave him the access. With the data of
   * the main user it is his own anyway; what a guest writes as himself is seen here.
   */
  async content(tenantId: string, userId: string, id: string, cursor: string | null): Promise<GuestContent> {
    const guest = await this.db.selectFrom('guest_access').select(['account_user_id', 'agent_id', 'main_user_id'])
      .where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst()
    if (!guest || guest.main_user_id !== userId) throw new OperationError('Guest not found', 'GUEST_NOT_FOUND', 404)
    const limit = 50
    const { rows } = await runWithDatabaseTenantContext(
      { tenantId, userId: guest.account_user_id, tenantRole: 'user', login: null },
      () => sql<{ kind: 'chat' | 'note' | 'task' | 'comment'; id: string; title: string | null; at: Date; at_text: string; text: string | null }>`
        SELECT *, at::text AS at_text FROM (
          SELECT 'chat' AS kind, m.id::text AS id, t.title, m.created_at AS at, m.content AS text
          FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id
          WHERE t.tenant_id = ${tenantId}::uuid AND m.role = 'user' AND m.deleted_at IS NULL
            AND (m.message_params #>> '{sender,guest}' = ${guest.account_user_id} OR t.owner_user_id = ${guest.account_user_id}::uuid)
          UNION ALL
          SELECT 'note', n.id::text, n.title, n.created_at, n.preview_text FROM notes n
          WHERE n.tenant_id = ${tenantId}::uuid AND n.owner_id = ${guest.account_user_id}::uuid AND n.deleted_at IS NULL
          UNION ALL
          SELECT 'task', k.id::text, k.title, k.created_at, k.description FROM task k
          WHERE k.tenant_id = ${tenantId}::uuid AND k.deleted_at IS NULL
            AND (k.created_by_agent_id = ${guest.agent_id}::uuid OR k.created_by_user_profile_id = ${guest.account_user_id}::uuid)
          UNION ALL
          SELECT 'comment', c.id::text, k.title, c.created_at, c.body FROM task_comment c JOIN task k ON k.id = c.task_id
          WHERE c.tenant_id = ${tenantId}::uuid AND c.deleted_at IS NULL AND k.deleted_at IS NULL
            AND (c.author_agent_id = ${guest.agent_id}::uuid OR c.author_user_profile_id = ${guest.account_user_id}::uuid)
        ) written
        WHERE ${cursor}::timestamptz IS NULL OR at < ${cursor}::timestamptz
        ORDER BY at DESC LIMIT ${limit + 1}`.execute(this.db))
    const shown = rows.slice(0, limit)
    return {
      items: shown.map((row) => ({ kind: row.kind, id: row.id, title: row.title ?? '', at: row.at.toISOString(), text: row.text })),
      next_cursor: rows.length > limit ? shown.at(-1)!.at_text : null,
    }
  }
}

export const guestAccessService = new GuestAccessService()

/** The guest who wrote the message this chat turn answers, or null. */
export async function guestOfChatTurn(db: Kysely<Database>, tenantId: string, turnId: string): Promise<ActingGuest | null> {
  const { rows: [guest] } = await sql<ActingGuest>`
    SELECT g.id AS "accessId", g.account_user_id AS "accountId", g.agent_id AS "agentId", g.name
    FROM chat_turn t JOIN chat_messages m ON m.id = t.user_message_id
      JOIN guest_access g ON g.tenant_id = t.tenant_id AND g.account_user_id::text = m.message_params #>> '{sender,guest}'
    WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ${turnId}::uuid`.execute(db)
  return guest ?? null
}

/** The guest behind an account, or null; for work that was stored under his account. */
export async function guestOfAccount(db: Kysely<Database>, tenantId: string, accountId: string | null): Promise<ActingGuest | null> {
  if (!accountId) return null
  const guest = await db.selectFrom('guest_access').select(['id', 'account_user_id', 'agent_id', 'name'])
    .where('tenant_id', '=', tenantId).where('account_user_id', '=', accountId).executeTakeFirst()
  return guest ? { accessId: guest.id, accountId: guest.account_user_id, agentId: guest.agent_id, name: guest.name } : null
}

/** CoreEngine actions with which a person decides; also reachable as raw commands of the chat. */
const OWN_DECISION_ACTIONS: ReadonlySet<string> = new Set([
  'approvals.approve', 'approvals.reject', 'proposal.accept', 'proposal.reject', 'proposal.execute',
  'proposals.cancel', 'tool_broker.controlled_write.execute',
])

/** Only while a request runs: what the user has approved may still be carried out later without him. */
export async function assertOwnDecisionAction(action: string, actor: { type: string; id: string }): Promise<void> {
  if (actor.type !== 'user' || !OWN_DECISION_ACTIONS.has(action) || !presentLogin(actor.id)) return
  await guestAccessService.assertOwnDecision(actor.id, 'decide')
}
