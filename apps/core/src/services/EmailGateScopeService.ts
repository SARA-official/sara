import { getDatabase, type Database } from '../config/database'

const USER_SETTINGS_KEY = 'email_gate_scope'

export type EmailGateScopeWindow = '7d' | '30d' | '90d' | '180d' | '365d' | 'all'
export type EmailGateScopeProvider = 'all' | 'google' | 'microsoft'
export type EmailGateScopeDirection = 'all' | 'inbound' | 'outbound'
export type EmailGateScopeSpamState = 'all' | 'done' | 'pending' | 'error' | 'not_done'

export interface EmailGateScopeSettings {
  window: EmailGateScopeWindow
  max_emails: number
  provider: EmailGateScopeProvider
  mailbox_id: string
  direction: EmailGateScopeDirection
  spam_state: EmailGateScopeSpamState
  only_stale: boolean
}

export interface EmailGateMailboxOption {
  id: string
  provider: Database['integration_account']['provider']
  account_label: string
  account_email: string | null
  is_primary: boolean
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export class EmailGateScopeService {
  private readonly db = getDatabase()

  getDefaultScope(): EmailGateScopeSettings {
    return {
      window: '180d',
      max_emails: 250,
      provider: 'all',
      mailbox_id: 'all',
      direction: 'inbound',
      spam_state: 'done',
      only_stale: false,
    }
  }

  normalizeScope(value: unknown): EmailGateScopeSettings {
    const defaults = this.getDefaultScope()
    const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
    const maxEmails = Number(source.max_emails ?? defaults.max_emails)
    const window = String(source.window ?? defaults.window)
    const provider = String(source.provider ?? defaults.provider)
    const mailboxId = String(source.mailbox_id ?? defaults.mailbox_id)
    const direction = String(source.direction ?? defaults.direction)
    const spamState = String(source.spam_state ?? defaults.spam_state)
    return {
      window: ['7d', '30d', '90d', '180d', '365d', 'all'].includes(window)
        ? (window as EmailGateScopeWindow)
        : defaults.window,
      max_emails: [100, 250, 500, 1000].includes(maxEmails) ? maxEmails : defaults.max_emails,
      provider: ['all', 'google', 'microsoft'].includes(provider)
        ? (provider as EmailGateScopeProvider)
        : defaults.provider,
      mailbox_id: mailboxId || defaults.mailbox_id,
      direction: ['all', 'inbound', 'outbound'].includes(direction)
        ? (direction as EmailGateScopeDirection)
        : defaults.direction,
      spam_state: ['all', 'done', 'pending', 'error', 'not_done'].includes(spamState)
        ? (spamState as EmailGateScopeSpamState)
        : defaults.spam_state,
      only_stale: Boolean(source.only_stale ?? defaults.only_stale),
    }
  }

  async getScope(input: { tenantId: string; userId: string }): Promise<EmailGateScopeSettings> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    return this.normalizeScope(row?.value)
  }

  async saveScope(input: {
    tenantId: string
    userId: string
    scope: Partial<EmailGateScopeSettings>
  }): Promise<EmailGateScopeSettings> {
    const current = await this.getScope(input)
    const next = this.normalizeScope({ ...current, ...input.scope })
    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({ value: next as any, updated_at: new Date() })
        .where('id', '=', existing.id)
        .execute()
    } else {
      await this.db
        .insertInto('user_settings')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          key: USER_SETTINGS_KEY,
          value: next as any,
        })
        .execute()
    }

    return next
  }

  async listMailboxes(input: {
    tenantId: string
    userId: string
    provider?: EmailGateScopeProvider
  }): Promise<EmailGateMailboxOption[]> {
    let query = this.db
      .selectFrom('integration_account')
      .select(['id', 'provider', 'account_label', 'account_email', 'is_primary'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('status', '=', 'active')
      .where('provider', 'in', ['google', 'microsoft'] as any)

    if (input.provider && input.provider !== 'all') {
      query = query.where('provider', '=', input.provider as any)
    }

    return query
      .orderBy('is_primary', 'desc')
      .orderBy('provider')
      .orderBy('account_label')
      .execute()
  }

  getScopeSince(scope: EmailGateScopeSettings): Date | null {
    const now = Date.now()
    const days =
      scope.window === '7d'
        ? 7
        : scope.window === '30d'
          ? 30
          : scope.window === '90d'
            ? 90
            : scope.window === '180d'
              ? 180
              : scope.window === '365d'
                ? 365
                : null

    return days ? new Date(now - days * 24 * 3600 * 1000) : null
  }

  async getScopedMessages(input: {
    tenantId: string
    userId: string
    scope: EmailGateScopeSettings
  }) {
    const since = this.getScopeSince(input.scope)
    let query = this.db
      .selectFrom('email_message')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('deleted_at', 'is', null)

    if (input.scope.direction !== 'all') {
      query = query.where('direction', '=', input.scope.direction as any)
    }
    if (input.scope.provider !== 'all') {
      query = query.where('source_provider', '=', input.scope.provider as any)
    }
    if (input.scope.mailbox_id !== 'all') {
      query = query.where('source_account_id', '=', input.scope.mailbox_id)
    }
    if (input.scope.spam_state === 'done') {
      query = query.where('spam_state', '=', 'done')
    } else if (input.scope.spam_state === 'pending') {
      query = query.where('spam_state', '=', 'pending')
    } else if (input.scope.spam_state === 'error') {
      query = query.where('spam_state', '=', 'error')
    } else if (input.scope.spam_state === 'not_done') {
      query = query.where('spam_state', '!=', 'done')
    }
    if (since) {
      query = query.where((eb) =>
        eb.or([
          eb('received_at', '>=', since),
          eb('sent_at', '>=', since),
          eb('ingested_at', '>=', since),
        ])
      )
    }

    return query
      .orderBy('received_at', 'desc')
      .orderBy('sent_at', 'desc')
      .orderBy('ingested_at', 'desc')
      .limit(clamp(input.scope.max_emails, 100, 1000))
      .execute()
  }
}

export const emailGateScopeService = new EmailGateScopeService()
