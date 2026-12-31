import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readOncePerSnapshot } from '../atomic-units/snapshotReadOnce'
import { actingGuest } from '../DatabaseTenantContext'

export type ChatSenderClass = 'owner' | 'owner_attributed' | 'owner_delegate' | 'agent' | 'machine' | 'self' | 'tool'
const senderClasses: readonly string[] = ['owner', 'owner_attributed', 'owner_delegate', 'agent', 'machine', 'self', 'tool']
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const SENDER_REQUIRED_AFTER = 'chat.sender_required_after'

/** Establish the cutoff once, before the Core accepts requests. */
export async function initializeChatSenderCutoff(db: Kysely<Database>, startedAt: Date): Promise<void> {
  await db.insertInto('platform_runtime_settings')
    .values({
      key: SENDER_REQUIRED_AFTER,
      value: sql`to_jsonb(${startedAt.toISOString()}::text)`,
      revision: 1,
      created_by: null,
      updated_by: null,
      created_at: startedAt,
      updated_at: startedAt,
    })
    .onConflict((conflict) => conflict.column('key').doNothing())
    .execute()
}

/** The fixed cutoff after which a user message without a server sender is `machine`. */
export function chatSenderCutoffQuery(db: Kysely<Database>) {
  return db.selectFrom('platform_runtime_settings')
    .where('key', '=', SENDER_REQUIRED_AFTER)
}

export async function readChatSenderCutoff(db: Kysely<Database>): Promise<Date | null> {
  const setting = await readOncePerSnapshot(db, SENDER_REQUIRED_AFTER,
    () => chatSenderCutoffQuery(db).select('value').executeTakeFirst())
  if (!setting) return null
  const cutoff = new Date(setting.value as string)
  if (Number.isNaN(cutoff.getTime())) throw new Error('Invalid chat sender cutoff')
  return cutoff
}

/** Same classification as `chatMessageSender`, for callers that already read the cutoff once. */
export function chatMessageSenderAt(message: {
  tenant_id?: string; role: string; created_at?: Date | string; message_params?: unknown
}, cutoff: Date | null): ChatSenderClass {
  const params = object(message.message_params)
  const sender = object(params.sender)
  if (typeof sender.class === 'string') {
    return senderClasses.includes(sender.class) ? sender.class as ChatSenderClass : 'machine'
  }
  if (message.role === 'system') return 'machine'
  if (message.role === 'assistant') return 'self'
  if (message.role !== 'user') return 'machine'
  if (params.origin === 'acceptance' || params.origin === 'lane_test') return 'owner_delegate'
  if (params.origin === 'machine') return 'machine'
  if (params.origin === 'agent_message') return 'agent'
  if (!cutoff || !message.created_at || new Date(message.created_at) < cutoff) return 'owner'
  // One structured event per classification makes the missing-sender count observable in logs.
  console.warn(JSON.stringify({ metric: 'chat.sender_missing', count: 1, tenant_id: message.tenant_id }))
  return 'machine'
}

/** Classify persisted, server-owned message metadata using the fixed server cutoff. */
export async function chatMessageSender(db: Kysely<Database>, message: {
  tenant_id: string; role: string; created_at: Date; message_params?: unknown
}, cutoff?: () => Promise<Date | null>): Promise<ChatSenderClass> {
  const params = object(message.message_params)
  if (typeof object(params.sender).class === 'string' || message.role !== 'user' ||
      ['acceptance', 'lane_test', 'machine', 'agent_message'].includes(String(params.origin)))
    return chatMessageSenderAt(message, null)
  return chatMessageSenderAt(message, await (cutoff ? cutoff() : readChatSenderCutoff(db)))
}

/** Server-resolved ingress sender for one authenticated chat user write. */
export interface ChatIngressSenderInput {
  readonly tenantId: string
  readonly userId?: string | null
  readonly runOrigin?: 'acceptance' | 'lane_test' | null
  readonly serverSenderClass?: ChatSenderClass | null
}

/**
 * Server-classified authenticated writes keep their class. A legacy test origin stays an owner
 * delegate, except that an authenticated test-profile account (user_profiles.preferences.is_test)
 * keeps the server-resolved owner class and therefore exercises the owner path.
 */
