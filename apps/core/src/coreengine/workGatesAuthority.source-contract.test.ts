import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const authority = readFileSync(join(__dirname, 'workGatesAuthority.ts'), 'utf8')

describe('P18 CoreEngine work-gate authority source boundary', () => {
  it('has no direct database, loop, heartbeat, event, wakeup, route, or tool-registry owner', () => {
    expect(authority).not.toMatch(
      /from ['"][^'"]*(?:config\/database|kysely|\/loop|heartbeat|runtimeEvents|tools\/(?:registry|schema|metadata)|server|routes)[^'"]*['"]/i
    )
    expect(authority).not.toMatch(
      /insertInto|updateTable|deleteFrom|emitRuntimeEvent|enqueue|scheduleWakeup|registerTool/
    )
  })

  it('keeps the production singleton fail-closed and requires both persistence owners plus an atomic port', () => {
    expect(authority).toContain('export interface CoreEngineWorkGateTransactionPort')
    expect(authority).toContain('persistAction(input:')
    expect(authority).toContain('export function composeCoreEngineWorkGateAuthority(')
    expect(authority).toContain('input.reviewPersistenceReady === true')
    expect(authority).toContain('input.statusPersistenceReady === true')
    expect(authority).toContain('transactionPort !== undefined')
    expect(authority).toContain(
      'export const coreEngineWorkGateAuthority = composeCoreEngineWorkGateAuthority()'
    )
    expect(authority).not.toMatch(/mutationReady:\s*true/)
  })

  it('has one canonical caller that delegates through the readiness composer', () => {
    expect(
      authority.match(/export async function executeCoreEngineWorkGateIntent\(/g)
    ).toHaveLength(1)
    expect(authority).toContain('const { intent, ...composition } = input')
    expect(authority).toContain(
      'return composeCoreEngineWorkGateAuthority(composition).execute(intent)'
    )
  })

  it('never canonicalizes an unparsed command and carries a server-owned review requirement', () => {
    expect(authority).toContain('function invalidContractResult()')
    expect(authority.indexOf('if (!parsed.success)')).toBeLessThan(
      authority.indexOf('const intent = normalizedIntent(')
    )
    expect(authority).toContain('reviewRequired: boolean')
    expect(authority).toContain('snapshot.reviewRequired &&')
  })

  it('binds every model-selected mutation to a distinct CoreEngine intent and action', () => {
    for (const identity of [
      ['agent_coordination.review.request', 'review.request'],
      ['agent_coordination.review.accept', 'review.accept'],
      ['agent_coordination.review.reject', 'review.reject'],
      ['agent_coordination.review.request_revision', 'review.request_revision'],
      ['agent_coordination.work.complete', 'work.complete'],
      ['agent_coordination.work.reopen', 'work.reopen'],
    ]) {
      expect(authority).toContain(identity[0])
      expect(authority).toContain(identity[1])
    }
  })

  it('requires exact execution and lease fences before its only persistence call', () => {
    for (const field of [
      'tenantId',
      'actorEmployeeId',
      'activeHatId',
      'sessionId',
      'sessionVersion',
      'runId',
      'runLeaseOwner',
      'runLeaseGeneration',
      'runLeaseExpiresAt',
      'runFinishedAt',
      'stepId',
      'toolCallId',
      'workVersion',
    ]) {
      expect(authority).toContain(field)
    }
    expect(authority.indexOf('validateRuntimeFence(')).toBeLessThan(
      authority.lastIndexOf('await trx.persistAction(')
    )
  })
})
