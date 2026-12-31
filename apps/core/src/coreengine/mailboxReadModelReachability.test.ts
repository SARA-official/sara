import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('mailbox read-model productive reachability', () => {
  it('registers the canonical route with the persistent mailbox source and authorization port', () => {
    const server = readFileSync(resolve(__dirname, '../server.ts'), 'utf8')

    expect(server).toContain('employeeMailboxReadModelRoutes')
    expect(server).toContain('await server.register(employeeMailboxReadModelRoutes')
    expect(server).toContain('authorization: new MailboxAdminOnlyAuthorizationPort()')
    expect(server).toContain('sources: new MailboxReadModelSourcePort()')
  })
})
