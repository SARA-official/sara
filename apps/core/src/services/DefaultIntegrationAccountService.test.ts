import { describe, expect, it, vi } from 'vitest'

import type { IntegrationAccountRecord } from './IntegrationAccountService'
import {
  DefaultIntegrationAccountService,
  type DefaultBoardOption,
  type DefaultIntegrationAccountPatch,
} from './DefaultIntegrationAccountService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'

function account(
  id: string,
  values: Partial<IntegrationAccountRecord> = {}
): IntegrationAccountRecord {
  return {
    id,
    tenant_id: tenantId,
    user_id: userId,
    provider: 'google',
    provider_account_id: `${id}@example.com`,
    account_email: `${id}@example.com`,
    account_label: id,
    status: 'active',
    enabled_products: { calendar: true, mail: true },
    capabilities: { mail: { send: true } },
    ...values,
  } as IntegrationAccountRecord
}

function board(
  id: string,
  values: Partial<DefaultBoardOption> & { archived_at?: string | null } = {}
) {
  return {
    id,
    name: id,
    owner_type: 'none' as const,
    initiative_name: null,
    goal_title: null,
    archived_at: null,
    ...values,
  }
}

function fixture(
  initial: unknown,
  accounts: IntegrationAccountRecord[],
  boards: ReturnType<typeof board>[] = []
) {
  let stored: unknown = initial
  const read = vi.fn(async (requestedTenantId: string, requestedUserId: string) => {
    expect(requestedTenantId).toBe(tenantId)
    expect(requestedUserId).toBe(userId)
    return stored
  })
  const patch = vi.fn(
    async (
      requestedTenantId: string,
      requestedUserId: string,
      change: DefaultIntegrationAccountPatch
    ) => {
      expect(requestedTenantId).toBe(tenantId)
      expect(requestedUserId).toBe(userId)
      stored = { ...(stored as object), ...change }
    }
  )
  const listActiveAccounts = vi.fn(async () => accounts)
  const listBoards = vi.fn(async (requestedTenantId: string) => {
    expect(requestedTenantId).toBe(tenantId)
    return boards
  })
  const service = new DefaultIntegrationAccountService({
    store: { read, patch },
    listActiveAccounts,
    listBoards,
  })
  return { service, read, patch, listActiveAccounts, listBoards }
}

