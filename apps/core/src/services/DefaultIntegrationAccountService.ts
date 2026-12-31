import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../config/database'
import {
  integrationAccountService,
  type IntegrationAccountRecord,
} from './IntegrationAccountService'
import { taskBoardService, type TaskBoard } from './TaskBoardService'

export const DEFAULT_INTEGRATION_ACCOUNT_SETTINGS_KEY = 'integration.default_accounts.v1'

export type DefaultAccountProduct = 'calendar' | 'mail'
type DefaultAccountProvider = 'google' | 'microsoft'
type DefaultAccountState = 'unset' | 'available' | 'unavailable'
type DefaultBoardState = 'unset' | 'available' | 'unavailable'

type DefaultBoardRecord = Pick<
  TaskBoard,
  'id' | 'name' | 'owner_type' | 'initiative_name' | 'goal_title' | 'archived_at'
>

export interface DefaultBoardOption {
  id: string
  name: string
  owner_type: TaskBoard['owner_type']
  initiative_name: string | null
  goal_title: string | null
}

interface StoredDefaultAccounts {
  calendar_account_id: string | null
  mail_account_id: string | null
  default_board_id: string | null
}

export interface DefaultIntegrationAccountPatch {
  calendar_account_id?: string | null
  mail_account_id?: string | null
  default_board_id?: string | null
}

export interface DefaultIntegrationAccountOption {
  id: string
  provider: DefaultAccountProvider
  label: string
  email: string | null
}

export interface DefaultIntegrationAccountSettings {
  schema: 'sara.integration-default-accounts.v1'
  defaults: {
    calendar: { account_id: string | null; state: DefaultAccountState }
    mail: { account_id: string | null; state: DefaultAccountState }
    board: { board_id: string | null; state: DefaultBoardState }
  }
  accounts: {
    calendar: DefaultIntegrationAccountOption[]
    mail: DefaultIntegrationAccountOption[]
  }
  boards: DefaultBoardOption[]
}

export type DefaultAccountResolution =
  | { state: 'unset' | 'unavailable'; account: null }
  | { state: 'available'; account: IntegrationAccountRecord }

export type DefaultBoardResolution =
  | { state: 'unset' | 'unavailable'; boardId: null }
  | { state: 'available'; boardId: string }

export class DefaultIntegrationAccountPreferenceError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(code: string, statusCode: number, message: string) {
    super(message)
    this.name = 'DefaultIntegrationAccountPreferenceError'
    this.code = code
    this.statusCode = statusCode
  }
}

export interface DefaultIntegrationAccountStore {
  read(tenantId: string, userId: string): Promise<unknown>
  patch(tenantId: string, userId: string, patch: DefaultIntegrationAccountPatch): Promise<void>
}

