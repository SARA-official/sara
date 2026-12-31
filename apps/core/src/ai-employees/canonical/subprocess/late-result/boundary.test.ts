import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const contractsSource = readFileSync(join(__dirname, 'contracts.ts'), 'utf8')
const serviceSource = readFileSync(join(__dirname, 'service.ts'), 'utf8')
const source = `${contractsSource}\n${serviceSource}`

describe('late post-cancellation ledger source boundary', () => {
  it('has one append-only port and no overwrite, terminal mutation, or direct delivery API', () => {
    expect(contractsSource).toContain('appendIfCancellationStillAuthoritative(input:')
    expect(contractsSource).toContain('appendOnly: true')
    expect(contractsSource).toContain("terminal_status: z.literal('cancelled')")
    expect(contractsSource).toContain("completion_transition: z.literal('none')")
    expect(contractsSource).toContain("delivery_transition: z.literal('none')")
    expect(source).not.toMatch(/updateTerminal|overwrite|markCompleted|completeSubprocess|enqueue/)
  })

  it('does not depend on runtime, database, events, routes, delivery, or authority implementations', () => {
    expect(source).not.toMatch(
      /from ['"][^'"]*(?:config\/database|kysely|runtime|heartbeat|agentTrigger|runtimeEvents|AgentSessionService|resultDelivery|outbox|server|routes|coreengine)[^'"]*['"]/i
    )
    expect(source).not.toMatch(
      /insertInto|updateTable|deleteFrom|emitRuntimeEvent|processDue|resolveWait|wake|registerTool/
    )
  })

  it('keeps production unbound and never silently enables a supplied adapter', () => {
    expect(serviceSource).toContain('productionLatePostCancellationLedger')
    expect(serviceSource).toContain('persistenceReady: false')
    expect(serviceSource).not.toMatch(
      /productionLatePostCancellationLedger[\s\S]*persistenceReady:\s*true/
    )
    expect(serviceSource).toContain(
      'options.persistenceReady === true && options.persistence !== undefined'
    )
  })

  it('stores fixed bounded evidence rather than a transcript or open metadata bag', () => {
    expect(contractsSource).toContain('lateResultObservationMetadataSchema')
    expect(contractsSource).toContain('subprocessTerminalResultCandidateSchema')
    expect(contractsSource).toContain('content_sha256')
    expect(contractsSource).toContain('late_result_identity_sha256')
    expect(contractsSource).not.toMatch(/transcript|z\.record\(|Record<string, unknown>/)
  })

  it('strict-parses untrusted persistence receipts and checks exact identities', () => {
    expect(contractsSource).toContain('latePostCancellationAppendOutcomeSchema.safeParse(value)')
    expect(contractsSource).toContain('parsed.data.idempotencyKey !== expected.idempotency_key')
    expect(contractsSource).toContain(
      'parsed.data.lateResultIdentitySha256 !== expected.late_result_identity_sha256'
    )
    expect(contractsSource).toContain('parsed.data.contentSha256 !== expected.content_sha256')
  })
})
