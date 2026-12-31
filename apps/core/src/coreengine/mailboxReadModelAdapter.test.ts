import { describe, expect, it, vi } from 'vitest'

import {
  MailboxAdminOnlyAuthorizationPort,
  MailboxReadModelSourcePort,
} from './mailboxReadModelAdapter'

describe('MailboxAdminOnlyAuthorizationPort', () => {
  it('allows the mailbox subject only for a platform administrator', async () => {
    const isPlatformAdmin = vi.fn(async () => true)
    const port = new MailboxAdminOnlyAuthorizationPort({ isPlatformAdmin })

    await expect(
      port.canRead({
        tenantId: '126cfb53-20dc-4526-a2e6-53f80ed377c9',
        actorId: '5eb78491-2d35-4f66-94fa-556f25c53197',
        subject: {
          kind: 'employee_mailbox',
          employeeId: '1bb4568b-60b6-497c-9004-6c300914e17f',
        },
      })
    ).resolves.toBe(true)
    expect(isPlatformAdmin).toHaveBeenCalledWith('5eb78491-2d35-4f66-94fa-556f25c53197')
  })

  it('fails closed for a non-admin and for every non-mailbox subject', async () => {
    const isPlatformAdmin = vi.fn(async () => false)
    const port = new MailboxAdminOnlyAuthorizationPort({ isPlatformAdmin })

    await expect(
      port.canRead({
        tenantId: '126cfb53-20dc-4526-a2e6-53f80ed377c9',
        actorId: '5eb78491-2d35-4f66-94fa-556f25c53197',
        subject: {
          kind: 'employee_mailbox',
          employeeId: '1bb4568b-60b6-497c-9004-6c300914e17f',
        },
      })
    ).resolves.toBe(false)
    await expect(
      port.canRead({
        tenantId: '126cfb53-20dc-4526-a2e6-53f80ed377c9',
        actorId: '5eb78491-2d35-4f66-94fa-556f25c53197',
        subject: { kind: 'team_overview' },
      })
    ).resolves.toBe(false)
    expect(isPlatformAdmin).toHaveBeenCalledTimes(1)
  })
})

describe('MailboxReadModelSourcePort cursor validation', () => {
  it('rejects a non-UUID cursor message id before issuing SQL', async () => {
    const selectFrom = vi.fn(() => {
      throw new Error('SQL must not run')
    })
    const port = new MailboxReadModelSourcePort({ selectFrom } as never)
    const cursor = Buffer.from(
      JSON.stringify({ createdAt: new Date().toISOString(), messageId: 'not-a-uuid' })
    ).toString('base64url')

    await expect(
      port.loadMailbox({
        tenantId: '126cfb53-20dc-4526-a2e6-53f80ed377c9',
        employeeId: '1bb4568b-60b6-497c-9004-6c300914e17f',
        page: { limit: 20, cursor },
      })
    ).rejects.toThrow('MAILBOX_READ_CURSOR_INVALID')
    expect(selectFrom).not.toHaveBeenCalled()
  })
})