export interface DefaultIntegrationAccountDependencies {
  store: DefaultIntegrationAccountStore
  listActiveAccounts(tenantId: string, userId: string): Promise<IntegrationAccountRecord[]>
  listBoards?(tenantId: string): Promise<DefaultBoardRecord[]>
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value))
    } catch {
      return {}
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function storedAccountId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function storedDefaults(value: unknown): StoredDefaultAccounts {
  const record = asRecord(value)
  return {
    calendar_account_id: storedAccountId(record.calendar_account_id),
    mail_account_id: storedAccountId(record.mail_account_id),
    default_board_id: storedAccountId(record.default_board_id),
  }
}

function accountSupportsProduct(
  account: IntegrationAccountRecord,
  product: DefaultAccountProduct
): boolean {
  if (account.status !== 'active' || !['google', 'microsoft'].includes(account.provider)) {
    return false
  }
  if (product === 'calendar') return account.enabled_products.calendar === true
  return (
    account.enabled_products.mail === true &&
    Boolean(account.account_email?.trim()) &&
    account.capabilities?.mail?.send !== false
  )
}

function productAccounts(
  accounts: IntegrationAccountRecord[],
  product: DefaultAccountProduct
): IntegrationAccountRecord[] {
  return accounts.filter((account) => accountSupportsProduct(account, product))
}

function accountOptions(accounts: IntegrationAccountRecord[]): DefaultIntegrationAccountOption[] {
  return accounts.map((account) => ({
    id: account.id,
    provider: account.provider as DefaultAccountProvider,
    label: account.account_label,
    email: account.account_email,
  }))
}

function resolveStoredSelection(
  id: string | null,
  accounts: IntegrationAccountRecord[]
): { account_id: string | null; state: DefaultAccountState } {
  if (!id) return { account_id: null, state: 'unset' }
  const account = accounts.find((candidate) => candidate.id === id)
  return account
    ? { account_id: account.id, state: 'available' }
    : { account_id: null, state: 'unavailable' }
}

function boardOptions(boards: DefaultBoardRecord[]): DefaultBoardOption[] {
  return boards
    .filter((board) => !board.archived_at)
    .map((board) => ({
      id: board.id,
      name: board.name,
      owner_type: board.owner_type,
      initiative_name: board.initiative_name,
      goal_title: board.goal_title,
    }))
}

function resolveStoredBoard(
  id: string | null,
  boards: DefaultBoardRecord[]
): { board_id: string | null; state: DefaultBoardState } {
  if (!id) return { board_id: null, state: 'unset' }
  return boards.some((board) => board.id === id && !board.archived_at)
    ? { board_id: id, state: 'available' }
    : { board_id: null, state: 'unavailable' }
}

function preferenceLockIdentity(input: { tenantId: string; userId: string }): string {
  return `sara:integration-default-accounts:${input.tenantId}:${input.userId}`
}

function createDatabaseStore(db: Kysely<Database>): DefaultIntegrationAccountStore {
  return {
    async read(tenantId, userId) {
      const row = await db
        .selectFrom('user_settings')
        .select('value')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('key', '=', DEFAULT_INTEGRATION_ACCOUNT_SETTINGS_KEY)
        .executeTakeFirst()
      return row?.value
    },
    async patch(tenantId, userId, patch) {
      await db.transaction().execute(async (transaction) => {
        const lockIdentity = preferenceLockIdentity({ tenantId, userId })
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockIdentity}, 0))`.execute(
          transaction
        )

        const existing = await transaction
          .selectFrom('user_settings')
          .select(['id', 'value'])
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where('key', '=', DEFAULT_INTEGRATION_ACCOUNT_SETTINGS_KEY)
          .forUpdate()
          .executeTakeFirst()
        const next = { ...storedDefaults(existing?.value), ...patch }

        if (existing) {
          await transaction
            .updateTable('user_settings')
            .set({ value: next as any, updated_at: new Date() })
            .where('id', '=', existing.id)
            .where('tenant_id', '=', tenantId)
            .where('user_id', '=', userId)
            .execute()
          return
        }

        await transaction
          .insertInto('user_settings')
          .values({
            tenant_id: tenantId,
            user_id: userId,
            key: DEFAULT_INTEGRATION_ACCOUNT_SETTINGS_KEY,
            value: next as any,
            is_encrypted: false,
            value_encrypted: null,
          })
          .execute()
      })
    },
  }
}

function defaultDependencies(): DefaultIntegrationAccountDependencies {
  return {
    store: {
      read: (tenantId, userId) => createDatabaseStore(getDatabase()).read(tenantId, userId),
      patch: (tenantId, userId, patch) =>
        createDatabaseStore(getDatabase()).patch(tenantId, userId, patch),
    },
    listActiveAccounts: (tenantId, userId) =>
      integrationAccountService.getActiveAccounts(tenantId, userId),
    listBoards: (tenantId) => taskBoardService.list(tenantId),
  }
}

export class DefaultIntegrationAccountService {
  constructor(
    private readonly dependencies: DefaultIntegrationAccountDependencies = defaultDependencies()
  ) {}

  private async snapshot(tenantId: string, userId: string) {
    const [storedValue, activeAccounts] = await Promise.all([
      this.dependencies.store.read(tenantId, userId),
      this.dependencies.listActiveAccounts(tenantId, userId),
    ])
    const stored = storedDefaults(storedValue)
    const calendarAccounts = productAccounts(activeAccounts, 'calendar')
    const mailAccounts = productAccounts(activeAccounts, 'mail')
    return { stored, calendarAccounts, mailAccounts }
  }

  private listBoards(tenantId: string): Promise<DefaultBoardRecord[]> {
    return this.dependencies.listBoards
      ? this.dependencies.listBoards(tenantId)
      : taskBoardService.list(tenantId)
  }

  async getSettings(tenantId: string, userId: string): Promise<DefaultIntegrationAccountSettings> {
    const [{ stored, calendarAccounts, mailAccounts }, boards] = await Promise.all([
      this.snapshot(tenantId, userId),
      this.listBoards(tenantId),
    ])
    return {
      schema: 'sara.integration-default-accounts.v1',
      defaults: {
        calendar: resolveStoredSelection(stored.calendar_account_id, calendarAccounts),
        mail: resolveStoredSelection(stored.mail_account_id, mailAccounts),
        board: resolveStoredBoard(stored.default_board_id, boards),
      },
      accounts: {
        calendar: accountOptions(calendarAccounts),
        mail: accountOptions(mailAccounts),
      },
      boards: boardOptions(boards),
    }
  }

  async resolveDefaultAccount(
    tenantId: string,
    userId: string,
    product: DefaultAccountProduct
  ): Promise<DefaultAccountResolution> {
    const { stored, calendarAccounts, mailAccounts } = await this.snapshot(tenantId, userId)
    const id = product === 'calendar' ? stored.calendar_account_id : stored.mail_account_id
    const accounts = product === 'calendar' ? calendarAccounts : mailAccounts
    if (!id) {
      // Preserve the established single-account behavior without writing an implicit default.
      if (accounts.length === 1) return { state: 'available', account: accounts[0]! }
      return { state: 'unset', account: null }
    }
    const account = accounts.find((candidate) => candidate.id === id)
    return account ? { state: 'available', account } : { state: 'unavailable', account: null }
  }

  /**
   * Resolve the exact saved mail preference for an operation whose capability differs from send.
   * The established send/default resolver remains unchanged; this only binds drafts to the
   * owner-scoped active account the user actually selected.
   */
  async resolveStoredMailAccount(
    tenantId: string,
    userId: string
  ): Promise<DefaultAccountResolution> {
    const stored = storedDefaults(await this.dependencies.store.read(tenantId, userId))
    if (!stored.mail_account_id) return { state: 'unset', account: null }

    const accounts = await this.dependencies.listActiveAccounts(tenantId, userId)
    const account = accounts.find(
      (candidate) =>
        candidate.id === stored.mail_account_id &&
        candidate.tenant_id === tenantId &&
        candidate.user_id === userId &&
        candidate.status === 'active'
    )
    return account ? { state: 'available', account } : { state: 'unavailable', account: null }
  }

  async resolveDefaultBoard(tenantId: string, userId: string): Promise<DefaultBoardResolution> {
    const storedValue = await this.dependencies.store.read(tenantId, userId)
    const boardId = storedDefaults(storedValue).default_board_id
    if (!boardId) return { state: 'unset', boardId: null }

    const resolved = resolveStoredBoard(boardId, await this.listBoards(tenantId))
    if (resolved.state !== 'available' || !resolved.board_id) {
      return { state: resolved.state === 'unset' ? 'unset' : 'unavailable', boardId: null }
    }
    return { state: 'available', boardId: resolved.board_id }
  }

  async updateSettings(
    tenantId: string,
    userId: string,
    patch: DefaultIntegrationAccountPatch
  ): Promise<DefaultIntegrationAccountSettings> {
    const keys = Object.keys(patch)
    if (
      keys.length === 0 ||
      keys.some(
        (key) =>
          key !== 'calendar_account_id' && key !== 'mail_account_id' && key !== 'default_board_id'
      )
    ) {
      throw new DefaultIntegrationAccountPreferenceError(
        'INVALID_DEFAULT_ACCOUNT_PATCH',
        400,
        'Choose at least one default account or Board setting to update.'
      )
    }

    const activeAccounts = await this.dependencies.listActiveAccounts(tenantId, userId)
    for (const [field, product] of [
      ['calendar_account_id', 'calendar'],
      ['mail_account_id', 'mail'],
    ] as const) {
      if (!Object.hasOwn(patch, field) || patch[field] === null) continue
      const selectedId = patch[field]
      const usable = productAccounts(activeAccounts, product).some(
        (account) => account.id === selectedId
      )
      if (!usable) {
        throw new DefaultIntegrationAccountPreferenceError(
          'DEFAULT_ACCOUNT_NOT_AVAILABLE',
          404,
          'The selected connected account is not available for this action.'
        )
      }
    }

    if (Object.hasOwn(patch, 'default_board_id') && patch.default_board_id !== null) {
      const boards = await this.listBoards(tenantId)
      if (!boards.some((board) => board.id === patch.default_board_id && !board.archived_at)) {
        throw new DefaultIntegrationAccountPreferenceError(
          'DEFAULT_BOARD_NOT_AVAILABLE',
          404,
          'The selected Board is not available for this workspace.'
        )
      }
    }

    await this.dependencies.store.patch(tenantId, userId, patch)
    return this.getSettings(tenantId, userId)
  }
}

export const defaultIntegrationAccountService = new DefaultIntegrationAccountService()