export async function resolveChatIngressSender(
  db: Kysely<Database>,
  input: ChatIngressSenderInput
): Promise<{ class: ChatSenderClass }> {
  const testOrigin = input.runOrigin === 'acceptance' || input.runOrigin === 'lane_test'
  const serverClass = input.serverSenderClass ?? 'owner'
  if (!testOrigin) return { class: serverClass }
  if (serverClass === 'owner' && input.userId) {
    const profile = await db.selectFrom('user_profiles').select('preferences')
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).executeTakeFirst()
    if (object(profile?.preferences).is_test === true) return { class: 'owner' }
  }
  return { class: 'owner_delegate' }
}

/** The guest who writes in the chat of `userId`, kept with the message: whatever the turn does later knows him by it. */
export function guestSender(userId: string | null | undefined): { role: string; guest: string } | Record<never, never> {
  const guest = actingGuest(userId)
  return guest ? { role: guest.name, guest: guest.accountId } : {}
}

/** A guest's message carries the delegate class (never the owner's), but it is a real person's, not test material. */
export const isGuestMessage = (message: { message_params?: unknown }): boolean =>
  typeof object(object(message.message_params).sender).guest === 'string'

/** The agent role a server-set sender carries (agent or delegate), never client text. */
export function chatMessageSenderRole(message: { message_params?: unknown }): string | undefined {
  const role = object(object(message.message_params).sender).role
  return typeof role === 'string' && role.trim() ? role.trim().slice(0, 80) : undefined
}

/** Only these classes speak for the owner; every other speaking class is cited as a g reference. */
export const isOwnerSenderClass = (senderClass: ChatSenderClass) =>
  senderClass === 'owner' || senderClass === 'owner_attributed'
/** Agents and delegated sessions under the owner's login: facts about the source, never the owner. */
export const isAgentSenderClass = (senderClass: ChatSenderClass) =>
  senderClass === 'agent' || senderClass === 'owner_delegate'

/**
 * One admission for every memory source reader: a plain user or assistant message whose sender
 * is not `machine`. Which authority an admitted message carries is decided by its class, never
 * by admission. A message annotated with a server-resolved `sender_class` uses it; otherwise the
 * persisted sender (or the legacy origin) decides, as `chatMessageSender` does.
 */
export function chatSourceAdmission(message: { role: string; semantic_type: string | null; message_params?: unknown;
  created_at?: Date | string; sender_class?: ChatSenderClass }): boolean {
  if ((message.role !== 'user' && message.role !== 'assistant') || message.semantic_type !== 'plain') return false
  return (message.sender_class ?? chatMessageSenderAt(message, null)) !== 'machine'
}

/**
 * SQL counterpart of `chatSourceAdmission`, including the stored cutoff. The column names its
 * table's `message_params` (unqualified means `chat_messages`); `role` and `created_at` are read
 * from the same table. Callers retain
 * their existing role and semantic-type predicates.
 */
export function chatSourceAdmissionSql(messageParamsColumn: string) {
  // Unqualified callers read chat_messages; qualify so the cutoff subquery cannot capture a column.
  const prefix = messageParamsColumn.slice(0, messageParamsColumn.length - 'message_params'.length) || 'chat_messages.'
  const params = sql.ref(`${prefix}message_params`), role = sql.ref(`${prefix}role`), createdAt = sql.ref(`${prefix}created_at`)
  return sql<boolean>`(CASE
    WHEN ${params}->'sender'->>'class' IS NOT NULL
      THEN ${params}->'sender'->>'class' IN ('owner','owner_attributed','owner_delegate','agent','self','tool')
    WHEN ${role} = 'assistant' THEN true
    WHEN ${role} <> 'user' THEN false
    WHEN coalesce(${params}->>'origin','') = 'machine' THEN false
    WHEN coalesce(${params}->>'origin','') IN ('acceptance','lane_test','agent_message') THEN true
    ELSE NOT EXISTS (SELECT 1 FROM public.platform_runtime_settings sender_cutoff
      WHERE sender_cutoff.key = ${SENDER_REQUIRED_AFTER} AND ${createdAt} >= (sender_cutoff.value #>> '{}')::timestamptz)
  END)`
}
