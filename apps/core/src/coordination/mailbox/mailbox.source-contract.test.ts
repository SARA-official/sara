import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const PRODUCTION_FILES = [
  'contracts.ts',
  'errors.ts',
  'foundation.ts',
  'policy.ts',
  'ports.ts',
  'stateMachine.ts',
  'toolContract.ts',
  'validation.ts',
  'index.ts',
]

function source(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8')
}

describe('mailbox foundation source boundaries', () => {
  it.each(PRODUCTION_FILES)(
    '%s has no CoreEngine, runtime, loop, database, or tool-registry import',
    (file) => {
      const contents = source(file)
      expect(contents).not.toMatch(
        /from ['"][^'"]*(?:coreengine|runtimeEvents|runtime\/|\/loop|AgentSessionService|heartbeat|tools\/|config\/database|kysely)[^'"]*['"]/i
      )
    }
  )

  it('keeps communication contracts free of ownership, approval, and policy mutation fields', () => {
    const contents = source('contracts.ts')
    const payloadBlock = contents.slice(
      contents.indexOf('export interface MailboxSendPayload'),
      contents.indexOf('export interface MailboxMutationContext')
    )

    expect(payloadBlock).not.toMatch(
      /assignedAgent|ownerEmployee|responseOwner|approval|policyId|toolScope|dataScope|status:/
    )
  })

  it('requires authoritative membership and prohibits cache/fallback authority in the port type', () => {
    const contracts = source('contracts.ts')
    const ports = source('ports.ts')

    expect(contracts).toContain("source: 'authoritative_store'")
    expect(contracts).toContain('teamConfigVersion: number')
    expect(ports).toContain('loadActiveMembership')
    expect(ports).not.toMatch(/load(?:Cached|Fallback)Membership/)
  })

  it('exposes transaction and repository ports without implementing persistence', () => {
    const ports = source('ports.ts')

    expect(ports).toContain('export interface MailboxTransactionPort')
    expect(ports).toContain('export interface MailboxMessageRepositoryPort')
    expect(ports).toContain('export interface MailboxReplyWaitRepositoryPort')
    expect(ports).toContain("Promise<'resolved' | 'already_resolved' | 'not_found'>")
    expect(ports).not.toMatch(/insertInto|updateTable|deleteFrom|selectFrom/)
  })
})
