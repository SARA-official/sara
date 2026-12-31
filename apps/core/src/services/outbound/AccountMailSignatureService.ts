import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { emailHtmlToText, sanitizeEmailHtml, textToEmailHtml } from './emailHtml'

type Actor = { tenantId: string; userId: string }
export type AccountMailSignature = {
  schema: 'sara.account-mail-signature.v1'
  account_id: string
  body_html: string
  body_text: string
  revision: number
  inherited_from_profile: boolean
  inherited_at: string
  updated_at: string
}
type StoredSignature = AccountMailSignature & { legacy_profile_text: string | null }
export class AccountMailSignatureError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string, readonly currentRevision?: number) { super(message) }
}
export const accountMailSignatureKey = (accountId: string) => `outbound.account-signature.v1:${accountId}`
const publicValue = ({ legacy_profile_text: _legacy, ...value }: StoredSignature): AccountMailSignature => value

/** Personal account preference in the existing tenant/user setting store; never provider configuration. */
export class AccountMailSignatureService {
  constructor(private readonly db: Kysely<Database>) {}

  private assertActor(actor: Actor): void {
    const context = getDatabaseTenantContext()
    if (context?.tenantId !== actor.tenantId || context.userId !== actor.userId)
      throw new AccountMailSignatureError('ACCOUNT_SIGNATURE_SCOPE_DENIED', 403, 'Authenticated account owner is required')
  }

  private async ownedAccount(db: Kysely<Database>, actor: Actor, accountId: string, lock: boolean): Promise<void> {
    const account = await db.selectFrom('integration_account').select('id')
      .where('tenant_id', '=', actor.tenantId).where('user_id', '=', actor.userId)
      .where('id', '=', accountId).where('scope_type', '=', 'user')
      .where('provider', 'in', ['google', 'microsoft', 'imap']).$if(lock, query => query.forUpdate()).executeTakeFirst()
    if (!account) throw new AccountMailSignatureError('ACCOUNT_SIGNATURE_NOT_FOUND', 404, 'Mail account not found')
  }

  private async load(db: Kysely<Database>, actor: Actor, accountId: string, initialize = true): Promise<StoredSignature> {
    await this.ownedAccount(db, actor, accountId, initialize)
    const query = () => db.selectFrom('user_settings').select('value')
      .where('tenant_id', '=', actor.tenantId).where('user_id', '=', actor.userId)
      .where('key', '=', accountMailSignatureKey(accountId))
    const existing = await query().executeTakeFirst()
    if (existing) {
      const value = existing.value as StoredSignature
      if (value?.schema !== 'sara.account-mail-signature.v1' || value.account_id !== accountId ||
          !Number.isSafeInteger(value.revision) || value.revision < 1 || typeof value.body_html !== 'string')
        throw new AccountMailSignatureError('ACCOUNT_SIGNATURE_STORED_INVALID', 500, 'Stored mail signature cannot be read')
      return value
    }
    const legacy = await this.profileText(db, actor)
    const html = legacy === null || legacy === '' ? '' : textToEmailHtml(legacy)
    const at = new Date().toISOString()
    const value: StoredSignature = { schema: 'sara.account-mail-signature.v1', account_id: accountId,
      body_html: html, body_text: legacy ?? '', revision: 1, inherited_from_profile: true,
      inherited_at: at, updated_at: at, legacy_profile_text: legacy }
    if (!initialize) return value
    // The owned account row serializes initialization and edits. No profile field is rewritten.
    await db.insertInto('user_settings').values({ tenant_id: actor.tenantId, user_id: actor.userId,
      key: accountMailSignatureKey(accountId), value, is_encrypted: false, value_encrypted: null }).execute()
    return value
  }

  private async profileText(db: Kysely<Database>, actor: Actor): Promise<string | null> {
    const { rows: [profile] } = await sql<{ default_signature_template: string | null }>`
      SELECT default_signature_template FROM public.user_profiles
      WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid
    `.execute(db)
    return profile?.default_signature_template ?? null
  }

  async get(actor: Actor, accountId: string, options?: { previewOnly: true }): Promise<AccountMailSignature> {
    this.assertActor(actor)
    const read = async (db: Kysely<Database>) => {
      const value = await this.load(db, actor, accountId, !options?.previewOnly)
      if (!value.inherited_from_profile && (value.body_text.trim() || value.body_html.trim())) return publicValue(value)
      const text = await this.profileText(db, actor) ?? ''
      return publicValue({ ...value, body_text: text, body_html: text ? textToEmailHtml(text) : '', inherited_from_profile: true })
    }
    return this.db.isTransaction ? read(this.db) : this.db.transaction().execute(read)
  }

  async put(actor: Actor, accountId: string, input: { body_html: string; expected_revision: number }): Promise<AccountMailSignature> {
    this.assertActor(actor)
    if (getDatabaseTenantContext()?.canonicalAgentOperation)
      throw new AccountMailSignatureError('ACCOUNT_SIGNATURE_REQUIRES_HUMAN', 403, 'Only the account owner may edit the stored signature')
    const write = async (db: Kysely<Database>) => {
      const before = await this.load(db, actor, accountId)
      if (before.revision !== input.expected_revision)
        throw new AccountMailSignatureError('ACCOUNT_SIGNATURE_VERSION_CONFLICT', 409, 'Mail signature changed; reload before saving', before.revision)
      const html = sanitizeEmailHtml(input.body_html).replace(/<!--sara-signature:(start|end)-->/g, '')
      const value: StoredSignature = { ...before, body_html: html, body_text: emailHtmlToText(html),
        revision: before.revision + 1, inherited_from_profile: false, updated_at: new Date().toISOString() }
      await db.updateTable('user_settings').set({ value, updated_at: new Date() })
        .where('tenant_id', '=', actor.tenantId).where('user_id', '=', actor.userId)
        .where('key', '=', accountMailSignatureKey(accountId)).execute()
      return publicValue(value)
    }
    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write)
  }
}