describe('DefaultIntegrationAccountService', () => {
  it('returns only active product-capable Google or Microsoft accounts and marks stale defaults', async () => {
    const usable = account('google-good')
    const noCalendar = account('mail-only', { enabled_products: { calendar: false, mail: true } })
    const cannotSend = account('mail-no-send', {
      enabled_products: { calendar: false, mail: true },
      capabilities: { mail: { send: false } },
    })
    const inactive = account('inactive', { status: 'disconnected' })
    const otherProvider = account('imap', { provider: 'imap' })
    const { service } = fixture(
      {
        calendar_account_id: 'deleted-calendar',
        mail_account_id: usable.id,
        default_board_id: 'deleted-board',
      },
      [usable, noCalendar, cannotSend, inactive, otherProvider]
    )

    await expect(service.getSettings(tenantId, userId)).resolves.toEqual({
      schema: 'sara.integration-default-accounts.v1',
      defaults: {
        calendar: { account_id: null, state: 'unavailable' },
        mail: { account_id: usable.id, state: 'available' },
        board: { board_id: null, state: 'unavailable' },
      },
      accounts: {
        calendar: [
          { id: usable.id, provider: 'google', label: usable.id, email: usable.account_email },
        ],
        mail: [
          { id: usable.id, provider: 'google', label: usable.id, email: usable.account_email },
          {
            id: noCalendar.id,
            provider: 'google',
            label: noCalendar.id,
            email: noCalendar.account_email,
          },
        ],
      },
      boards: [],
    })
  })

  it.each(['calendar', 'mail'] as const)(
    'uses the sole eligible %s account without persisting an implicit default',
    async (product) => {
      const onlyAccount = account('only-account')
      const { service } = fixture(null, [onlyAccount])

      await expect(service.resolveDefaultAccount(tenantId, userId, product)).resolves.toEqual({
        state: 'available',
        account: onlyAccount,
      })
      await expect(service.getSettings(tenantId, userId)).resolves.toMatchObject({
        defaults: { [product]: { account_id: null, state: 'unset' } },
      })
    }
  )

  it('leaves multiple eligible accounts unresolved when no preference is saved', async () => {
    const first = account('first-account')
    const second = account('second-account')
    const { service } = fixture(null, [first, second])

    await expect(service.resolveDefaultAccount(tenantId, userId, 'calendar')).resolves.toEqual({
      state: 'unset',
      account: null,
    })
  })

  it('does not infer a default Board even when only one Board is available', async () => {
    const { service, listBoards } = fixture(null, [], [board('only-board')])

    await expect(service.resolveDefaultBoard(tenantId, userId)).resolves.toEqual({
      state: 'unset',
      boardId: null,
    })
    expect(listBoards).not.toHaveBeenCalled()
    await expect(service.getSettings(tenantId, userId)).resolves.toMatchObject({
      defaults: { board: { board_id: null, state: 'unset' } },
      boards: [{ id: 'only-board', name: 'only-board' }],
    })
  })

  it('saves and reloads the selected owner Board without changing calendar or mail defaults', async () => {
    const calendar = account('calendar-account')
    const mail = account('mail-account')
    const selectedBoard = board('board-1', {
      name: 'Launch',
      owner_type: 'initiative',
      initiative_name: 'Website launch',
    })
    const { service, patch } = fixture(
      { calendar_account_id: calendar.id, mail_account_id: mail.id },
      [calendar, mail],
      [selectedBoard]
    )

    await expect(
      service.updateSettings(tenantId, userId, { default_board_id: selectedBoard.id })
    ).resolves.toMatchObject({
      defaults: {
        calendar: { account_id: calendar.id, state: 'available' },
        mail: { account_id: mail.id, state: 'available' },
        board: { board_id: selectedBoard.id, state: 'available' },
      },
      boards: [
        {
          id: selectedBoard.id,
          name: 'Launch',
          owner_type: 'initiative',
          initiative_name: 'Website launch',
        },
      ],
    })
    expect(patch).toHaveBeenCalledWith(tenantId, userId, {
      default_board_id: selectedBoard.id,
    })
    await expect(service.resolveDefaultBoard(tenantId, userId)).resolves.toEqual({
      state: 'available',
      boardId: selectedBoard.id,
    })
  })

  it('rejects unavailable Board defaults and permits explicitly clearing a saved Board', async () => {
    const selectedBoard = board('board-1')
    const { service, patch } = fixture({ default_board_id: selectedBoard.id }, [], [selectedBoard])

    await expect(
      service.updateSettings(tenantId, userId, { default_board_id: 'foreign-board' })
    ).rejects.toMatchObject({ code: 'DEFAULT_BOARD_NOT_AVAILABLE', statusCode: 404 })
    expect(patch).not.toHaveBeenCalled()

    await expect(
      service.updateSettings(tenantId, userId, { default_board_id: null })
    ).resolves.toMatchObject({ defaults: { board: { board_id: null, state: 'unset' } } })
    expect(patch).toHaveBeenCalledWith(tenantId, userId, { default_board_id: null })
  })

  it('does not switch away from a saved account that is no longer eligible', async () => {
    const replacement = account('replacement-account')
    const { service } = fixture({ mail_account_id: 'disconnected-account' }, [replacement])

    await expect(service.resolveDefaultAccount(tenantId, userId, 'mail')).resolves.toEqual({
      state: 'unavailable',
      account: null,
    })
  })

  it('resolves the exact saved owner mail account for draft readiness without changing send selection', async () => {
    const draftOnly = account('draft-only', {
      provider: 'google',
      enabled_products: { mail: false, contacts: false, calendar: true },
      capabilities: { mail: { send: false } },
    })
    const { service } = fixture({ mail_account_id: draftOnly.id }, [draftOnly])

    await expect(service.resolveStoredMailAccount(tenantId, userId)).resolves.toEqual({
      state: 'available',
      account: draftOnly,
    })
    await expect(service.resolveDefaultAccount(tenantId, userId, 'mail')).resolves.toEqual({
      state: 'unavailable',
      account: null,
    })
  })

  it('revalidates selected accounts and preserves the other product preference', async () => {
    const calendar = account('calendar-account')
    const mail = account('mail-account')
    const { service, patch, listActiveAccounts } = fixture(
      { calendar_account_id: calendar.id, mail_account_id: null },
      [calendar, mail]
    )

    await expect(
      service.updateSettings(tenantId, userId, { mail_account_id: mail.id })
    ).resolves.toMatchObject({
      defaults: {
        calendar: { account_id: calendar.id, state: 'available' },
        mail: { account_id: mail.id, state: 'available' },
      },
    })
    expect(listActiveAccounts).toHaveBeenCalledWith(tenantId, userId)
    expect(patch).toHaveBeenCalledWith(tenantId, userId, { mail_account_id: mail.id })
  })

  it('rejects an account that is no longer eligible and permits explicit clearing', async () => {
    const active = account('active-account')
    const { service, patch } = fixture({ calendar_account_id: active.id }, [active])

    await expect(
      service.updateSettings(tenantId, userId, { mail_account_id: 'foreign-account' })
    ).rejects.toMatchObject({
      code: 'DEFAULT_ACCOUNT_NOT_AVAILABLE',
      statusCode: 404,
    })
    expect(patch).not.toHaveBeenCalled()

    await expect(
      service.updateSettings(tenantId, userId, { calendar_account_id: null })
    ).resolves.toMatchObject({
      defaults: { calendar: { account_id: null, state: 'unset' } },
    })
  })
})
